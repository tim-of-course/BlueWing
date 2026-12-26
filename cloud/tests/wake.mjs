// Run "prepare", restart wrangler (or roll out the new Worker), then "verify".
// Run "receipt" at least a minute later to retry after draft cleanup.
// Only synthetic project and receipt IDs are carried across the restart.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { URL } from 'node:url';
import process from 'node:process';
import assert from 'node:assert/strict';
import {
  Pilot,
  uuid,
  connect,
  call,
  edit,
  sheet,
  trace,
  remote,
} from './pilot.mjs';

const phase = process.argv[2];
const tmp = new URL('../../tmp/', import.meta.url);
mkdirSync(tmp, { recursive: true });
const file = new URL(remote ? 'wake-remote.json' : 'wake-local.json', tmp);
const pilot = new Pilot();
await pilot.login();
let client, credential;
try {
  assert.ok(
    ['prepare', 'verify', 'receipt'].includes(phase),
    'Choose prepare, verify or receipt.',
  );
  const project =
    phase === 'prepare'
      ? await pilot.create('Restore ' + uuid().slice(0, 6))
      : JSON.parse(readFileSync(file, 'utf8'));
  const { id: projectId } = project;
  const base = '/api/projects/' + projectId;
  const access = await pilot.access(projectId);
  credential = access.credential;
  client = await connect(access.token);
  const run = (name, args = {}) => call(client, name, { projectId, ...args });
  const commit = (command) => pilot.api(base + '/edit', 'POST', command);
  if (phase === 'receipt') {
    const { submits, merged, finish, next } = project;
    if (finish) assert.deepEqual(await run('work_next', finish), next);
    assert.ok(submits?.length && merged);
    assert.deepEqual(
      await run('work_submit', { submissions: submits }),
      merged,
    );
    const collision = await run('work_submit', {
      submissions: [{ ...submits[0], expectedRevision: 2 }],
    });
    assert.equal(collision.reports[0].status, 409);
    const view = await run('project_read');
    assert.equal(view.revision, 73);
    assert.equal(view.counts.geometries, 70);
    console.log(
      'The live receipt survived cleanup. A replay returned exactly once and a changed payload failed.',
    );
  } else if (phase === 'prepare') {
    const asset = uuid();
    await pilot.upload(projectId, asset);
    await commit(edit(0, sheet(asset)));
    const first = await run('sheet_search', {
      terms: ['FLOOR'],
      compute: 'cloud',
    });
    assert.equal(first.matches.length, 1);
    assert.deepEqual(first.sources, { cloud: 1 });
    const plan = await run('work_start', {
      operationId: uuid(),
      agents: ['A', 'B'].map((scope) => ({
        agent: scope,
        takeoffId: 'main',
        sheetId: 'sheet',
        scope,
      })),
    });
    const [a, b] = plan.work;
    const inspected = await run('project_read', { workId: b.workId });
    assert.equal(inspected.revision, 0);
    assert.equal(inspected.counts.geometries, 0);
    const saved = {
      workId: a.workId,
      expectedRevision: 0,
      commands: [trace('early', 23)],
      operationId: uuid(),
    };
    await run('work_edit', saved);
    const queue = 'Finish inspections';
    await run('work_start', {
      queue,
      operationId: uuid(),
      agents: ['C', 'D'].map((scope) => ({
        agent: scope,
        takeoffId: 'main',
        scope,
        sheetId: 'sheet',
      })),
    });
    const pull = { queue, worker: 'Lead', operationId: uuid() };
    const issued = await run('work_next', pull);
    const { workId, attempt } = issued.assignment;
    await run('work_edit', {
      workId,
      attempt,
      expectedRevision: 0,
      commands: [trace('resume', 25)],
      operationId: uuid(),
    });
    let last;
    for (let i = 1; i < 70; i++) {
      last = edit(i, trace('live-' + String(i), 30 + i));
      const result = await commit(last);
      assert.equal(result.revision, i + 1);
    }
    await commit(edit(70, { name: 'history.undo' }));
    writeFileSync(
      file,
      JSON.stringify({ id: projectId, a, b, saved, last, pull, issued }),
    );
    console.log(
      'Saved checkpoint 64, live undo at 71, private drafts, one claimed assignment and a pending task on base 1.',
    );
  } else {
    const { a, b, saved, last, pull, issued } = project;
    const warm = await run('sheet_search', {
      terms: ['PLAN'],
      compute: 'cloud',
    });
    assert.equal(warm.matches.length, 1);
    assert.deepEqual(warm.sources, { cache: 1 });
    assert.deepEqual(await run('work_next', pull), issued);
    const finish = {
      ...pull,
      operationId: uuid(),
      report: {
        workId: issued.assignment.workId,
        attempt: issued.assignment.attempt,
        expectedRevision: 1,
        status: 'finish',
        commands: [trace('completed', 28)],
      },
    };
    const next = await run('work_next', finish);
    assert.equal(next.saved.revision, 2);
    assert.equal(next.saved.status, 'ready');
    assert.equal(next.assignment.agent, 'D');
    assert.equal(next.assignment.baseRevision, 1);
    assert.equal(next.counts.ready, 1);
    assert.equal(next.counts.claimed, 1);
    assert.ok(next.workCursor > issued.workCursor);
    for (const job of [issued.assignment, next.assignment])
      await run('work_discard', {
        workId: job.workId,
        operationId: uuid(),
        attempt: job.attempt,
        expectedRevision: job.agent === 'C' ? 2 : 0,
      });
    const fresh = await pilot.api(base + '?after=1');
    assert.equal(fresh.revision, 71);
    assert.equal(fresh.snapshot.geometries['live-69'], undefined);
    assert.equal(Object.keys(fresh.snapshot.geometries).length, 68);
    assert.equal(fresh.history.redo.length, 1);
    assert.equal((await commit(last)).replayed, true);
    assert.equal((await run('work_edit', saved)).replayed, true);
    assert.equal(
      (await run('project_read', { workId: a.workId })).counts.geometries,
      1,
    );
    assert.equal(
      (await run('project_read', { workId: b.workId })).counts.geometries,
      0,
    );
    assert.equal(
      (await commit(edit(71, { name: 'history.redo' }))).revision,
      72,
    );
    const submits = [
      { workId: a.workId, expectedRevision: 1, operationId: uuid() },
    ];
    const merged = await run('work_submit', { submissions: submits });
    assert.equal(merged.reports[0].ok, true);
    assert.deepEqual(
      await run('work_submit', { submissions: submits }),
      merged,
    );
    await run('work_discard', { workId: b.workId, operationId: uuid() });
    const state = await pilot.api(base);
    assert.equal(state.revision, 73);
    assert.equal(Object.keys(state.snapshot.geometries).length, 70);
    assert.ok(
      state.snapshot.geometries['live-69'] && state.snapshot.geometries.early,
    );
    for (const index of [1, 63, 64, 65, 70, 71, 72, 73]) {
      const { snapshot } = await pilot.api(base + '/versions/' + String(index));
      assert.equal(snapshot.revision, index);
      const count =
        index <= 70 ? index - 1 : index === 71 ? 68 : index === 72 ? 69 : 70;
      assert.equal(Object.keys(snapshot.geometries).length, count);
      assert.equal(Boolean(snapshot.geometries.early), index === 73);
    }
    const delta = await pilot.api(base + '?after=70');
    assert.deepEqual(
      delta.changes.map((c) => c.action),
      ['undo', 'redo', 'edit'],
    );
    writeFileSync(
      file,
      JSON.stringify({ id: projectId, submits, merged, finish, next }),
    );
    console.log(
      'Restored revision 71, redo, receipts, both drafts, the queue and their original bases. Merge applied exactly once.',
    );
  }
} finally {
  await client?.close();
  if (credential) await pilot.revoke(credential);
  await pilot.signout();
}
