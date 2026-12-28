import { test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import assert from 'node:assert/strict';
import { assetApi } from '../src/assets.ts';
import { maxPreview } from '../../src/cloud/protocol.ts';
import { PAGE_RENDERER_VERSION } from '../../src/pdf/image-resolution.ts';

const png = (width, height, size = 80) => {
  const data = new Uint8Array(size);
  const view = new DataView(data.buffer);
  [0x89504e47, 0x0d0a1a0a, 13, 0x49484452, width, height].forEach((n, i) =>
    view.setUint32(i * 4, n),
  );
  view.setUint32(size - 8, 0x49454e44);
  return data;
};
const actor = (id, values = {}) => ({
  id,
  orgId: 'org',
  role: 'editor',
  key: id,
  kind: 'session',
  projectId: null,
  writable: true,
  draftOnly: false,
  computeOnly: 0,
  noCloudJobs: 0,
  ...values,
});

function fixture() {
  const db = new Database(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(dir)
    .filter((s) => s.endsWith('.sql'))
    .sort())
    db.exec(readFileSync(new URL(name, dir), 'utf8'));
  db.exec(`INSERT INTO organizations(id,name) VALUES('org','Studio');
    INSERT INTO members(id,org_id,name,role) VALUES('ann','org','Ann','editor'),('vic','org','Vic','viewer');
    INSERT INTO credentials(id,member_id,kind,label,writable,expires)
      VALUES('ann','ann','session','',1,unixepoch()+60),('vic','vic','session','',1,unixepoch()+60);
    INSERT INTO projects(id,org_id,name,creator,ready,revision)
      VALUES('p','org','P','ann',1,0),('copy','org','C','ann',1,0),('import','org','I','ann',0,-1);
    INSERT INTO assets(project_id,id,name,bytes,creator,ready,source_project_id,source_asset_id)
      VALUES('p','pdf','A.pdf',4194305,'ann',1,NULL,NULL),('p','half','B.pdf',4194305,'ann',0,NULL,NULL),
        ('p','small','S.pdf',4194304,'ann',1,NULL,NULL),
        ('copy','link','A.pdf',4194305,'ann',1,'p','pdf'),('import','pdf','A.pdf',4194305,'ann',1,NULL,NULL);`);
  const files = new Map();
  const env = {
    DIRECTORY: {
      prepare: (sql) => ({
        bind: (...args) => ({
          first: async () => db.query(sql).get(...args),
        }),
      }),
    },
    FILES: {
      put: async (key, body) => void files.set(key, new Uint8Array(body)),
      get: async (key) => {
        const body = files.get(key);
        return body ? { body, size: body.length, httpEtag: '"e"' } : null;
      },
      // Two keys at a time, like a long PDF's listing.
      list: async ({ prefix, cursor }) => {
        const keys = [...files.keys()].filter((k) => k.startsWith(prefix));
        const from = Number(cursor ?? 0);
        const truncated = keys.length > from + 2;
        return {
          objects: keys.slice(from, from + 2).map((key) => ({ key })),
          truncated,
          ...(truncated ? { cursor: String(from + 2) } : {}),
        };
      },
    },
  };
  const send = async (who, project, asset, path, body, renderer) => {
    const url = new URL('https://example.test/');
    url.searchParams.set('renderer', renderer ?? PAGE_RENDERER_VERSION);
    const request = new Request(url, {
      method: body ? 'PUT' : 'GET',
      ...(body
        ? { body, headers: { 'content-length': String(body.length) } }
        : {}),
    });
    return assetApi(env, who, project, asset, path, request);
  };
  return { files, send };
}
const denied = (promise, status) =>
  assert.rejects(promise, (error) => error.status === status);

test('a preview belongs to one original, page and renderer, and follows its links', async () => {
  const { files, send } = fixture();
  const ann = actor('ann'),
    image = png(640, 427);
  for (const page of [0, 1, 12])
    await send(ann, 'p', 'pdf', `preview-${page}`, image);
  assert.deepEqual(
    [...files.keys()],
    [0, 1, 12].map(
      (page) =>
        `orgs/org/projects/p/sources/pdf.pdf.preview/${PAGE_RENDERER_VERSION}/${page}`,
    ),
  );
  for (const [project, asset, limit] of [
    ['p', 'pdf', 1000],
    ['copy', 'link', 0],
  ]) {
    const list = await send(ann, project, asset, 'preview');
    assert.deepEqual(await list.json(), { pages: [0, 1, 12], limit });
    const reply = await send(ann, project, asset, 'preview-12');
    assert.equal(reply.headers.get('cache-control'), 'private, no-store');
    assert.equal(reply.headers.get('content-type'), 'image/png');
    assert.equal(reply.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(new Uint8Array(await reply.arrayBuffer()), image);
  }
  await denied(send(ann, 'p', 'pdf', 'preview-2'), 404);
  await denied(send(ann, 'p', 'pdf', 'preview-1', undefined, 'other'), 404);
});

test('only current editors of a published project add previews, and agents see none', async () => {
  const { files, send } = fixture();
  const image = png(640, 427);
  await denied(
    send(actor('vic', { role: 'viewer' }), 'p', 'pdf', 'preview-0', image),
    403,
  );
  // The session was opened as an editor, before the member became a viewer.
  await denied(send(actor('vic'), 'p', 'pdf', 'preview-0', image), 403);
  for (const kind of ['token', 'grant']) {
    await denied(send(actor('ann', { kind }), 'p', 'pdf', 'preview'), 403);
    await denied(
      send(actor('ann', { kind }), 'p', 'pdf', 'preview-0', image),
      403,
    );
  }
  await denied(send(actor('ann'), 'import', 'pdf', 'preview-0', image), 403);
  await denied(send(actor('ann'), 'p', 'half', 'preview-0', image), 404);
  assert.equal(files.size, 0);
});

test('an editor of a copy cannot change the source project previews', async () => {
  const { files, send } = fixture();
  const ann = actor('ann');
  await send(ann, 'p', 'pdf', 'preview-0', png(640, 427));
  const [[key, stored]] = files;
  for (const page of [0, 1])
    await denied(
      send(ann, 'copy', 'link', `preview-${page}`, png(427, 640)),
      403,
    );
  assert.deepEqual([...files], [[key, stored]]);
});

test('small PDFs have no previews to list or add', async () => {
  const { files, send } = fixture();
  const list = await send(actor('ann'), 'p', 'small', 'preview');
  assert.deepEqual(await list.json(), { pages: [], limit: 0 });
  await denied(
    send(actor('ann'), 'p', 'small', 'preview-0', png(640, 427)),
    403,
  );
  assert.equal(files.size, 0);
});

test('the server rejects anything but a bounded 640-pixel PNG', async () => {
  const { files, send } = fixture();
  const cut = png(640, 427).slice(0, 70);
  const jpeg = png(640, 427);
  jpeg[0] = 0xff;
  for (const [image, status] of [
    [png(640, 0), 400],
    [png(639, 427), 400],
    [png(7200, 4800), 400],
    [cut, 400],
    [jpeg, 400],
    [new Uint8Array(20), 400],
    [png(640, 427, maxPreview + 1), 413],
  ])
    await denied(send(actor('ann'), 'p', 'pdf', 'preview-0', image), status);
  await denied(
    send(actor('ann'), 'p', 'pdf', 'preview-1000', png(640, 427)),
    403,
  );
  assert.equal(files.size, 0);
  await send(actor('ann'), 'p', 'pdf', 'preview-0', png(427, 640));
  assert.equal(files.size, 1);
});
