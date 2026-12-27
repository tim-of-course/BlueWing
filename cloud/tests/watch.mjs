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
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

const user = new Pilot();
await user.login();
const { id: projectId } = await user.create('Watching ' + uuid().slice(0, 6));
const base = '/api/projects/' + projectId;
const source = uuid();
await user.upload(projectId, source);
const { credential, token } = await user.access(projectId);
const client = await connect(token);
let revoked = false;
try {
  const run = (name, args = {}, error = false) =>
    call(client, name, { projectId, ...args }, error);
  const save = (entry) => user.api(base + '/edit', 'POST', entry);
  await save(edit(0, sheet(source)));
  const wait = (after, error = false) =>
    run('activity', { after, waitSeconds: 8 }, error);
  const pending = wait(1);
  await delay(remote ? 900 : 100);
  const batch = {
    name: 'batch',
    payload: {
      commands: Array.from({ length: 8 }, (_, i) =>
        trace('dot-' + String(i), 20 + i),
      ),
    },
  };
  const started = Date.now();
  await save(edit(1, batch));
  const notice = await pending;
  assert.equal(notice.reason, 'revision');
  assert.equal(notice.revision, 2);
  assert.ok(Date.now() - started < 7000);
  await save(edit(2, { name: 'history.undo' }));
  await save(edit(3, { name: 'history.redo' }));
  const all = [];
  let cursor = { after: 1, offset: 0 };
  while (cursor) {
    const results = await run('project_changes', { ...cursor, limit: 3 });
    for (const change of results.changes)
      for (const row of change.records)
        all.push([change.revision, row.action, row.id]);
    cursor = results.next;
    assert.ok(all.length <= 24);
  }
  assert.deepEqual(
    all,
    [2, 3, 4].flatMap((i) =>
      batch.payload.commands.map((command) => [
        i,
        i === 3 ? 'delete' : 'add',
        command.payload.id,
      ]),
    ),
  );
  const waiting = wait(4);
  await delay(remote ? 900 : 100);
  await user.api(base + '/messages', 'POST', {
    id: 1,
    text: 'Wait for me.',
    operationId: uuid(),
  });
  const message = await waiting;
  assert.equal(message.reason, 'message');
  assert.equal(message.unreadUserMessage, 1);
  assert.equal((await wait(4)).reason, 'current');
  await run('wingman_read');
  assert.equal(
    (await run('activity', { after: 4, waitSeconds: 1 })).reason,
    'timeout',
  );
  const watching = wait(4, true);
  await delay(remote ? 900 : 100);
  await user.revoke(credential);
  revoked = true;
  await save(edit(4, trace('private', 60)));
  assert.equal((await watching).status, 403);
  console.log(
    'Idle wait released on edits and private replies, with an independent timeout, exact delta pagination over undo/redo and access rechecked on wake.',
  );
} finally {
  await client.close();
  if (!revoked) await user.revoke(credential);
  await user.signout();
}
