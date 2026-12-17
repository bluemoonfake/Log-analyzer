// Bridge the HTTP UI to the downloader's existing local control socket.
// This module never opens a MAVLink connection or launches another downloader.
const express = require('express');
const net = require('net');
const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const os = require('os');

function control(socketPath, request, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error); else resolve(value);
    };
    socket.setTimeout(timeout, () => finish(new Error('Downloader response timed out')));
    socket.on('error', error => finish(error));
    socket.on('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.on('data', chunk => {
      size += chunk.length;
      if (size > 16 * 1024 * 1024) return finish(new Error('Downloader response too large'));
      chunks.push(chunk);
      if (chunk.includes(10)) {
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString('utf8').split('\n')[0]);
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid downloader response');
          finish(null, value);
        } catch (error) { finish(error); }
      }
    });
    socket.on('end', () => finish(new Error('Incomplete downloader response')));
  });
}

// Read computer.output_dir from the downloader's param.yaml. The file is flat
// (sections with two-space keys), so one scalar does not need a YAML package.
function configuredOutput(file) {
  let text;
  try { text = fsSync.readFileSync(file, 'utf8'); } catch (_) { return null; }
  let section = null;
  for (const line of text.split(/\r?\n/)) {
    const header = line.match(/^([A-Za-z_]\w*):/);
    if (header) { section = header[1]; continue; }
    if (section !== 'computer') continue;
    const match = line.match(/^\s+output_dir:\s*(?:"([^"]*)"|'([^']*)'|(.*?))\s*(?:\s#.*)?$/);
    if (!match) continue;
    const value = match[1] ?? match[2] ?? match[3];
    // The downloader itself only accepts absolute paths.
    return path.isAbsolute(value) ? value : null;
  }
  return null;
}

// Same order as the downloader: environment, param.yaml, ~/flight_logs, then
// the previous release's ~/px4_logs.
function defaultOutput(env = process.env, home = os.homedir()) {
  const configured = env.FLIGHT_LOG_OUTPUT_DIR ||
    configuredOutput(env.FLIGHT_LOG_PARAM_FILE || '/etc/flight-log-monitor/param.yaml');
  if (configured) return configured;
  const current = path.join(home, 'flight_logs');
  const legacy = path.join(home, 'px4_logs');
  return !fsSync.existsSync(current) && fsSync.existsSync(legacy) ? legacy : current;
}

