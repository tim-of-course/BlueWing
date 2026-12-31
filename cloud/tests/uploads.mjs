// The real CLI uploads drawings and starts projects without an open editor.
import { Pilot, origin, uuid } from './pilot.mjs';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import assert from 'node:assert/strict';

const home = mkdtempSync(join(tmpdir(), 'bw-upload-'));
const native = process.argv[2];
const run = (args, fail = false) =>
  new Promise((done, reject) => {
    execFile(
      native ? resolve(native) : process.execPath,
      [...(native ? [] : ['cloud/cli/bluewing-cloud.mjs']), ...args],
      {
        env: {
          ...process.env,
          BLUEWING_CONNECTION: '',
          BLUEWING_CLOUD_HOME: home,
        },
        timeout: 60000,
        windowsHide: true,
      },
      (error, out, err) => {
        try {
          assert.equal(!!error, fail, args[0] + ' ' + err.slice(-400));
          assert(!/bw[mw]_[A-Za-z0-9_-]{43}/.test(out + err));
          done(JSON.parse(fail ? err.trim().split('\n').at(-1) : out));
        } catch (e) {
          reject(e);
        }
      },
    );
  });
const raw = (connection, path, method, data) => {
  const { token } = JSON.parse(readFileSync(join(home, connection + '.json')));
  return fetch(origin + '/api/terminal/' + path, {
    method,
    headers: {
      authorization: 'Bearer ' + token,
      ...(data ? { 'content-type': 'application/json' } : {}),
    },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
};
const plan = join(home, 'Plan.pdf');
copyFileSync('tests/fixtures/sheet-name-plan.pdf', plan);
// More than one 8 MiB part. PDF readers allow data after the last marker.
const large = join(home, 'Large.pdf');
writeFileSync(
  large,
  Buffer.concat([
    Buffer.from('%PDF-1.7\n%' + 'x'.repeat(9 * 1024 * 1024) + '\n'),
    onePage(9 * 1024 * 1024 + 11),
  ]),
);
function onePage(offset) {
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 2592 1728]/Rotate 90>>',
  ];
  let text = '';
  const at = objects.map((body, i) => {
    const start = offset + text.length;
    text += `${i + 1} 0 obj${body}endobj\n`;
    return String(start).padStart(10, '0') + ' 00000 n \n';
  });
  const xref = offset + text.length;
  return Buffer.from(
    `${text}xref\n0 4\n0000000000 65535 f \n${at.join('')}trailer<</Size 4/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`,
  );
}

