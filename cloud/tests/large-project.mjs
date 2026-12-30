// Agents, a person and a helper on one made-up project above the size that
// moves to the project server. The default is about 25 MB. Set
// BLUEWING_TRACES=61000 for about 50 MB, near the import limit.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { largeProject, upload } from './large-model.mjs';
import { call, connect, edit, openLoopback, Pilot, uuid } from './pilot.mjs';
import { studioPdf } from './studio-plan.mjs';

const agents = Number(process.env.BLUEWING_AGENTS ?? 4);
const traces = Number(process.env.BLUEWING_TRACES ?? 30_000);
const rounds = 3;
const times = new Map();
async function time(label, run) {
  const start = Date.now();
  const value = await run();
  times.set(label, [...(times.get(label) ?? []), Date.now() - start]);
  return value;
}
const pilot = new Pilot();
await pilot.login();
const library = await pilot.api('/api/library');
const blank = await pilot.create('Large template ' + uuid().slice(0, 6));
const projectId = uuid(),
  assetId = uuid();
const base = '/api/projects/' + projectId;
let credential, client, device;
try {
  const project = {
    ...largeProject(blank, assetId, library, traces),
    id: projectId,
    name: 'Large ' + uuid().slice(0, 6),
  };
  const lines = upload(project);
  const total = Object.keys(project.geometries).length;
  console.log(projectId, (lines.length / 1e6).toFixed(1), 'MB', total);
  const init = '/api/imports/' + projectId;
  await pilot.api(init, 'POST', { begin: true, name: project.name });
  await pilot.upload(projectId, assetId, studioPdf());
  await time('import', () =>
    pilot.api(init, 'POST', new Uint8Array(lines), 200, {
      'content-type': 'application/x-ndjson',
    }),
  );
  const open = () =>
    pilot.api(base, 'GET', undefined, 200, { 'x-bluewing-catch-up-v1': '1' });
  const opened = await time('open', open);
  assert.equal(Object.keys(opened.snapshot.geometries).length, total);
  const access = await pilot.access(projectId);
  credential = access.credential;
  client = await connect(access.token);
  const run = (tool, args = {}, error = false) =>
    call(client, tool, { projectId, ...args }, error);
  const estimate = (label, args) => time(label, () => run('estimate', args));

  const main = { name: 'totals', compute: 'cloud' };
  const first = await estimate('estimate Main, first', main);
  assert.equal(first.source, 'cloud');
  const phase = { ...main, takeoffId: 'phase-1' };
  await estimate('estimate a phase', phase);
  const pieces = await estimate('pieces', { ...phase, name: 'pieces' });
  assert.ok(pieces.data.total > 0);
  assert.equal((await run('estimate', main)).source, 'cache');

  const jobs = await time('start work', () =>
    run('work_start', {
      operationId: uuid(),
      agents: Array.from({ length: agents }, (_, i) => ({
        agent: 'Agent ' + i,
        takeoffId: 'phase-' + ((i % 7) + 1),
        scope: 'Area ' + i,
        sheetId: 'sheet-39',
      })),
    }),
  );
  // A person keeps editing Main while the agents work.
  let revision = 0,
    working = true;
  const [moved] = project.takeoffs.main.owned.geometries;
  const person = (async () => {
    while (working) {
      const request = edit(revision, {
        name: 'geometry.move',
        payload: { ids: [moved], dx: 1, dy: 0 },
      });
      const reply = await time('person edits', () =>
        pilot.request(base + '/edit', 'POST', request, 200).then(
          (r) => r.json(),
          (error) => error,
        ),
      );
      if (reply instanceof Error) {
        // An agent merged first. Take its revision and go on.
        assert.match(reply.message, / 409 /);
        revision = (await run('project_read')).revision;
      } else ({ revision } = reply);
      await delay(400);
    }
  })();
  const start = Date.now();
  const reports = await Promise.all(
    jobs.work.map(async ({ workId }, i) => {
      await time('agent reads', () =>
        run('project_read', { workId, collection: 'geometries', limit: 20 }),
      );
      for (let r = 0; r < rounds; r++)
        await time('agent edits', () =>
          run('work_edit', {
            workId,
            expectedRevision: r,
            operationId: uuid(),
            commands: [0, 1].map((k) => ({
              name: 'geometry.put',
              payload: {
                id: ['mark', i, r, k].join('-'),
                name: 'Count',
                kind: 'count',
                sheetId: 'sheet-39',
                points: [{ x: 100 + i * 60, y: 1700 + r * 4 + k }],
              },
            })),
          }),
        );
      await estimate('agent estimates', { ...main, workId });
      const review = await time('agent reviews', () =>
        run('work_review', { workId, expectedRevision: rounds }),
      );
      assert.equal(review.conflicts?.length ?? 0, 0);
      const reply = await time('agent submits', () =>
        run('work_submit', {
          submissions: [
            { workId, expectedRevision: rounds, operationId: uuid() },
          ],
        }),
      );
      return reply.reports[0];
    }),
  );
  working = false;
  await person;
  console.log(agents, 'agents finished in', Date.now() - start, 'ms');
  assert.ok(
    reports.every((r) => r.ok),
    JSON.stringify(reports.filter((r) => !r.ok)).slice(0, 600),
  );
  const live = await run('project_read');
  const after = await time('open', open);
  let found = 0;
  for (const takeoffId of Object.keys(project.takeoffs))
    found += (await run('project_read', { takeoffId })).counts.geometries;
  assert.equal(found, total + agents * rounds * 2);
  assert.equal(after.revision, live.revision);
  const picture = await time('3D', () =>
    run('construction_render', { takeoffId: 'phase-2', compute: 'cloud' }),
  );
  assert.ok(picture.image.length > 1000);

  // A helper on someone's computer takes over once it holds the project.
  const local = await openLoopback(projectId, access.token);
  ({ device } = local);
  const names = ['outputs', 'coverage', 'purchases', 'surfaces', 'pieces'];
  let reply;
  for (const name of names) {
    reply = await estimate('helper estimates', {
      name,
      takeoffId: 'phase-3',
    });
    if (reply.source === 'helper') break;
    await delay(4000);
  }
  assert.equal(reply.source, 'helper');
  const same = { name: 'diagnostics', takeoffId: 'phase-3' };
  const near = await run('estimate', { ...same, compute: 'device' });
  const far = await run('estimate', { ...same, compute: 'cloud' });
  assert.equal(near.source, 'helper');
  assert.deepEqual(near.data, far.data);
  assert.equal(near.revision, far.revision);
} finally {
  for (const [label, all] of times)
    console.log(label.padEnd(22), all.toSorted((a, b) => a - b).join(' '));
  if (device?.exitCode === null) {
    device.kill();
    await once(device, 'exit');
  }
  await client?.close();
  if (credential) await pilot.revoke(credential);
  await pilot.signout();
}