function createFlightLogsRouter(options = {}) {
  const router = express.Router();
  const socketPath = options.socketPath || process.env.FLIGHT_LOG_SOCKET ||
    path.join(defaultOutput(), '.flight-log.sock');
  // Only read files under the configured socket's directory. Do not trust paths
  // supplied in a request, metadata, or a control response.
  const output = path.dirname(socketPath);
  const call = options.control || (request => control(socketPath, request));
  let pendingStatus;
  let cachedStatus;
  let cachedAt = 0;

  async function metadata() {
    const rows = [];
    const partials = [];
    let files;
    try { files = await fs.readdir(output); } catch (_) { return { rows, partials }; }
    // A resumable download is a .part plus its checkpoint manifest.
    for (const name of files.filter(name => name.endsWith('.ulg.part.json'))) {
      if (!files.includes(name.slice(0, -'.json'.length))) continue;
      try {
        const saved = JSON.parse(await fs.readFile(path.join(output, name), 'utf8'));
        if (saved?.identity && Number.isInteger(saved.offset)) partials.push(saved);
      } catch (_) { /* Ignore an unreadable checkpoint. */ }
    }
    for (const name of files.filter(name => name.endsWith('.ulg.json'))) {
      try {
        const info = JSON.parse(await fs.readFile(path.join(output, name), 'utf8'));
        if (info && info.identity && typeof info.filename === 'string' &&
            info.filename === path.basename(info.filename) && info.filename.endsWith('.ulg')) rows.push(info);
      } catch (_) { /* A broken sidecar must not hide the rest of the catalog. */ }
    }
    return { rows, partials };
  }
  function identityMatches(info, row, source) {
    const id = info.identity;
    return id.system_id === source[0] && id.component_id === source[1] &&
      id.timestamp === row.timestamp && id.size === row.size;
  }
  async function safeFile(filename) {
    const root = await fs.realpath(output);
    const filenamePath = await fs.realpath(path.join(output, filename));
    if (path.dirname(filenamePath) !== root) throw new Error('File outside downloader directory');
    const stat = await fs.stat(filenamePath);
    if (!stat.isFile()) throw new Error('Log is not a regular file');
    return { filenamePath, stat };
  }
  async function snapshot() {
    // Coalesce browser polling; never queue many blocking control requests.
    if (cachedStatus && Date.now() - cachedAt < 500) return cachedStatus;
    if (pendingStatus) return pendingStatus;
    pendingStatus = (async () => {
      const state = await call({ action: 'status' });
      if (!state.ok) throw new Error(state.error || 'Downloader unavailable');
      const source = state.catalog?.source || state.source;
      const { rows: sidecars, partials } = await metadata();
      const logs = await Promise.all((state.catalog?.logs || []).map(async row => {
        const info = sidecars.find(info => identityMatches(info, row, source));
        let status = 'REMOTE';
        let filename = null;
        const partial = partials.find(saved => identityMatches(saved, row, source));
        if (info) {
          try {
            const file = await safeFile(info.filename);
            const handle = await fs.open(file.filenamePath, 'r');
            const header = Buffer.alloc(7);
            try { await handle.read(header, 0, 7, 0); } finally { await handle.close(); }
            if (file.stat.size !== row.size || row.size < 16 || !header.equals(Buffer.from([85, 76, 111, 103, 1, 18, 53]))) status = 'CORRUPTED';
            else if (!info.sha256) status = 'CHECK';
            else if (info.state === 'VERIFIED' && !info.source_crc32) status = 'DOWNLOADED';
            else status = ['DOWNLOADED', 'VERIFIED', 'CORRUPTED', 'VERIFICATION_FAILED'].includes(info.state) ? info.state : 'DOWNLOADED';
            filename = info.filename;
          } catch (error) { status = error.code === 'ENOENT' ? 'REMOTE' : 'CHECK'; }
        }
        if (!filename && (partial || state.transfer?.log_id === row.log_id) && status !== 'CHECK') status = 'PARTIAL';
        return { ...row, status, filename, received: status === 'PARTIAL' ? partial?.offset ?? null : null,
          verification_error: info?.verification_error || null,
          transfer: info?.transfer || null, sha256: info?.sha256 || null,
          source_crc32: info?.source_crc32 || null };
      }));
      cachedStatus = { ...state, logs, status_basis: 'saved_metadata_and_header' };
      cachedAt = Date.now();
      return cachedStatus;
    })();
    try { return await pendingStatus; } finally { pendingStatus = null; }
  }
  function endpoint(handler) {
    return async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try { await handler(req, res); }
      catch (error) { res.status(503).json({ error: error.message || 'Downloader unavailable' }); }
    };
  }
  router.get('/status', endpoint(async (_req, res) => res.json(await snapshot())));
  router.post('/refresh', endpoint(async (_req, res) => {
    cachedStatus = null;
    const result = await call({ action: 'list' });
    res.status(result.ok ? 202 : 409).json(result);
  }));
  router.post('/downloads', endpoint(async (req, res) => {
    const id = req.body?.log_id;
    if (!Number.isInteger(id) || id < 0 || id >= 65535) return res.status(400).json({ error: 'log_id must be an integer from 0 to 65534' });
    const result = await call({ action: 'get', log_id: id });
    cachedStatus = null;
    res.status(result.ok ? 202 : 409).json(result);
  }));
  router.get('/files/:id', endpoint(async (req, res) => {
    if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid log ID' });
    const state = await snapshot();
    const log = state.logs.find(row => row.log_id === Number(req.params.id));
    if (!log?.filename || !['DOWNLOADED', 'VERIFIED', 'VERIFICATION_FAILED'].includes(log.status))
      return res.status(404).json({ error: 'No complete local file for this log' });
    const file = await safeFile(log.filename);
    res.download(file.filenamePath, log.filename, error => {
      if (error && !res.headersSent) res.status(503).json({ error: 'Unable to read local log' });
    });
  }));
  return router;
}

module.exports = { createFlightLogsRouter, control, defaultOutput };