const qa = new Pilot();
await qa.login();
const credentials = [];
const created = [];
try {
  const { id: projectId } = await qa.create('Uploads ' + uuid().slice(0, 8));
  created.push(projectId);
  const pair = async (edit, from = projectId, allProjects = true) => {
    const { invitation } = await qa.api(
      '/api/pairings',
      'POST',
      { projectId: from },
      201,
    );
    credentials.push(invitation);
    const { code } = await run(['connect', origin + '/pair/' + invitation]);
    await qa.api('/api/pairings/' + invitation, 'POST', {
      projectId: from,
      code,
      edit,
      allProjects,
    });
    return invitation;
  };
  const lead = await pair(true);
  const on = (connection, ...args) => [...args, '--connection', connection];
  const sheets = async (project = projectId) =>
    Object.values(
      (await qa.api('/api/projects/' + project)).snapshot.sheets,
    ).sort((a, b) => a.order - b.order);

  const first = await run(on(lead, 'upload', plan, large));
  assert.deepEqual(
    first.uploaded.map((f) => [f.file, f.pages, f.revision]),
    [
      ['Plan.pdf', 2, 1],
      ['Large.pdf', 1, 2],
    ],
  );
  const pages = await sheets();
  assert.deepEqual(
    pages.map((s) => [s.order, s.pageIndex, s.width, s.height]),
    [
      [0, 0, 612, 396],
      [1, 1, 612, 396],
      [2, 0, 1728, 2592],
    ],
  );
  const saved = await qa.request(
    '/api/projects/' + projectId + '/assets/' + pages[2].assetId,
  );
  assert(Buffer.from(await saved.arrayBuffer()).equals(readFileSync(large)));
  // The server and the agent's own tools can read what it uploaded.
  const titles = join(home, 'text.json');
  writeFileSync(titles, JSON.stringify({ sheetId: pages[0].id }));
  const { result } = await run(
    on(lead, 'call', 'sheet_text', '--file', titles),
  );
  assert.match(JSON.stringify(result), /"text":"[^"]{5}/);
  const again = await run(on(lead, 'upload', plan));
  assert.deepEqual(
    [again.uploaded[0].alreadyInProject, again.uploaded[0].revision],
    [true, 2],
  );

  // Interrupted after the server reserved the file.
  const third = join(home, 'Third.pdf');
  copyFileSync(plan, third);
  const reserved = [];
  const { createServer } = await import('node:http');
  const relay = createServer((request, response) => {
    void (async () => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { host, connection, ...headers } = request.headers;
      (void host, connection);
      delete headers['transfer-encoding'];
      const reply = await fetch(origin + request.url, {
        method: request.method,
        headers,
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      });
      const body = Buffer.from(await reply.arrayBuffer());
      // Lose the first answer to every step once it has been carried out.
      const lost =
        request.url.startsWith('/api/terminal/') &&
        !reserved.includes(request.url) &&
        request.method !== 'GET';
      reserved.push(request.url);
      if (lost) return response.destroy();
      response.writeHead(reply.status, {
        'content-type': reply.headers.get('content-type'),
      });
      response.end(body);
    })().catch(() => response.destroy());
  });
  await new Promise((ready) => relay.listen(0, '127.0.0.1', ready));
  try {
    const flaky = uuid();
    writeFileSync(
      join(home, flaky + '.json'),
      JSON.stringify({
        ...JSON.parse(readFileSync(join(home, lead + '.json'))),
        origin: 'http://127.0.0.1:' + relay.address().port,
      }),
      { mode: 0o600 },
    );
    const recovered = await run(on(flaky, 'upload', third));
    assert.equal(recovered.uploaded[0].pages, 2);
    assert(reserved.filter((path) => path.endsWith('/complete')).length === 2);
    assert.equal((await sheets()).length, 5);
    const name = 'Retried ' + uuid().slice(0, 8);
    const retried = await run(on(flaky, 'create', name));
    created.push(retried.projectId);
    const { projects } = await qa.api('/api/account');
    assert.equal(projects.filter((p) => p.name === name).length, 1);
    rmSync(join(home, flaky + '.json'));
  } finally {
    relay.close();
  }

  const name = 'Started by an agent ' + uuid().slice(0, 8);
  const made = await run(on(lead, 'create', name));
  created.push(made.projectId);
  assert.equal(made.connection, undefined);
  assert.match(
    (await run(on(lead, 'create', name.toUpperCase()), true)).error,
    /already exists/,
  );
  // The same connection reaches the project it started.
  const sent = await run(on(lead, 'upload', plan, '--project', made.projectId));
  assert.equal(sent.projectId, made.projectId);
  assert.equal((await sheets(made.projectId)).length, 2);
  assert.equal((await sheets()).length, 5);
  await run(on(lead, 'upload', plan, '--project', uuid()), true);

  // A tab opened before this offered only its own project.
  const tab = await run(on(await pair(true, projectId, false), 'status'));
  assert.deepEqual([tab.projectId, tab.allProjects], [projectId, false]);

  // Trashing the project a terminal was set up in leaves it the others.
  const { id: gone } = await qa.create('Trashed ' + uuid().slice(0, 8));
  const stray = await pair(true, gone);
  await qa.api('/api/projects/' + gone + '/trash', 'POST');
  const adrift = await run(on(stray, 'status'));
  assert.deepEqual([adrift.projectId, adrift.allProjects], [null, true]);
  assert.match((await run(on(stray, 'upload', plan), true)).error, /is gone/);
  const elsewhere = on(stray, 'upload', plan, '--project', made.projectId);
  assert.equal((await run(elsewhere)).uploaded[0].alreadyInProject, true);
  const fresh = await run(on(stray, 'create', 'Fresh ' + uuid().slice(0, 8)));
  created.push(fresh.projectId);
  await run(on(stray, 'worker'));

  // A connection to one project, which older CLIs still request, stays on it
  // and gets a separate connection for each project it starts.
  const single = uuid();
  const singleName = 'One project ' + uuid().slice(0, 8);
  const only = {
    id: uuid(),
    name: singleName,
    connection: single,
    token: 'bwm_' + randomBytes(32).toString('base64url'),
  };
  assert.equal((await raw(lead, 'projects', 'POST', only)).status, 201);
  created.push(only.id);
  credentials.push(single);
  writeFileSync(
    join(home, single + '.json'),
    JSON.stringify({ origin, token: only.token, projectId: only.id }),
    { mode: 0o600 },
  );
  const status = await run(on(single, 'status'));
  const parent = await run(on(lead, 'status'));
  assert.deepEqual(
    [status.project, status.access, status.expires, status.allProjects],
    [singleName, 'edit', parent.expires, false],
  );
  assert.equal(parent.allProjects, true);
  await run(on(single, 'upload', plan));
  assert.equal((await sheets(only.id)).length, 2);
  await run(on(single, 'upload', plan, '--project', projectId), true);
  const other = join(home, 'other.json');
  writeFileSync(other, JSON.stringify({ projectId }));
  await run(on(single, 'call', 'project_read', '--file', other), true);
  const keyless = { id: uuid(), name: 'Keyless' };
  assert.equal((await raw(single, 'projects', 'POST', keyless)).status, 400);
  const next = await run(on(single, 'create', 'Next ' + uuid().slice(0, 8)));
  created.push(next.projectId);
  credentials.push(next.connection);
  assert.equal(
    (await run(on(next.connection, 'status'))).projectId,
    next.projectId,
  );
  const listed = (await qa.api('/api/account')).connections.map((c) => c.id);
  assert(listed.includes(next.connection));

  // Creating never opens a project that exists, or restores a revoked key.
  const reopen = (id, title) =>
    raw(lead, 'projects', 'POST', {
      id,
      name: title,
      connection: uuid(),
      token: 'bwm_' + 'b'.repeat(43),
    });
  const web = 'Private ' + uuid().slice(0, 8);
  const { id: webId } = await qa.create(web);
  created.push(webId);
  assert.equal((await reopen(webId, web)).status, 409);
  const brief = await run(
    on(single, 'create', 'Revoked ' + uuid().slice(0, 8)),
  );
  created.push(brief.projectId);
  await qa.revoke(brief.connection);
  assert.equal((await reopen(brief.projectId, brief.project)).status, 409);
  await run(on(brief.connection, 'status'), true);

  // Another editor can add a file that is already in the project.
  const editor = new Pilot();
  const { key } = await qa.api(
    '/api/members',
    'POST',
    { name: 'Second editor', role: 'editor' },
    201,
  );
  const member = await editor.login(key);
  try {
    const { invitation } = await editor.api(
      '/api/pairings',
      'POST',
      { projectId },
      201,
    );
    const { code } = await run(['connect', origin + '/pair/' + invitation]);
    await editor.api('/api/pairings/' + invitation, 'POST', {
      projectId,
      code,
      edit: true,
    });
    const repeat = await run(on(invitation, 'upload', plan));
    assert.equal(repeat.uploaded[0].alreadyInProject, true);
  } finally {
    await qa.api('/api/members/' + member.id, 'DELETE');
  }
  assert.match(
    (await run(on(lead, 'upload', home), true)).error,
    /Cannot read this file/,
  );

  const { connection: worker } = await run(on(lead, 'worker'));
  await run(on(worker, 'create', 'Denied'), true);
  const workerCreate = {
    id: uuid(),
    connection: uuid(),
    name: 'Denied',
    token: 'bwm_' + 'a'.repeat(43),
  };
  assert.equal(
    (await raw(worker, 'projects', 'POST', workerCreate)).status,
    403,
  );

  const broken = join(home, 'Broken.pdf');
  writeFileSync(broken, 'not a pdf');
  assert.match(
    (await run(on(lead, 'upload', broken), true)).error,
    /Could not read this PDF/,
  );

  await qa.api('/api/projects/' + projectId + '/pause', 'POST', {
    paused: true,
  });
  const fourth = join(home, 'Fourth.pdf');
  copyFileSync(plan, fourth);
  assert.match((await run(on(lead, 'upload', fourth), true)).error, /paused/);
  await qa.api('/api/projects/' + projectId + '/pause', 'POST', {
    paused: false,
  });

  const proposer = await pair(false);
  assert.match(
    (await run(on(proposer, 'upload', plan), true)).error,
    /live edit access/,
  );
  const start = { name: 'x.pdf', bytes: 100 };
  const denied = await Promise.all([
    raw(proposer, 'assets/' + uuid() + '/start', 'POST', start),
    raw(proposer, 'sheets', 'POST', {
      operationId: uuid(),
      sheets: [pages[0]],
    }),
    raw(proposer, 'projects', 'POST', workerCreate),
  ]);
  assert.deepEqual(
    denied.map((r) => r.status),
    [403, 403, 403],
  );
  // A file digest must not let an agent link another project's PDF.
  const probe = await raw(lead, 'assets/' + uuid() + '/start', 'POST', {
    ...start,
    partHashes: '0'.repeat(64),
  });
  assert.equal(probe.status, 403);
  const missing = await raw(lead, 'sheets', 'POST', {
    operationId: uuid(),
    sheets: [{ ...pages[0], id: uuid(), assetId: uuid() }],
  });
  assert.equal(missing.status, 409);
  await run(on(lead, 'logout'));
  assert.equal((await run(on(single, 'status'))).project, singleName);
  console.log(
    'Uploads, multipart bytes, sheet order, repeats, lost replies, new projects, isolation, pause and denied access passed.',
  );
} finally {
  for (const key of credentials) await qa.revoke(key);
  for (const id of created)
    await qa.api('/api/projects/' + id + '/trash', 'POST');
  await qa.signout();
  rmSync(home, { recursive: true, force: true });
}
