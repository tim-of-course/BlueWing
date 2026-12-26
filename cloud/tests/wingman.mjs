import { Pilot, uuid, call, connect, sheet, edit } from './pilot.mjs';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';

const owner = new Pilot();
await owner.login();
const { id: projectId } = await owner.create('Message test');
const base = '/api/projects/' + projectId;
const assetId = uuid();
await owner.upload(projectId, assetId);
await owner.api(base + '/edit', 'POST', edit(0, sheet(assetId)));
const { credential, token } = await owner.access(projectId);
let client;
try {
  client = await connect(token);
  const run = (name, args = {}, failure = false) =>
    call(client, name, { projectId, ...args }, failure);
  const last = (await run('wingman_read')).last;
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  const image = await owner.api(base + '/images/new', 'POST', png, 200, {
    'content-type': 'image/png',
  });
  await owner.api(base + '/messages', 'POST', {
    operationId: uuid(),
    id: last + 1,
    text: 'Check door counts',
    attachments: [{ id: image.id, name: 'Detail', width: 1, height: 1 }],
  });
  const contact = () =>
    client.callTool({ name: 'project_read', arguments: { projectId } });
  const notice = await contact();
  assert.equal(
    JSON.parse(notice.content[1].text).wingman.latestUserMessageId,
    last + 1,
  );
  const incoming = await run('wingman_read', { after: last });
  assert.equal(incoming.messages[0].text, 'Check door counts');
  assert.equal((await contact()).content.length, 1);
  const picture = await client.callTool({
    name: 'wingman_image',
    arguments: { projectId, imageId: image.id },
  });
  assert.equal(picture.content[0].data, png.toString('base64'));
  await owner.api(base + '/pause', 'POST', { paused: true });
  assert.equal((await run('project_read', {}, true)).status, 409);
  assert.equal((await run('wingman_read')).paused, true);
  const view = {
    revision: 1,
    takeoffId: 'main',
    sheetId: 'sheet',
    mode: 'combined',
    bounds: { x: 20, y: 50, width: 160, height: 80 },
    caption: 'Check this area',
  };
  const input = { text: 'Waiting for you', operationId: uuid(), view };
  assert.equal(
    (
      await run(
        'wingman_send',
        { ...input, view: { ...view, revision: 0 } },
        true,
      )
    ).status,
    409,
  );
  assert.equal(
    (
      await run(
        'wingman_send',
        { ...input, view: { ...view, bounds: { ...view.bounds, x: 600 } } },
        true,
      )
    ).status,
    400,
  );
  const reply = await run('wingman_send', input);
  assert.equal(reply.sender, 'agent');
  assert.equal((await run('wingman_send', input)).id, reply.id);
  const chat = await owner.api(base + '/messages?after=' + String(last));
  assert.equal(chat.messages.length, 2);
  const saved = chat.messages[1].views[0];
  assert.deepEqual(saved.frame, { width: 1536, height: 768 });
  assert.deepEqual(saved.view.bounds, view.bounds);
  assert.equal(saved.caption, view.caption);
  console.log('Wingman messages, images, pause and idempotent reply passed.');
} finally {
  await owner.api(base + '/pause', 'POST', { paused: false });
  await client?.close();
  await owner.revoke(credential);
  await owner.signout();
}
