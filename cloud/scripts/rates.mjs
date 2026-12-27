// Rate equivalents to compare the same workload across deployments.
// December 26, 2026, Cloudflare Workers Paid, DO SQLite, R2 Standard.
// Pricing links and the exclusions are in docs/cloud-pilot.md. These are
// linear rates before allowances, not billing rules for partial units.
const million = 1_000_000;
const classA =
  /^(PutObject|CreateMultipartUpload|CompleteMultipartUpload|UploadPart|ListObjects|ListMultipartUploads|ListParts|CopyObject) success$/;
const classB = /^(GetObject|HeadObject) success$/;
const requests = /^(jsrpc|http|alarm) /;
function sum(counts, filter) {
  const rows = Object.entries(counts).filter(([event]) => filter.test(event));
  return rows.length ? rows.reduce((n, [, count]) => n + count, 0) : undefined;
}
export function rateEquivalents(
  web,
  objects,
  periodic,
  directory,
  files,
  render,
) {
  const round = (value) =>
    Number.isFinite(value) ? Number(value.toFixed(8)) : null;
  const sql = (usage) =>
    round((usage?.rowsRead * 0.001 + usage?.rowsWritten) / million);
  const writes = sum(files, classA);
  const reads = sum(files, classB);
  return {
    workerRequests: round((web?.requests * 0.3) / million),
    workerRequestCpu: round(((web?.cpuTimeUs / 1000) * 0.02) / million),
    // Alarms reclaim completed drafts. Hibernation events do not map
    // one-to-one to billable incoming WebSocket messages.
    objectRequests: round((sum(objects, requests) * 0.15) / million),
    objectDuration: round((periodic?.duration * 12.5) / million),
    objectSqliteRows: sql(periodic),
    directoryRows: sql(directory),
    r2WritesAndLists: round((writes * 4.5) / million),
    r2Reads: round((reads * 0.36) / million),
    renderCpu: round(render?.cpuTimeSec * 0.00002),
    renderMemory: round((render?.allocatedMemory / 2 ** 30) * 0.0000025),
    renderDisk: round((render?.allocatedDisk / 1e9) * 0.00000007),
  };
}

// Forecast charges for one otherwise idle account. Sum measured units across
// all routes before applying included usage and per-product billing units.
export function monthlyOverage(scenarios) {
  for (const {
    runs,
    trial: { analytics, jobs },
  } of scenarios) {
    if (!Number.isSafeInteger(runs) || runs < 0)
      throw new Error('Use whole, nonnegative counts of runs.');
    if (runs && jobs.cloud && !analytics.renderer)
      throw new Error('Missing renderer usage for hosted jobs.');
  }
  function excess(metric, included, size = 1) {
    let total = 0;
    for (const {
      runs,
      trial: { analytics: data },
    } of scenarios) {
      if (!runs) continue;
      const units = metric(data);
      if (!Number.isFinite(units) || units < 0)
        throw new Error('Incomplete analytics for a selected trial.');
      total += units * runs;
    }
    return Math.max(0, total - included) / size;
  }
  const blocks = (metric, included) =>
    Math.ceil(excess(metric, included, million));
  const charges = {
    worker:
      excess((t) => t.web?.requests, 10 * million, million) * 0.3 +
      excess((t) => t.web?.cpuTimeUs, 30 * million * 1000, million * 1000) *
        0.02,
    objectRequests:
      blocks((t) => sum(t.objects.events, requests), million) * 0.15,
    objectDuration: blocks((t) => t.objects.periodic?.duration, 400000) * 12.5,
    objectRows:
      blocks((t) => t.objects.periodic?.rowsWritten, 50 * million) +
      blocks((t) => t.objects.periodic?.rowsRead, 25000 * million) * 0.001,
    directory:
      excess((t) => t.directory?.rowsWritten, 50 * million, million) +
      excess((t) => t.directory?.rowsRead, 25000 * million, million) * 0.001,
    files:
      blocks((t) => sum(t.files, classA), million) * 4.5 +
      blocks((t) => sum(t.files, classB), 10 * million) * 0.36,
    renderer:
      excess((t) => (t.renderer ? t.renderer.cpuSeconds : 0), 375 * 60) *
        0.00002 +
      excess((t) => (t.renderer ? t.renderer.memoryGiBSeconds : 0), 25 * 3600) *
        0.0000025 +
      excess((t) => (t.renderer ? t.renderer.diskGBSeconds : 0), 200 * 3600) *
        0.00000007,
  };
  return {
    ...charges,
    total: Number(
      Object.values(charges)
        .reduce((n, cost) => n + cost, 0)
        .toFixed(8),
    ),
  };
}
