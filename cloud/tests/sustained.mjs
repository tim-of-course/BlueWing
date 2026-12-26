// Representative, bounded synthetic work. This is deliberately opt-in.
import process from 'node:process';
import assert from 'node:assert/strict';
import { Pilot, uuid, call, connect, trace } from './pilot.mjs';
import { studioPdf, width, height } from './studio-plan.mjs';

const agents = Number(process.env.BLUEWING_AGENTS ?? 12);
const walls = Number(process.env.BLUEWING_WALLS ?? 3000);
const rounds = Number(process.env.BLUEWING_ROUNDS ?? 3);
const length = Number(process.env.BLUEWING_LENGTH ?? 32);
assert.ok(Number.isFinite(length) && length >= 1 && length <= 720);
assert.ok(
  agents >= 1 &&
    agents <= 32 &&
    walls <= 3500 &&
    walls >= 1 &&
    rounds <= 8 &&
    rounds >= 1,
);
const pilot = new Pilot();
await pilot.login();
const sample = await pilot.create('Model template ' + uuid().slice(0, 6));
const library = await pilot.api('/api/library');
const projectId = uuid(),
  assetId = uuid();
const source = studioPdf();
const base = '/api/projects/' + projectId;
let credential, client;
try {
  const project = {
    ...sample,
    id: projectId,
    name: 'Load · ' + String(walls) + ' walls ' + uuid().slice(0, 6),
  };
  const init = '/api/imports/' + projectId;
  await pilot.api(init, 'POST', { begin: true, name: project.name });
  await pilot.upload(projectId, assetId, source);
  project.sheets.sheet = {
    id: 'sheet',
    name: 'Synthetic model',
    assetId,
    pageIndex: 0,
    width,
    height,
    calibration: { feetPerUnit: 1 / 18 },
  };
  const steel = library.assemblies['steel-wall'];
  project.recipes.steel = {
    ...steel,
    id: 'steel',
    name: 'Load test wall',
    wallTemplate: { ...steel.wallTemplate, height: 10 },
  };
  const group = { id: 'partitions', name: 'Framing', geometryIds: [] };
  for (let i = 0; i < walls; i++) {
    const id = uuid(),
      x = 10 + (i % 60) * Math.min(40, Math.floor((width - length - 10) / 60)),
      y = 10 + Math.floor(i / 60) * 24;
    project.geometries[id] = {
      id,
      name: 'Cross wall ' + String(i),
      kind: 'path',
      sheetId: 'sheet',
      points: [
        { x, y },
        { x: x + length, y },
      ],
    };
    group.geometryIds.push(id);
  }
  project.groups.partitions = group;
  project.assignments.framing = {
    id: 'framing',
    groupId: 'partitions',
    recipeId: 'steel',
    inputs: {},
    allowances: {},
  };
  const size = JSON.stringify(project).length;
  await pilot.api(init, 'POST', project);
  console.log('Model', projectId, 'characters', size);
  const access = await pilot.access(projectId);
  credential = access.credential;
  client = await connect(access.token);
  const run = async (name, args = {}) =>
    call(client, name, { projectId, ...args });
  const index = await run('project_read', { collection: 'groups' });
  assert.equal(index.records[0].geometryCount, walls);
  if (walls > 64) {
    assert.equal(index.records[0].geometryIds, undefined);
    const subset = await run('project_read', {
      ...index.records[0].members,
      limit: 2,
    });
    assert.equal(subset.total, walls);
    assert.equal(subset.next, 2);
    assert.equal(subset.records[0].measurement.length.unit, 'ft');
    assert.ok(
      Math.abs(subset.records[0].measurement.length.value - length / 18) < 1e-8,
    );
  }
  const start = Date.now();
  const jobs = await run('work_start', {
    operationId: uuid(),
    agents: Array.from({ length: agents }, (_, i) => ({
      agent: 'Agent #' + String(i),
      takeoffId: 'main',
      scope: 'Zone ' + String(i),
      sheetId: 'sheet',
    })),
  });
  const before = Date.now();
  const times = [];
  const proposals = await Promise.all(
    jobs.work.map(async ({ workId }, i) => {
      const p = await run('project_read', { workId });
      assert.equal(p.counts.geometries, walls);
      for (let r = 0; r < rounds; r++) {
        const t = Date.now();
        const result = await run('work_edit', {
          workId,
          expectedRevision: r,
          operationId: uuid(),
          commands: Array.from({ length: 8 }, (_, k) =>
            trace(
              'mark-' + String(i) + '-' + String(r) + '-' + String(k),
              2400 + i * 4 + k / 3 + r / 50,
            ),
          ),
        });
        assert.equal(result.revision, r + 1);
        times.push(Date.now() - t);
      }
      return { workId, expectedRevision: rounds, operationId: uuid() };
    }),
  );
  times.sort((a, b) => a - b);
  console.log(
    agents,
    'agents',
    rounds,
    'rounds, 8 commands each. Ready',
    before - start,
    'ms, read and saved',
    Date.now() - before,
    'ms. Per-write median',
    times[Math.floor(times.length * 0.5)],
    'p95',
    times[Math.floor(times.length * 0.95)],
    'ms.',
  );
  const merge = Date.now();
  const parallel = process.env.BLUEWING_PARALLEL !== '0';
  const accepted = await run('work_submit', {
    submissions: proposals,
    parallel,
  });
  assert.deepEqual(
    accepted.reports.map((r) => r.workId),
    proposals.map((r) => r.workId),
  );
  assert.ok(
    accepted.reports.every((r) => r.ok),
    JSON.stringify(accepted.reports.filter((r) => !r.ok).slice(0, 1)),
  );
  console.log(
    'Accepted',
    accepted.reports.length,
    'independent proposals in',
    Date.now() - merge,
    'ms',
  );
  const live = await run('project_read');
  assert.equal(live.revision, agents);
  assert.equal(live.counts.geometries, walls + agents * 8 * rounds);
  const view = await pilot.api(base + '?after=0');
  assert.equal(view.changes.length, agents);
  console.log(
    'Deltas',
    JSON.stringify(view).length,
    'characters for',
    live.counts.geometries - walls,
    'new traces',
  );
  const first = Date.now();
  const pieces = await run('estimate', { name: 'pieces', limit: 2 });
  console.log(
    'Model',
    pieces.data.total,
    'pieces in',
    Date.now() - first,
    'ms. Complete:',
    pieces.data.complete,
    pieces.data.constructionComplete,
  );
  assert.ok(pieces.data.total > 0);
  const hot = Date.now();
  const repeats = await Promise.all(
    Array.from({ length: 8 }, () =>
      run('estimate', { name: 'pieces', limit: 2 }),
    ),
  );
  for (const result of repeats) {
    assert.equal(result.revision, pieces.revision);
    assert.deepEqual(result.data, pieces.data);
  }
  const hits = repeats.filter((r) => r.source === 'cache').length;
  console.log(
    'Eight concurrent identical reads',
    Date.now() - hot,
    'ms,',
    hits,
    'hot hits',
  );
  assert.ok(hits > 0);
  const filtered = await run('estimate', {
    name: 'pieces',
    filter: { geometryId: group.geometryIds[0] },
    limit: 4,
  });
  assert.ok(filtered.data.total > 0 && filtered.data.total < pieces.data.total);
  assert.ok(
    filtered.data.records.every(
      (record) => record.geometryId === group.geometryIds[0],
    ),
  );
  for (const name of ['purchases', 'outputs']) {
    const response = await run('estimate', { name });
    const nested = response.data.records
      .flatMap((row) => Object.values(row))
      .find((v) => v?.detail);
    if (!nested) continue;
    const details = await run('estimate', {
      name,
      revision: response.revision,
      detail: nested.detail,
      limit: 3,
    });
    assert.equal(details.data.next, 3);
    assert.equal(details.data.total, nested.count);
  }
  const preview = await run('estimate', {
    name: 'preview',
    commands: [
      { name: 'geometry.delete', payload: { id: group.geometryIds[0] } },
    ],
  });
  assert.ok(preview.data.changed);
  assert.equal(
    typeof preview.data.previewStatus.constructionComplete,
    'boolean',
  );
  if (!preview.data.previewStatus.constructionComplete)
    assert.ok(preview.data.previewStatus.diagnosticCount > 0);
  if (pieces.data.complete) assert.ok(preview.data.quantityChangeCount > 0);
  assert.ok(
    preview.data.total ===
      preview.data.previewStatus.diagnosticCount +
        preview.data.quantityChangeCount,
  );
  if (preview.data.next !== null) {
    const more = await run('estimate', {
      name: 'preview',
      commands: [
        { name: 'geometry.delete', payload: { id: group.geometryIds[0] } },
      ],
      offset: preview.data.next,
    });
    assert.equal(more.data.total, preview.data.total);
    assert.ok(
      more.data.previewStatus.diagnostics.length > 0 ||
        more.data.quantityChanges.length > 0,
    );
  }
  console.log(
    'Heavy preview confirmed. Revision',
    preview.revision,
    'changes',
    preview.data.quantityChangeCount,
    'diagnostics',
    preview.data.previewStatus.diagnosticCount,
  );
} finally {
  await client?.close();
  if (credential) await pilot.revoke(credential);
  await pilot.signout();
}
