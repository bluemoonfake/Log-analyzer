<template>
  <section class="flight-logs">
    <header>
      <div><h1>Flight Logs</h1><p>Download and resume logs from the flight controller.</p></div>
      <button @click="refreshCatalog" :disabled="busy || !state?.connected || state?.armed !== false">Refresh catalog</button>
    </header>
    <div v-if="error" class="notice error" role="alert">{{ error }}</div>
    <p v-if="!state && !error">Connecting to the downloader…</p>
    <template v-if="state">
      <div class="cards">
        <article><span>Flight controller</span><strong :class="state.connected ? 'good' : 'warn'">{{ state.connected ? 'Connected' : 'No heartbeat' }}</strong><small>System {{ state.source?.join(':') }} · heartbeat {{ duration(state.heartbeat_age) }}</small></article>
        <article><span>Vehicle</span><strong :class="state.connected && state.armed === false ? 'good' : 'warn'">{{ !state.connected || state.armed == null ? 'Unknown' : state.armed ? 'ARMED' : 'DISARMED' }}</strong><small>Logger component {{ state.logger_enabled == null ? 'unknown' : state.logger_enabled ? 'enabled' : 'disabled' }} · recording unknown</small></article>
        <article><span>Downloader</span><strong>{{ state.operation || 'Idle' }}</strong><small>{{ state.backend || '—' }}<template v-if="state.backend !== 'log_data' && state.ftp_read_mode"> / {{ state.ftp_read_mode }}</template> · limit {{ state.rate_kib }} KiB/s</small></article>
        <article><span>Queue</span><strong>{{ (state.auto_queue || []).length }} automatic</strong><small>{{ queued }} manual requests pending</small></article>
      </div>
      <p v-if="state.last_error" class="notice" :class="resumedInterruption ? 'caption' : 'warn'">{{ resumedInterruption ? 'Previous interruption (download resumed): ' : '' }}{{ state.last_error }}</p>
      <article v-if="state.transfer?.filename && state.transfer?.bytes > 0" class="transfer">
        <div class="transfer-title"><strong>{{ state.transfer.filename }}</strong><span>{{ progress.toFixed(1) }}%</span></div>
        <progress :value="progress" max="100" :aria-label="`Log ${state.transfer.log_id} download progress`"></progress>
        <small>{{ mib(state.transfer.received) }} / {{ mib(state.transfer.bytes) }} MiB · {{ state.transfer.backend || 'source verification' }}<template v-if="state.transfer.ftp_read_mode"> / {{ state.transfer.ftp_read_mode }}</template><template v-if="speed != null"> · {{ speed.toFixed(1) }} KiB/s</template></small>
      </article>
      <p v-if="notice" class="notice" role="status">{{ notice }}</p>
      <div class="table-wrap"><table>
        <thead><tr><th>ID</th><th>Log time (UTC)</th><th>Size</th><th>Status</th><th>Actions</th></tr></thead>
        <tbody>
          <tr v-for="log in logs" :key="`${log.timestamp}:${log.size}:${log.log_id}`">
            <td>{{ log.log_id }}</td><td>{{ date(log.timestamp) }}<small v-if="log.filename">{{ log.filename }}</small></td>
            <td>{{ mib(log.size) }} MiB</td>
            <td><span class="badge" :class="badge(log.status)">{{ log.status }}</span><small v-if="log.verification_error" class="warn">{{ log.verification_error }}</small></td>
            <td class="actions"><button @click="download(log)" :disabled="busy || !state.connected || state.armed !== false || log.size < 16 || ['VERIFIED', 'CORRUPTED'].includes(log.status)">{{ ['DOWNLOADED', 'VERIFICATION_FAILED'].includes(log.status) ? 'Verify source' : log.status === 'PARTIAL' ? 'Resume' : 'Download from FC' }}</button>
              <a v-if="log.filename && ['DOWNLOADED', 'VERIFIED', 'VERIFICATION_FAILED'].includes(log.status)" :href="`/api/flight-logs/files/${log.log_id}`">Save to computer</a></td>
          </tr>
          <tr v-if="!logs.length"><td colspan="5">No catalog yet. Connect a disarmed controller, then refresh. Logs must have a stable size.</td></tr>
        </tbody>
      </table></div>
      <p class="caption">VERIFIED requires a matching source CRC. Other states do not confirm source content. Displayed status uses saved metadata and header checks.</p>
      <details v-if="state.queue?.length"><summary>Manual requests</summary><ul><li v-for="job in state.queue" :key="job.request_id">Log {{ job.log_id }} · {{ job.status }} {{ job.result || '' }} <span class="warn">{{ job.last_error || '' }}</span></li></ul></details>
    </template>
  </section>
