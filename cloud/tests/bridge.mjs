import {
  openLoopback,
  Pilot,
  uuid,
  call,
  connect,
  sheet,
  edit,
  trace,
} from './pilot.mjs';
import assert from 'node:assert/strict';

const browser = new Pilot();
await browser.login();
const { id: projectId } = await browser.create(
  'Local bridge ' + uuid().slice(0, 6),
);
const base = '/api/projects/' + projectId;
const { credential, token } = await browser.access(projectId, true);
let client,
  device,
  second,
  remoteClient,
  revoked = false;
try {
  const assetId = uuid();
  await browser.upload(projectId, assetId);
  await browser.api(base + '/edit', 'POST', edit(0, sheet(assetId)));
  const bridge = await openLoopback(projectId, token);
  device = bridge.device;
  const endpoint = bridge.endpoint;
  const headers = {
    authorization: 'Bearer ' + token,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  assert.equal(
    (await fetch(endpoint, { method: 'POST', body: '{}' })).status,
    401,
  );
  assert.equal(
    (
      await fetch(endpoint, {
        method: 'POST',
        headers: { ...headers, origin: 'https://example.org' },
        body: '{}',
      })
    ).status,
    403,
  );
  client = await connect(token, endpoint);
  second = await connect(token, endpoint);
  remoteClient = await connect(token);
  const tools = await client.listTools();
  assert.ok(tools.tools.some((t) => t.name === 'work_start'));
  assert.ok(tools.tools.some((t) => t.name === 'sheet_find'));
  const run = (c, tool, args = {}) => call(c, tool, { projectId, ...args });
  const regions = [{ sheetId: 'sheet', maxDimension: 1000 }];
  const [one, two, find] = await Promise.all([
    run(client, 'sheet_render', { regions }),
    run(second, 'sheet_render', { regions, compute: 'device' }),
    run(second, 'sheet_find', { sheetIds: ['sheet'], needle: 'FLOOR PLAN' }),
  ]);
  assert.equal(one.meta.source, 'local');
  assert.equal(two.meta.source, 'local');
  assert.ok(two.image === one.image);
  const jpeg = await run(client, 'sheet_render', {
    regions: [{ ...regions[0], jpegQuality: 82 }],
    compute: 'device',
  });
  assert.equal(jpeg.meta.source, 'local');
  assert.equal(jpeg.content[1].mimeType, 'image/jpeg');
  assert.ok(jpeg.image.startsWith('/9j/'));
  assert.equal(find.sheets[0].matches.length, 1);
  assert.equal(find.sheets[0].source, 'local');
  const screen = {
    terms: ['fLoOR    PLAN', 'A2.0'],
    matchAll: true,
    compute: 'device',
  };
  const localSearch = await run(client, 'sheet_search', screen);
  assert.equal(localSearch.checked, 1);
  assert.deepEqual(localSearch.sources, { local: 1 });
  assert.equal(localSearch.next, null);
  assert.equal(localSearch.matches[0].sheetId, 'sheet');
  assert.match(localSearch.matches[0].excerpt, /FLOOR PLAN/i);
  assert.deepEqual(localSearch.review, []);
  const personal = await run(remoteClient, 'sheet_search', screen);
  assert.deepEqual(personal.sources, { helper: 1 });
  assert.deepEqual(personal.matches, localSearch.matches);
  const cold = await run(client, 'sheet_search', {
    ...screen,
    compute: 'cloud',
  });
  assert.deepEqual(cold.matches, localSearch.matches);
  const warm = await run(remoteClient, 'sheet_search', {
    ...screen,
    compute: 'cloud',
    terms: ['unlisted tag', 'A2.0'],
  });
  assert.deepEqual(warm.matches, []);
  assert.deepEqual(warm.sources, { cache: 1 });
  const publicResult = await run(client, 'sheet_render', {
    regions,
    compute: 'cloud',
  });
  assert.ok(['cache', 'cloud'].includes(publicResult.meta.source));
  assert.ok(publicResult.image === one.image);
  const before = await run(second, 'project_read');
  await run(client, 'project_edit', {
    takeoffId: 'main',
    expectedRevision: before.revision,
    commands: [trace('mark-1')],
    operationId: uuid(),
  });
  assert.equal((await run(second, 'project_read')).counts.geometries, 1);
  assert.equal(
    (
      await call(
        second,
        'sheet_search',
        { projectId, ...screen, revision: localSearch.revision },
        true,
      )
    ).status,
    409,
  );
  const estimate = await run(second, 'estimate', { name: 'coverage' });
  assert.equal(estimate.source, 'local');
  assert.equal(estimate.data.total, 1);
  assert.equal(estimate.modelSync, 'snapshot');
  const current = await run(client, 'estimate', { name: 'coverage' });
  assert.equal(current.modelSync, 'current');
  assert.deepEqual(current.data, estimate.data);
  const { work } = await run(client, 'work_start', {
    operationId: uuid(),
    agents: [{ agent: 'probe', takeoffId: 'main', scope: '*' }],
  });
  const { workId } = work[0];
  const onBranch = await run(second, 'sheet_search', { workId, ...screen });
  assert.equal(onBranch.workId, workId);
  assert.equal(onBranch.revision, 0);
  assert.deepEqual(onBranch.matches, localSearch.matches);
  const initial = await run(second, 'estimate', { name: 'coverage', workId });
  assert.equal(initial.modelSync, 'base');
  assert.equal(initial.revision, 0);
  assert.equal(initial.data.total, 1);
  await run(client, 'work_edit', {
    workId,
    operationId: uuid(),
    expectedRevision: 0,
    commands: [trace('mark-2', 20)],
  });
  const [privateHead, live] = await Promise.all([
    run(second, 'estimate', { name: 'coverage', workId }),
    run(client, 'estimate', { name: 'coverage' }),
  ]);
  assert.equal(privateHead.modelSync, 'changes');
  assert.equal(privateHead.revision, 1);
  assert.equal(privateHead.data.total, 2);
  assert.equal(live.data.total, 1);
  assert.equal(live.modelSync, 'current');
  const impact = await run(client, 'work_review', {
    workId,
    expectedRevision: 1,
    quantities: true,
    compute: 'device',
  });
  assert.equal(impact.source, 'local');
  assert.equal(impact.revision, 1);
  assert.equal(impact.liveRevision, live.revision);
  assert.equal(impact.data.changed, true);
  assert.equal(
    (await run(second, 'estimate', { workId, name: 'coverage' })).data.total,
    2,
  );
  await run(client, 'work_submit', {
    submissions: [{ workId, operationId: uuid(), expectedRevision: 1 }],
  });
  const updated = await run(second, 'estimate', { name: 'coverage' });
  assert.equal(updated.modelSync, 'changes');
  assert.equal(updated.data.total, 2);
  await browser.api(
    base + '/edit',
    'POST',
    edit(updated.revision, { name: 'history.undo' }),
  );
  const undone = await run(client, 'estimate', { name: 'coverage' });
  assert.equal(undone.modelSync, 'changes');
  assert.equal(undone.data.total, 1);
  // Both transports share the same model pool. Start from a live model the
  // loopback client already has, then make independent edits in two forks.
  const viaRemote = (args = {}) =>
    run(remoteClient, 'estimate', {
      name: 'coverage',
      compute: 'device',
      ...args,
    });
  const shared = await viaRemote();
  assert.equal(shared.source, 'helper');
  assert.equal(shared.modelSync, 'current');
  const forks = await run(remoteClient, 'work_start', {
    operationId: uuid(),
    agents: ['left', 'right'].map((scope) => ({
      agent: scope,
      takeoffId: 'main',
      scope,
    })),
  });
  await Promise.all(
    forks.work.map(async ({ workId }, i) => {
      const original = await viaRemote({ workId });
      assert.equal(original.modelSync, 'base');
      assert.equal(original.data.total, 1);
      await run(remoteClient, 'work_edit', {
        workId,
        operationId: uuid(),
        expectedRevision: 0,
        commands: Array.from({ length: i + 1 }, (_, n) =>
          trace('change-' + String(n), 70 + i * 10 + n),
        ),
      });
      const changed = await viaRemote({ workId });
      assert.equal(changed.modelSync, 'changes');
      assert.equal(changed.data.total, i + 2);
      const verify = await run(client, 'estimate', {
        workId,
        name: 'coverage',
      });
      assert.equal(verify.modelSync, 'current');
      assert.deepEqual(verify.data, changed.data);
      await run(client, 'work_discard', { workId, operationId: uuid() });
    }),
  );
  assert.equal((await viaRemote()).data.total, 1);
  console.log(
    'Remote and loopback calls reused one live base and two independently advanced draft models.',
  );
  console.log(
    'The helper reused a live model, forked it at revision zero and applied the private, merged and undone suffixes.',
  );
  const message = await fetch(endpoint, {
    method: 'POST',
    headers: { ...headers, 'mcp-protocol-version': '2025-11-25' },
    body: JSON.stringify({
      id: 1,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'sheet_text',
        arguments: { projectId, sheetId: 'sheet', compute: 'device' },
      },
    }),
  });
  const content = await message.text();
  assert.ok(
    content.includes('FLOOR PLAN') &&
      content.includes('local') &&
      !content.includes('bluewing.local/jobs'),
  );
  console.log(
    'Two loopback MCP clients shared a local renderer. Latest and legacy transports, writes and image parity verified.',
  );
  await browser.revoke(credential);
  revoked = true;
  assert.equal(
    (await fetch(endpoint, { method: 'POST', headers, body: '{}' })).status,
    401,
  );
  console.log(
    'Loopback authorization, Origin rejection and revocation verified.',
  );
} finally {
  await client?.close().catch(() => {});
  await second?.close().catch(() => {});
  await remoteClient?.close().catch(() => {});
  if (device?.exitCode === null) device.kill();
  if (!revoked) await browser.revoke(credential);
  await browser.signout();
}
