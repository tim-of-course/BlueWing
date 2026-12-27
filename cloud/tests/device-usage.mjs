// Only the endurance harness preloads this module. Leave the distributed
// helper and its protocol unchanged. Read process totals once at the end,
// including CPU consumed by PDF and calculation worker threads.
import process from 'node:process';
import { isMainThread } from 'node:worker_threads';

if (isMainThread && process.send) {
  process.once('message', (event) => {
    if (event !== 'usage') return;
    const { user, system } = process.cpuUsage();
    const finalRssKiB = Math.round(process.memoryUsage.rss() / 1024);
    process.send({
      elapsedMs: Math.round(1000 * process.uptime()),
      userCpuMs: user / 1000,
      systemCpuMs: system / 1000,
      peakRssKiB: process.resourceUsage().maxRSS,
      finalRssKiB,
    });
  });
  process.channel?.unref();
}
