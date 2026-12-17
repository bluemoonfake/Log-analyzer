const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const net = require('net');
const express = require('express');
const { once } = require('events');
const { createFlightLogsRouter, control, defaultOutput } = require('./flightLogs');

async function fixture(t, options = {}) {
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'ark-flight-logs-'));
  const socketPath = path.join(output, '.flight-log.sock');
  const requests = [];
  const data = Buffer.concat([Buffer.from([85, 76, 111, 103, 1, 18, 53]), Buffer.alloc(1024, 42)]);
  const identity = { system_id: 1, component_id: 1, timestamp: 1700000000, size: data.length };
  const info = { identity, filename: 'test.ulg', state: 'VERIFIED', sha256: 'a'.repeat(64), source_crc32: '01234567' };
  await fs.writeFile(path.join(output, info.filename), data);
  await fs.writeFile(path.join(output, info.filename + '.json'), JSON.stringify(info));
  const state = { ok: true, service: 'RUNNING', connected: true, armed: false, source: [1, 1],
    catalog: { source: [1, 1], logs: [{ log_id: 4, timestamp: identity.timestamp, size: identity.size }] } };
  const socketServer = net.createServer(socket => {
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk;
      if (!buffer.includes('\n')) return;
      const request = JSON.parse(buffer.split('\n')[0]);
      requests.push(request);
      if (options.silent) return;
      if (options.invalid) return socket.end('invalid\n');
      const result = request.action === 'status' ? state : { ok: true, refresh_pending: true, job: { log_id: request.log_id } };
      // Exercise line framing across chunks.
      const line = JSON.stringify(result) + '\n';
      socket.write(line.slice(0, 17));
      socket.end(line.slice(17));
    });
  });
  socketServer.listen(socketPath);
  await once(socketServer, 'listening');
  const app = express();
  app.use(express.json());
  app.use('/api/flight-logs', createFlightLogsRouter({ socketPath }));
  const http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const base = `http://127.0.0.1:${http.address().port}/api/flight-logs`;
  t.after(async () => {
    http.closeAllConnections();
    await new Promise(resolve => http.close(resolve));
    await new Promise(resolve => socketServer.close(resolve));
    await fs.rm(output, { recursive: true, force: true });
  });
  return { output, socketPath, state, info, data, requests, base };
}

test('live socket status, catalog enrichment, completed file export and queue actions', async t => {
  const f = await fixture(t);
  const response = await fetch(f.base + '/status');
  assert.equal(response.status, 200);
  const state = await response.json();
  assert.equal(state.connected, true);
  assert.equal(state.armed, false);
  assert.equal(state.logs[0].status, 'VERIFIED');
  const file = await fetch(f.base + '/files/4');
  assert.equal(file.status, 200);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), f.data);
  const queued = await fetch(f.base + '/downloads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"log_id":4}' });
  assert.equal(queued.status, 202);
  assert.deepEqual(f.requests.at(-1), { action: 'get', log_id: 4 });
  assert.equal((await fetch(f.base + '/refresh', { method: 'POST' })).status, 202);
  assert.deepEqual(f.requests.at(-1), { action: 'list' });
});

test('malformed log ID does not reach the control socket', async t => {
  const f = await fixture(t);
  for (const id of [-1, 65535, 1.5, '4', null]) {
    const response = await fetch(f.base + '/downloads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ log_id: id }) });
    assert.equal(response.status, 400);
  }
  assert.equal(f.requests.length, 0);
});

test('source verification failure remains visible and is never promoted', async t => {
  const f = await fixture(t);
  f.info.state = 'VERIFICATION_FAILED';
  f.info.verification_error = 'Source CRC unavailable';
  await fs.writeFile(path.join(f.output, 'test.ulg.json'), JSON.stringify(f.info));
  const state = await (await fetch(f.base + '/status')).json();
  assert.equal(state.logs[0].status, 'VERIFICATION_FAILED');
  assert.equal(state.logs[0].verification_error, 'Source CRC unavailable');
});

test('bad ULog header overrides saved VERIFIED state', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.output, 'test.ulg'), Buffer.alloc(f.data.length));
  const state = await (await fetch(f.base + '/status')).json();
  assert.equal(state.logs[0].status, 'CORRUPTED');
  assert.equal((await fetch(f.base + '/files/4')).status, 404);
});

test('symlink out of the output directory is rejected', async t => {
  const f = await fixture(t);
  await fs.unlink(path.join(f.output, 'test.ulg'));
  await fs.symlink('/etc/passwd', path.join(f.output, 'test.ulg'));
  const state = await (await fetch(f.base + '/status')).json();
  assert.equal(state.logs[0].status, 'CHECK');
  assert.equal((await fetch(f.base + '/files/4')).status, 404);
});

test('paused download is reported as resumable', async t => {
  const f = await fixture(t);
  // The sidecar may already exist when power is lost just before the final rename.
  await fs.unlink(path.join(f.output, 'test.ulg'));
  const status = async () => {
    await new Promise(resolve => setTimeout(resolve, 550)); // status is cached for 500 ms
    return (await (await fetch(f.base + '/status')).json()).logs[0];
  };
  assert.equal((await status()).status, 'REMOTE');
  const part = path.join(f.output, 'flight_sys1_x.ulg.part');
  await fs.writeFile(part + '.json', JSON.stringify({ schema: 1, identity: f.info.identity, offset: 500 }));
  assert.equal((await status()).status, 'REMOTE'); // a manifest without data cannot be resumed
  await fs.writeFile(part, f.data.subarray(0, 600));
  const log = await status();
  assert.equal(log.status, 'PARTIAL');
  assert.equal(log.received, 500);
  assert.equal(log.filename, null);
  assert.equal((await fetch(f.base + '/files/4')).status, 404);
});

test('output directory follows the downloader configuration', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ark-flight-home-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const file = path.join(home, 'param.yaml');
  const env = { FLIGHT_LOG_PARAM_FILE: file };
  const current = path.join(home, 'flight_logs');
  const legacy = path.join(home, 'px4_logs');
  assert.equal(defaultOutput(env, home), current);
  for (const [value, expected] of [['"/data/my logs"  # note', '/data/my logs'], ["'/data/logs'", '/data/logs'],
    ['/data/logs # note', '/data/logs'], ['""', current], ['', current], ['relative', current]]) {
    await fs.writeFile(file, `computer:\n  source_sysid: 245\n  output_dir: ${value}\nmonitor:\n  output_dir: /wrong\n`);
    assert.equal(defaultOutput(env, home), expected, value);
  }
  assert.equal(defaultOutput({ ...env, FLIGHT_LOG_OUTPUT_DIR: '/env' }, home), '/env');
  await fs.mkdir(legacy);
  assert.equal(defaultOutput(env, home), legacy);
  await fs.mkdir(current);
  assert.equal(defaultOutput(env, home), current);
});

test('unavailable or malformed backend produces an explicit error', async t => {
  const f = await fixture(t, { invalid: true });
  assert.equal((await fetch(f.base + '/status')).status, 503);
  await assert.rejects(control(path.join(f.output, 'missing.sock'), { action: 'status' }));
});

test('silent socket response is bounded by a deadline', async t => {
  const f = await fixture(t, { silent: true });
  await assert.rejects(control(f.socketPath, { action: 'status' }, 50), /timed out/);
});
