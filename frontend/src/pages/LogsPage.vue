<template>
  <div class="logs-workspace">
    <nav class="providers" aria-label="Log downloader">
      <button :class="{ selected: provider === 'px4' }" @click="provider = 'px4'">PX4 Downloader</button>
      <button :class="{ selected: provider === 'ark' }" @click="provider = 'ark'">ARK Logloader</button>
    </nav>
    <FlightLogsPanel v-if="provider === 'px4'" />
    <LogloaderPage v-else />
  </div>
</template>
<script>
import FlightLogsPanel from './components/FlightLogsPanel.vue';
import LogloaderPage from './LogloaderPage.vue';
export default {
  name: 'LogsPage',
  components: { FlightLogsPanel, LogloaderPage },
  data: () => ({ provider: 'px4' }),
};
</script>
<style scoped>
.providers { display: flex; gap: 8px; padding: 20px 24px 0; }
.providers button { padding: 10px 18px; background: white; border: 1px solid #ddd; border-radius: 6px; cursor: pointer; color: #555; }
.providers .selected { background: var(--ark-color-blue); color: white; border-color: var(--ark-color-blue); }
</style>
