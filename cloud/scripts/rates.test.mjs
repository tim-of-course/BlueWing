import { test } from 'node:test';
import assert from 'node:assert/strict';
import { monthlyOverage, rateEquivalents } from './rates.mjs';

test('compare raw usage at linear list rates without inferring a bill', () => {
  const rates = rateEquivalents(
    { requests: 1e6, cpuTimeUs: 1e9, startupCpuTimeUs: 5000 },
    {
      'jsrpc success': 900000,
      'jsrpc error': 100000,
      'alarm success': 90000,
      'http clientDisconnected': 10000,
      'hibernation success': 1200,
    },
    { duration: 1e6, rowsRead: 1e6, rowsWritten: 1e6 },
    { rowsRead: 0, rowsWritten: 2000000 },
    {
      'PutObject success': 500000,
      'UploadPart success': 500000,
      'GetObject success': 750000,
      'HeadObject success': 250000,
      'GetObject userError': 2000,
      'DeleteObject success': 50000,
    },
    {
      cpuTimeSec: 1e6,
      allocatedMemory: 1e6 * 2 ** 30,
      allocatedDisk: 1e6 * 1e9,
    },
  );
  assert.deepEqual(rates, {
    workerRequests: 0.3,
    workerRequestCpu: 0.02,
    objectRequests: 0.165,
    objectDuration: 12.5,
    objectSqliteRows: 1.001,
    directoryRows: 2,
    r2WritesAndLists: 4.5,
    r2Reads: 0.36,
    renderCpu: 20,
    renderMemory: 2.5,
    renderDisk: 0.07,
  });
});
test('missing analytics are unknown, explicit zeros are recorded', () => {
  const values = rateEquivalents(null, {}, null, null, {}, null);
  assert.ok(Object.values(values).every((v) => v === null));
  assert.equal(
    rateEquivalents({ requests: 0 }, {}, null, null, {}, null).workerRequests,
    0,
  );
});

function trial(hosted = false) {
  return {
    jobs: { cloud: hosted ? 1 : 0 },
    analytics: {
      web: { requests: 5000000, cpuTimeUs: 15000000000 },
      objects: {
        events: { 'jsrpc success': 499900, 'alarm success': 100 },
        periodic: {
          duration: 200000,
          rowsWritten: 25000000,
          rowsRead: 12500000000,
        },
      },
      directory: { rowsWritten: 25000000, rowsRead: 12500000000 },
      files: { 'GetObject success': 5000000, 'PutObject success': 500000 },
      renderer: hosted
        ? { cpuSeconds: 22500, memoryGiBSeconds: 90000, diskGBSeconds: 720000 }
        : null,
    },
  };
}
test('monthly allowances are shared across routes and applied before rounding', () => {
  const hosted = trial(true),
    device = trial();
  const compare = () =>
    monthlyOverage([
      { trial: hosted, runs: 1 },
      { trial: device, runs: 1 },
    ]);
  assert.equal(compare().total, 0);
  device.analytics.files['PutObject success']++;
  hosted.analytics.objects.events['alarm success']++;
  hosted.analytics.objects.periodic.duration += 0.01;
  hosted.analytics.renderer.cpuSeconds += 1000;
  assert.deepEqual(compare(), {
    worker: 0,
    objectRequests: 0.15,
    objectDuration: 12.5,
    objectRows: 0,
    directory: 0,
    files: 4.5,
    renderer: 0.02,
    total: 17.17,
  });
  const larger = monthlyOverage([{ trial: trial(), runs: 3 }]);
  assert.equal(larger.worker, 1.8);
  assert.equal(larger.objectRows, 37.5);
  assert.equal(larger.directory, 37.5);
  assert.equal(larger.files, 6.3); // One write block plus 5M excess reads
});
test('incomplete readings and invalid repeat counts cannot produce a monthly estimate', () => {
  const data = trial(true);
  assert.throws(() => monthlyOverage([{ trial: data, runs: 0.5 }]), /whole/);
  data.analytics.renderer = null;
  assert.throws(() => monthlyOverage([{ trial: data, runs: 1 }]), /renderer/);
  data.jobs.cloud = 0;
  data.analytics.directory = null;
  assert.throws(
    () => monthlyOverage([{ trial: data, runs: 1 }]),
    /Incomplete analytics/,
  );
});
