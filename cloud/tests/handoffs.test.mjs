import { test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import assert from 'node:assert/strict';
import { URL } from 'node:url';
import { handoffApi } from '../src/handoffs.ts';

const upload = {
  id: 'm',
  orgId: 'org',
  kind: 'token',
  role: 'editor',
  writable: true,
  upload: true,
  projectId: 'job',
};
const viewer = { ...upload, kind: 'session', role: 'viewer', upload: false };

function setup() {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  const dir = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(dir).sort())
    db.exec(readFileSync(new URL(name, dir), 'utf8'));
  db.exec(`INSERT INTO organizations(id,name,storage_limit) VALUES('org','A',100);
    INSERT INTO members(id,org_id,name,role) VALUES('m','org','A','owner');
    INSERT INTO projects(id,org_id,name,creator,ready) VALUES('job','org','Job','m',1);`);
  const files = new Map();
  // Hooks let a test hold one request while another finishes.
  const state = { stopped: false, putting: () => {}, counting: () => {} };
  const statement = (sql, args = []) => ({
    bind: (...values) => statement(sql, values),
    run: async () => ({
      meta: { changes: db.query(sql).run(...args).changes },
    }),
  });
  const env = {
    DIRECTORY: { prepare: statement },
    FILES: {
      put: async (key, body, { customMetadata }) => {
        const text = await new Response(body).text();
        await state.putting(text);
        files.set(key, {
          key,
          text,
          size: text.length,
          uploaded: new Date(5000),
          customMetadata,
        });
      },
      head: async (key) => {
        const file = files.get(key) ?? null;
        await state.counting(file);
        return file;
      },
      get: async (key) =>
        files.has(key) ? { body: files.get(key).text } : null,
      list: async ({ prefix }) => ({
        objects: [...files.values()].filter(({ key }) =>
          key.startsWith(prefix),
        ),
      }),
    },
    PROJECTS: {
      getByName: () => ({
        contact: async () => ({ stopped: state.stopped }),
        // The project also ignores spaces around an ID.
        query: async ({ takeoffId }) =>
          ['main', 'alt', 'CO 01/é'].includes(takeoffId.trim())
            ? { ok: true, value: {} }
            : { ok: false, status: 404, message: 'Takeoff not found' },
      }),
    },
  };
  const address = (takeoffId, init) =>
    'https://bluewing.test/?' +
    new URLSearchParams({
      ...(takeoffId ? { takeoffId } : {}),
      ...(init ? { draft: init.draft } : {}),
    });
  const call = (actor, takeoffId, init) =>
    handoffApi(
      env,
      actor,
      'job',
      new Request(address(takeoffId, init), {
        method: init ? 'PUT' : 'GET',
        ...(init
          ? {
              body: init.text,
              headers: { 'content-length': String(init.text.length) },
            }
          : {}),
      }),
    );
  const put = (text, draft = true, takeoffId = 'main', actor = upload) =>
    call(actor, takeoffId, { text, draft });
  const list = async () => (await call(viewer)).json();
  /** What the organization is charged, before and after hourly counting. */
  const charged = () =>
    db
      .query("SELECT sum(bytes) AS n FROM stored_bytes WHERE org_id='org'")
      .get().n ?? 0;
  const count = () => db.exec('UPDATE attachments SET counted=1');
  return { db, files, state, call, put, list, charged, count };
}

test('each takeoff keeps its latest document, and any member can read it', async () => {
  const { files, call, put, list, charged, count } = setup();
  assert.deepEqual(await list(), []);
  await assert.rejects(call(viewer, 'main'), /No handoff document/);
  await put('first draft');
  await put('change order', true, 'alt');
  assert.equal(charged(), 23);
  count();
  await put('done', false);
  assert.equal(charged(), 16, 'A replaced document is not charged');
  await put('a longer version', false);
  assert.equal(charged(), 28);
  assert.deepEqual(
    (await list()).sort((a, b) => a.takeoffId.localeCompare(b.takeoffId)),
    [
      { takeoffId: 'alt', draft: true, updated: 5000 },
      { takeoffId: 'main', draft: false, updated: 5000 },
    ],
  );
  const reply = await call(viewer, 'main');
  assert.equal(await reply.text(), 'a longer version');
  // Opening its address must never run it as a page of this site.
  assert.equal(reply.headers.get('content-type'), 'application/octet-stream');
  assert.match(reply.headers.get('content-disposition'), /^attachment/);
  assert.equal(reply.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(
    [...files.keys()],
    [
      'orgs/org/projects/job/handoffs/main.html',
      'orgs/org/projects/job/handoffs/alt.html',
    ],
  );
});

test('a takeoff ID with spaces and slashes keeps its own document', async () => {
  const { call, put, list } = setup();
  await put('change order', true, 'CO 01/é');
  assert.equal((await list())[0].takeoffId, 'CO 01/é');
  const reply = await call(viewer, 'CO 01/é');
  assert.equal(await reply.text(), 'change order');
});

test('uploads at the same moment are charged for the document that stays', async () => {
  const gate = () => {
    let open;
    return { wait: new Promise((done) => (open = done)), open: () => open() };
  };
  // A first upload fails and cleans up while a second is still saving.
  const first = setup();
  const saving = gate();
  first.state.putting = (text) => {
    if (text === 'fails') throw new Error('R2 is not available');
    return saving.wait;
  };
  const slow = first.put('still saving');
  await assert.rejects(first.put('fails'), /not available/);
  saving.open();
  await slow;
  assert.equal(first.charged(), 12);

  // An upload reads its size, then a newer one replaces it and finishes.
  const second = setup();
  const counting = gate();
  const reached = gate();
  let held = false;
  second.state.counting = (file) => {
    if (held || file?.text !== 'older') return;
    held = true;
    reached.open();
    return counting.wait;
  };
  const older = second.put('older');
  await reached.wait;
  await second.put('the newer one');
  counting.open();
  await older;
  assert.equal(second.charged(), 13);
});

test('only an upload link can store one, for a takeoff that exists', async () => {
  const { files, state, put, charged } = setup();
  const refuse = (pattern, ...args) =>
    assert.rejects(put('text', ...args), pattern);
  await refuse(/upload link/, true, 'main', { ...upload, upload: false });
  await refuse(/read only/, true, 'main', { ...upload, role: 'viewer' });
  await refuse(/draft/, 'yes');
  await refuse(/Takeoff not found/, true, 'gone');
  await refuse(/spaces around/, true, 'main ');
  state.stopped = true;
  await refuse(/paused/);
  assert.equal(files.size, 0);
  assert.equal(charged(), 0);
});

test('a full organization or a failed save keeps the last document and its size', async () => {
  const { files, state, put, charged, count } = setup();
  const key = 'orgs/org/projects/job/handoffs/main.html';
  const outage = () => {
    throw new Error('R2 is not available');
  };
  state.putting = outage;
  await assert.rejects(put('x'.repeat(40)), /not available/);
  assert.equal(charged(), 0);
  state.putting = () => {};
  await put('x'.repeat(60));
  count();
  await assert.rejects(put('y'.repeat(41), true, 'alt'), /storage limit/);
  await assert.rejects(put('y'.repeat(101)), /storage limit/);
  state.putting = outage;
  await assert.rejects(put('y'.repeat(90)), /not available/);
  assert.equal(charged(), 60);
  assert.equal(files.get(key).text[0], 'x');
  state.putting = () => {};
  // Replacing needs only the difference.
  await put('y'.repeat(100));
  assert.equal(charged(), 100);
});
