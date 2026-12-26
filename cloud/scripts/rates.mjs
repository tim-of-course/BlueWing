// Rate equivalents to compare the same workload across deployments.
// December 26, 2026, Cloudflare Workers Paid, DO SQLite, R2 Standard.
// Pricing links and the exclusions are in docs/cloud-pilot.md. These are
// linear rates before allowances, not billing rules for partial units.
export function rateEquivalents(
  web,
  objects,
  periodic,
  directory,
  files,
  render,
) {
  const million = 1_000_000;
  const round = (value) =>
    Number.isFinite(value) ? Number(value.toFixed(8)) : null;
  const sum = (counts, filter) => {
    const rows = Object.entries(counts).filter(([event]) => filter.test(event));
    return rows.length
      ? rows.reduce((n, [, count]) => n + count, 0)
      : undefined;
  };
  const sql = (usage) =>
    round((usage?.rowsRead * 0.001 + usage?.rowsWritten) / million);
  const writes = sum(
    files,
    /^(PutObject|CreateMultipartUpload|CompleteMultipartUpload|UploadPart|ListObjects|ListMultipartUploads|ListParts|CopyObject) success$/,
  );
  const reads = sum(files, /^(GetObject|HeadObject) success$/);
  return {
    workerRequests: round((web?.requests * 0.3) / million),
    workerRequestCpu: round(((web?.cpuTimeUs / 1000) * 0.02) / million),
    // Alarms reclaim completed drafts. Hibernation events do not map
    // one-to-one to billable incoming WebSocket messages.
    objectRequests: round(
      (sum(objects, /^(jsrpc|http|alarm) /) * 0.15) / million,
    ),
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
