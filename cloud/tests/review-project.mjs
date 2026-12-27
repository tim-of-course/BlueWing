import assert from 'node:assert/strict';
import { Pilot, uuid, call, connect, edit } from './pilot.mjs';
import { studioPdf, sampleCommands } from './studio-plan.mjs';

// Use the pilot's QA account, scoped to a new project for each browser.
// Exercise a real MCP client without using an AI subscription.
export async function withReviewProject(check) {
  const owner = new Pilot();
  await owner.login();
  let client, credential;
  try {
    const { id: projectId } = await owner.create(
      'Alder Yard · Studio build-out',
    );
    const base = '/api/projects/' + projectId;
    const asset = uuid();
    await owner.upload(
      projectId,
      asset,
      studioPdf(),
      'Alder Yard - Level 01.pdf',
    );
    const commands = sampleCommands(asset, await owner.api('/api/library'));
    await owner.api(
      base + '/edit',
      'POST',
      edit(0, { name: 'batch', payload: { commands } }),
    );
    const key = await owner.api(
      '/api/connections',
      'POST',
      {
        projectId,
        writable: false,
        draftOnly: true,
        label: 'Review check',
      },
      201,
    );
    credential = key.credential;
    client = await connect(key.token);
    await check({
      projectId,
      async reply(question) {
        const { messages } = await call(client, 'wingman_read', { projectId });
        assert.equal(messages.at(-1)?.text, question);
        const shared = messages.at(-1)?.views[0];
        assert.equal(shared?.view.sheetId, 'partitions');
        assert.equal(shared.annotations.length, 1);
        assert.equal(shared.annotations[0].kind, 'arrow');
        const tip = shared.annotations[0].points.at(-1);
        assert.ok(
          Math.abs(tip.x - 0.495) < 0.01 && Math.abs(tip.y - 0.31) < 0.01,
        );
        const image = await client.callTool({
          name: 'wingman_image',
          arguments: { projectId, imageId: shared.image.id },
        });
        assert.equal(image.content[0].mimeType, 'image/png');
        const png = Buffer.from(image.content[0].data, 'base64');
        assert.equal(png.readUInt32BE(16), shared.image.width);
        assert.equal(png.readUInt32BE(20), shared.image.height);
        await call(client, 'wingman_send', {
          projectId,
          operationId: uuid(),
          text: 'Each W1 partition is 24 feet long and 10 feet high. Here’s the west wall of the boardroom on A1.01.',
          view: {
            revision: 1,
            takeoffId: 'main',
            sheetId: 'partitions',
            mode: 'combined',
            bounds: { x: 475, y: 235, width: 850, height: 660 },
            caption: 'Boardroom · West partition',
          },
        });
      },
    });
    assert.equal(
      (await call(client, 'project_read', { projectId })).revision,
      1,
    );
  } finally {
    await client?.close();
    if (credential) await owner.revoke(credential);
    await owner.signout();
  }
}
