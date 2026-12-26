import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rateEquivalents } from './rates.mjs';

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
