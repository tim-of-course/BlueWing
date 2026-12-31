import assert from 'node:assert/strict';
import { URL } from 'node:url';
import {
  Pilot,
  origin,
  uuid,
  connect,
  call,
  sheet,
  edit,
  trace,
  openLoopback,
} from './pilot.mjs';

const owner = new Pilot();
await owner.login();
const { id: projectId } = await owner.create(
  'Tool catalog ' + uuid().slice(0, 6),
);
const asset = uuid();
const connections = [],
  credentials = [];
let device;
const as = async (access, profile = '', server = origin) => {
  const url = new URL('/mcp', server);
  if (profile) url.searchParams.set('profile', profile);
  const client = await connect(access.token, url);
  connections.push(client);
  return client;
};
async function issue(id, writable) {
  const access = await owner.access(id, writable);
  credentials.push(access.credential);
  return access;
}
try {
  await owner.upload(projectId, asset);
  await owner.api(
    '/api/projects/' + projectId + '/edit',
    'POST',
    edit(0, sheet(asset)),
  );
  const full = await issue(projectId, true);
  const grant = await owner.api(
    '/api/connections',
    'POST',
    { label: 'Suggest', draftOnly: true, projectId },
    201,
  );
  credentials.push(grant.credential);
  const read = await issue(projectId, false),
    all = await issue(null, false);
  const helper = await openLoopback(projectId, full.token);
  device = helper.device;
  const compare = {};
  for (const profile of ['', 'plans', 'trace', 'lead']) {
    const primary = await as(full, profile);
    const desktop = await as(full, profile, helper.endpoint);
    const list = (await primary.listTools()).tools;
    assert.deepEqual((await desktop.listTools()).tools, list);
    compare[profile || 'full'] = {
      count: list.length,
      characters: JSON.stringify(list).length,
    };
    if (!profile) continue;
    assert.ok(compare[profile].characters < compare.full.characters * 0.6);
    const names = list.map((t) => t.name);
    if (profile === 'trace') {
      // The instructions lead to one call per region. Every tool they and
      // the claim name must be in this view.
      const text = primary.getInstructions();
      for (const word of ['work_next finish', 'inspect', 'In parallel'])
        assert.ok(text.includes(word), word);
      const pull = list.find((t) => t.name === 'work_next');
      for (const [tool] of (text + pull.description).matchAll(
        /\b(?:work|sheet|command|project)_[a-z]+/g,
      ))
        assert.ok(names.includes(tool), tool);
      const save = list.find((t) => t.name === 'work_edit').inputSchema;
      for (const { commands } of [
        pull.inputSchema.properties.report.properties,
        save.properties,
      ])
        assert.match(commands.description, /new record IDs with workId/);
    }
    assert.ok(!names.includes('project_edit'));
    assert.equal(names.includes('work_edit'), profile === 'trace');
    assert.equal(names.includes('work_submit'), profile === 'lead');
    assert.equal(names.includes('work_start'), profile === 'lead');
    assert.equal(names.includes('sheet_search'), profile === 'plans');
    assert.equal((await call(desktop, 'project_read')).projectId, projectId);
    assert.equal(
      (await call(primary, 'project_read', { projectId: uuid() }, true)).status,
      403,
    );
    const limited = await as(grant, profile);
    assert.ok(
      !(await limited.listTools()).tools.some((t) =>
        ['project_edit', 'work_submit', 'work_discard'].includes(t.name),
      ),
    );
  }
  const viewer = await as(read, 'trace');
  assert.ok(
    (await viewer.listTools()).tools.every((t) => t.annotations.readOnlyHint),
  );
  const org = await as(all, 'plans');
  const descriptor = (await org.listTools()).tools.find(
    (t) => t.name === 'project_read',
  );
  assert.ok(descriptor.inputSchema.required.includes('projectId'));
  assert.equal((await call(org, 'project_read', { projectId })).revision, 1);
  const planner = await as(full, 'lead', helper.endpoint);
  const tracer = await as(full, 'trace', helper.endpoint);
  const initial = await call(planner, 'estimate', { name: 'coverage' });
  assert.equal(initial.modelSync, 'snapshot');
  // A deferred schema is one named call away, directly and through a helper.
  for (const agent of [tracer, await as(full)]) {
    const [guide] = await call(agent, 'command_guide', {
      names: ['assignment.put'],
    });
    const { description } = guide.schema.properties.wallOverrides;
    const [tree] = await call(
      agent,
      'command_guide',
      JSON.parse(description.split('command_guide ')[1]),
    );
    assert.ok(tree.schema.properties.studSpacing);
  }
  const queue = 'Bound project';
  const { work } = await call(planner, 'work_start', {
    operationId: uuid(),
    queue,
    grid: {
      sheetId: 'sheet',
      scope: 'Counts',
      takeoffId: 'main',
      rows: 1,
      columns: 1,
    },
  });
  const pull = {
    queue,
    worker: 'A',
    operationId: uuid(),
    inspect: { limit: 5, maxDimension: 768, compute: 'device' },
  };
  const attached = await tracer.callTool({
    name: 'work_next',
    arguments: pull,
  });
  assert.equal(Boolean(attached.isError), false);
  assert.equal(attached.content.length, 4);
  assert.ok(!attached._meta?.['bluewing.local/jobs']);
  const { assignment } = JSON.parse(attached.content[0].text);
  const inspected = JSON.parse(attached.content[1].text);
  assert.equal(inspected.source, 'local');
  assert.equal(inspected.workId, assignment.workId);
  assert.equal(inspected.revision, 0);
  assert.deepEqual(inspected.bounds, assignment.bounds);
  assert.equal(JSON.parse(attached.content[2].text).mode, 'combined');
  assert.ok(attached.content[3].data.startsWith('iVBOR'));
  const direct = await as(full, 'trace');
  const repeat = await direct.callTool({ name: 'work_next', arguments: pull });
  assert.deepEqual(
    JSON.parse(repeat.content[0].text),
    JSON.parse(attached.content[0].text),
  );
  assert.equal(JSON.parse(repeat.content[1].text).source, 'helper');
  assert.equal(repeat.content[3].data, attached.content[3].data);
  const { workId, attempt } = assignment;
  assert.equal(work[0].workId, workId);
  const save = {
    operationId: uuid(),
    workId,
    attempt,
    expectedRevision: 0,
    review: true,
    commands: [trace('dot', 30)],
  };
  const checked = await call(tracer, 'work_edit', save);
  assert.equal(checked.revision, 1);
  assert.equal(checked.review.revision, 1);
  assert.equal(checked.review.liveRevision, 1);
  assert.deepEqual(checked.review.warnings, []);
  assert.equal((await call(tracer, 'work_edit', save)).replayed, true);
  await call(tracer, 'work_next', {
    queue,
    worker: 'A',
    operationId: uuid(),
    report: { workId, attempt, status: 'ready', expectedRevision: 1 },
    takeNext: false,
  });
  const review = await call(planner, 'work_review', {
    workId,
    expectedRevision: 1,
  });
  assert.equal(review.liveRevision, 1);
  assert.deepEqual(checked.review, review);
  const merged = await call(planner, 'work_submit', {
    submissions: [
      {
        workId,
        attempt,
        expectedRevision: 1,
        expectedLiveRevision: 1,
        operationId: uuid(),
      },
    ],
  });
  assert.equal(merged.reports[0].ok, true);
  const retry = await tracer.callTool({ name: 'work_next', arguments: pull });
  assert.deepEqual(
    JSON.parse(retry.content[0].text),
    JSON.parse(attached.content[0].text),
  );
  assert.equal(JSON.parse(retry.content[1].text).status, 404);
  const after = await call(planner, 'estimate', { name: 'coverage' });
  assert.equal(after.modelSync, 'changes');
  assert.equal(after.data.total, 1);
  const evidence = await call(await as(read, 'plans'), 'sheet_render', {
    regions: [{ sheetId: 'sheet', maxDimension: 640 }],
    compute: 'device',
  });
  assert.equal(evidence.meta.source, 'helper');
  for (const url of [origin, helper.endpoint.origin]) {
    const r = await fetch(url + '/mcp?profile=unknown', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + full.token,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(r.status, url === origin ? 400 : 403);
    await r.body?.cancel();
  }
  console.log('Discovery by profile', compare);
  console.log(
    'Grant filters, organization and fixed-project keys, loopback and remote discovery, queued handoff and local model catch-up passed.',
  );
} finally {
  await Promise.all(connections.map((c) => c.close()));
  device?.kill();
  for (const id of credentials) await owner.revoke(id);
  await owner.signout();
}