</template>
<script>
import axios from 'axios';
export default {
  name: 'FlightLogsPanel',
  data: () => ({ state: null, error: '', notice: '', busy: false, timer: null, stopped: false, sample: null, speed: null }),
  computed: {
    logs() { return [...(this.state?.logs || [])].sort((a, b) => b.timestamp - a.timestamp || b.log_id - a.log_id); },
    resumedInterruption() {
      return this.state?.connected && this.speed > 0 &&
        Boolean(this.state?.last_error);
    },
    queued() { return (this.state?.queue || []).filter(job => job.status === 'QUEUED').length; },
    progress() { const t = this.state?.transfer; return t?.bytes ? Math.max(0, Math.min(100, t.received / t.bytes * 100)) : 0; },
  },
  mounted() { this.poll(); },
  beforeUnmount() { this.stopped = true; clearTimeout(this.timer); },
  methods: {
    mib(value) { return (Number(value || 0) / 1048576).toFixed(2); },
    duration(value) { return value == null ? 'unknown' : `${Number(value).toFixed(1)}s ago`; },
    date(value) { return value ? new Date(value * 1000).toISOString().replace('T', ' ').slice(0, 19) : 'Unknown'; },
    badge(state) { return state === 'VERIFIED' ? 'good' : ['CORRUPTED', 'VERIFICATION_FAILED', 'CHECK'].includes(state) ? 'warn' : ''; },
    async poll() {
      try {
        const { data } = await axios.get('/api/flight-logs/status', { timeout: 7000 });
        if (this.stopped) return;
        const now = performance.now();
        const t = data.transfer;
        this.speed = t && this.sample && t.filename === this.sample.filename && t.received >= this.sample.received
          ? (t.received - this.sample.received) / ((now - this.sample.at) / 1000) / 1024 : null;
        this.sample = t ? { ...t, at: now } : null;
        this.state = data;
        this.error = '';
      } catch (error) {
        if (this.stopped) return;
        this.error = error.response?.data?.error || 'Cannot reach the flight log downloader.';
        this.state = null; this.sample = null; this.speed = null;
      } finally { if (!this.stopped) this.timer = setTimeout(() => this.poll(), 1000); }
    },
    async refreshCatalog() {
      this.busy = true;
      try {
        const { data } = await axios.post('/api/flight-logs/refresh');
        this.notice = data.refresh_pending ? 'Catalog refresh requested. Waiting for the controller…' : data.note || 'Catalog request sent.';
      } catch (error) { this.notice = error.response?.data?.error || 'Catalog refresh failed.'; }
      finally { this.busy = false; }
    },
    async download(log) {
      this.busy = true;
      try {
        await axios.post('/api/flight-logs/downloads', { log_id: log.log_id });
        this.notice = `Log ${log.log_id} queued. The service waits for a disarmed controller and stable source file.`;
      } catch (error) { this.notice = error.response?.data?.error || 'Unable to queue log.'; }
      finally { this.busy = false; }
    },
  },
};
</script>
<style scoped>
.flight-logs { padding: 20px 24px; color: var(--ark-color-black); }
header, .transfer-title { display: flex; justify-content: space-between; align-items: center; gap: 16px; }
h1 { margin: 0 0 6px; font-size: 26px; } header p, .caption { color: #666; }
button { cursor: pointer; border: 1px solid #ddd; background: white; padding: 9px 14px; border-radius: 6px; color: #333; }
button:hover:not(:disabled) { border-color: var(--ark-color-blue); color: var(--ark-color-blue); }
button:disabled { opacity: .45; cursor: default; }
.cards { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; margin: 20px 0; }
article { background: #fafbfc; border: 1px solid #e3e7eb; border-radius: 8px; padding: 18px; }
.cards span, small { display: block; color: #666; font-size: 12px; margin: 6px 0; overflow-wrap: anywhere; }
.cards strong { display: block; font-size: 21px; overflow-wrap: anywhere; }
.good { color: #17823d; } .warn { color: #ad5311; } .error { color: #b3261e; }
.notice { padding: 12px 14px; background: #f4f7fb; border-left: 3px solid #8698ab; overflow-wrap: anywhere; }
.transfer { margin-bottom: 20px; } progress { width: 100%; height: 18px; margin-top: 14px; accent-color: var(--ark-color-blue); }
.table-wrap { overflow-x: auto; border: 1px solid #e3e7eb; border-radius: 8px; }
table { width: 100%; border-collapse: collapse; text-align: left; font-size: 14px; }
th { color: #666; background: #fafbfc; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; }
th, td { padding: 14px; border-bottom: 1px solid #eee; }
.badge { font-size: 11px; font-weight: 600; background: #eef1f4; border-radius: 4px; padding: 6px 8px; }
.actions { white-space: nowrap; } .actions a { display: inline-block; margin-left: 12px; color: var(--ark-color-blue); }
.caption, details { font-size: 12px; line-height: 1.6; }
@media (max-width: 1000px) { .cards { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 650px) { .cards { grid-template-columns: 1fr; } header { align-items: flex-start; flex-direction: column; } }
</style>
