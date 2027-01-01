import { Pilot, origin, uuid, edit, sheet, trace } from './pilot.mjs';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import assert from 'node:assert/strict';

const root = mkdtempSync(join(tmpdir(), 'bw-terminal-'));
const native = process.argv[2];
function run(args, input, fail = false, home = root, drop = false) {
  return new Promise((done, reject) => {
    const child = spawn(
      native ? resolve(native) : process.execPath,
      [
        ...(drop
          ? ['--import', './cloud/tests/drop-terminal-response.mjs']
          : []),
        ...(native ? [] : ['cloud/cli/bluewing-cloud.mjs']),
        ...args,
        ...(input ? ['--stdin'] : []),
      ],
      {
        env: {
          ...process.env,
          BLUEWING_CONNECTION: '',
          BLUEWING_CLOUD_HOME: home,
        },
        timeout: 30000,
        windowsHide: true,
      },
    );
    let out = '',
      err = '';
    child.on('error', reject);
    child.stdout.on('data', (v) => (out += v));
    child.stderr.on('data', (v) => (err += v));
    child.stdin.end(input ? JSON.stringify(input) : '');
    child.on('close', (code) => {
      try {
        if (/bw[mw]_[A-Za-z0-9_-]{43}/.test(out + err))
          throw new Error('Credential exposed in output');
        assert.equal(code, fail ? 1 : 0, args[0] + ' ' + err.slice(-300));
        done(JSON.parse(fail ? err.trim().split('\n').at(-1) : out));
      } catch (e) {
        reject(e);
      }
    });
  });
}
const qa = new Pilot();
await qa.login();
const credentials = [];
try {
  const { id: projectId } = await qa.create('Terminal ' + uuid().slice(0, 8));
  const base = '/api/projects/' + projectId;
  const source = uuid();
  await qa.upload(projectId, source);
  await qa.api(base + '/edit', 'POST', edit(0, sheet(source)));
  const start = async () => {
    const { invitation } = await qa.api(
      '/api/pairings',
      'POST',
      { projectId },
      201,
    );
    credentials.push(invitation);
    return invitation;
  };
  const connect = (id) => ['connect', origin + '/pair/' + id];
  const path = (id) => '/api/pairings/' + id;
  await run(
    ['connect', 'https://untrusted.invalid/pair/' + uuid()],
    null,
    true,
  );
  const viewer = new Pilot();
  const login = await qa.api(
    '/api/members',
    'POST',
    { name: 'Terminal viewer', role: 'viewer' },
    201,
  );
  const member = await viewer.login(login.key);
  try {
    const { invitation } = await viewer.api(
      '/api/pairings',
      'POST',
      { projectId },
      201,
    );
    const attempts = await Promise.allSettled([
      run(connect(invitation), null, false, join(root, 'a')),
      run(connect(invitation), null, false, join(root, 'b')),
    ]);
    const success = attempts.filter((r) => r.status === 'fulfilled');
    assert.equal(success.length, 1);
    const { code } = success[0].value;
    const viewerCli = (args, fail = false) =>
      run(
        args,
        undefined,
        fail,
        join(root, attempts[0] === success[0] ? 'a' : 'b'),
      );
    await qa.api(path(invitation), 'GET', undefined, 410);
    await qa.api(path(invitation), 'POST', { projectId, code }, 410);
    await viewer.api(
      path(invitation),
      'POST',
      { projectId, code, edit: true },
      403,
    );
    await viewer.api(path(invitation), 'POST', { projectId, code });
    assert.equal((await viewerCli(['status'])).access, 'read');
    const tools = await viewerCli(['tools']);
    assert(!tools.includes('work_start') && !tools.includes('wingman_send'));
    await viewerCli(['hello'], true);
    await viewerCli(['logout']);
  } finally {
    await qa.api('/api/members/' + member.id, 'DELETE');
  }
  const cancelled = await start();
  await run(connect(cancelled));
  await run(['logout']);
  await qa.api(path(cancelled), 'GET', undefined, 410);
  const expired = await run(connect(cancelled), null, true);
  assert.equal(expired.status, 410);
  assert.match(expired.error, /cancelled/);
  assert.deepEqual((await run(['connections'])).connections, []);
  const denied = await start();
  await run(connect(denied));
  await qa.api(path(denied), 'DELETE');
  await run(['status'], null, true);
  await run(['logout']);
  const id = await start();
  if (!native) await run(connect(id), null, true, root, true);
  const claim = await run(connect(id));
  assert.equal((await run(connect(id))).code, claim.code);
  await run(['status'], null, true);
  const used = await run(connect(id), null, true, join(root, 'other'));
  assert.equal(used.status, 409);
  assert.match(used.error, /Another terminal/);
  assert.deepEqual(
    (await run(['connections'], null, false, join(root, 'other'))).connections,
    [],
  );
  const pending = await qa.api(path(id));
  assert.equal(pending.code, claim.code);
  const approve = { projectId, code: claim.code };
  await qa.api(path(id), 'POST', { ...approve, code: 'wrong' }, 409);
  await qa.api(path(id), 'POST', approve);
  await qa.api(path(id), 'POST', approve, 410);
  assert.equal((await run(['status'])).access, 'propose');
  assert.equal((await run(['tools', 'wingman_read'])).name, 'wingman_read');
  const resumed = await run([...connect(id), '--wait']);
  assert.equal(resumed.approved, true);
  assert.equal(resumed.greeting, true);
  const hello = await run(['hello']);
  assert.equal(hello.result.id, 1);
  assert.equal((await run(['hello'])).result.id, hello.result.id);
  const image = await run(['call', 'sheet_render'], {
    regions: [{ sheetId: 'sheet', maxDimension: 384 }],
  });
  assert.equal(
    readFileSync(image.additional[0].image).subarray(1, 4).toString(),
    'PNG',
  );
  assert.deepEqual(await run(['wait', '--after', '0', '--seconds', '1']), {
    timeout: true,
    next: 1,
  });
  const connection = uuid();
  const issue = ['worker', '--worker-id', connection, '--connection', id];
  if (!native) await run(issue, null, true, root, true);
  assert.equal((await run(issue)).connection, connection);
  assert.equal((await run(issue)).connection, connection);
  assert.equal(
    (await run(['connections'])).connections.find(
      (c) => c.connection === connection,
    ).parent,
    id,
  );
  const worker = (...args) => [...args, '--connection', connection];
  const lead = (...args) => [...args, '--connection', id];
  const tools = await run(worker('tools'));
  assert(
    tools.includes('work_edit') &&
      !tools.includes('skill_edit') &&
      !tools.some((name) => name.startsWith('wingman_')),
  );
  await run(worker('call', 'wingman_read'), {}, true);
  await run(worker('call', 'wingman_send'), { text: 'Denied' }, true);
  await run(worker('worker'), null, true);
  const share = await run(
    worker('call', 'sheet_render'),
    { regions: [{ sheetId: 'sheet', maxDimension: 128 }], showInWingman: true },
    true,
  );
  assert.equal(share.detail.status, 403);
  await run(worker('call', 'project_read'), { projectId: uuid() }, true);
  const workerWait = run(worker('call', 'activity'), {
    after: 1,
    waitSeconds: 2,
  });
  const pendingWait = run(lead('wait', '--seconds', '10', '--after', '1'));
  await delay(700);
  await qa.api(base + '/messages', 'POST', {
    id: 2,
    operationId: uuid(),
    text: 'Test ¼″',
  });
  const news = await pendingWait;
  assert.equal((await workerWait).result.reason, 'timeout');
  assert.equal(news.messages[0].text, 'Test ¼″');
  assert.equal(news.next, 2);
  if (!native) {
    const slow = await run(
      lead('wait', '--after', '1', '--seconds', '1'),
      null,
      false,
      root,
      true,
    );
    assert.equal(slow.next, 2);
    assert.equal(slow.messages[0].sender, 'user');
  }
  await qa.api(base + '/messages', 'POST', {
    id: 3,
    operationId: uuid(),
    text: 'New question',
  });
  const status = await run(worker('call', 'activity'), { after: 1 });
  assert.equal(status.result.unreadUserMessage, 0);
  assert.equal(
    (await run(lead('call', 'activity'), { after: 1 })).result
      .unreadUserMessage,
    3,
  );
  const plan = await run(lead('call', 'work_start'), {
    agents: Array.from({ length: 12 }, (_, i) => ({
      scope: 'scope' + i,
      agent: 'worker' + i,
      sheetId: 'sheet',
      takeoffId: 'main',
    })),
  });
  const results = await Promise.all(
    plan.result.work.map(({ workId }, i) =>
      run(worker('call', 'work_edit'), {
        workId,
        expectedRevision: 0,
        commands: [trace('trace' + i, i + 1)],
      }),
    ),
  );
  assert.equal(new Set(results.map((r) => r.operationId)).size, 12);
  const live = await run(lead('call', 'project_read'));
  assert.equal(live.result.counts.geometries, 0);
  assert.equal(live.additional[0].wingman.latestUserMessageId, 3);
  await run(lead('call', 'wingman_read'), { after: 2 });
  const waiting = run(
    lead('wait', '--seconds', '7', '--after', '3'),
    null,
    true,
  );
  await delay(700);
  const childProfile = JSON.parse(
    readFileSync(join(root, connection + '.json'), 'utf8'),
  );
  const childStatus = async () =>
    (
      await fetch(origin + '/api/terminal/status', {
        headers: { authorization: 'Bearer ' + childProfile.token },
        redirect: 'error',
      })
    ).status;
  assert.equal(await childStatus(), 200);
  await run(lead('logout'));
  assert.equal(await childStatus(), 401);
  await qa.api(base + '/messages', 'POST', {
    id: 4,
    operationId: uuid(),
    text: 'Message after revocation',
  });
  const failure = await waiting;
  assert(!JSON.stringify(failure).includes('Message after revocation'));
  await run(worker('status'), null, true);
  await run(worker('tools'), null, true);
  assert(!(await qa.api('/api/account')).connections.some((c) => c.id === id));
  assert.deepEqual((await run(['connections'])).connections, []);
  await qa.api(base + '/chat-mode', 'POST', { chatOnly: true });
  const chatId = await start();
  const chat = await run(connect(chatId));
  await qa.api(path(chatId), 'POST', { projectId, code: chat.code });
  const paired = await run([...connect(chatId), '--wait', '--chat']);
  assert.equal(paired.greeting, false);
  assert.equal(
    (await run(['call', 'project_read'])).result.counts.geometries,
    0,
  );
  assert.equal(
    (await run(['listen', '--after', '4', '--seconds', '1'])).chatOnly,
    true,
  );
  await run(['logout']);
  await qa.api(base + '/chat-mode', 'POST', { chatOnly: false });
  const liveId = await start();
  const liveClaim = await run(connect(liveId));
  await qa.api(path(liveId), 'POST', {
    projectId,
    code: liveClaim.code,
    edit: true,
    allProjects: true,
  });
  const connected = await run(['status']);
  assert.equal(connected.access, 'edit');
  assert.equal(connected.allProjects, true);
  // One approval reaches a project that did not exist yet.
  const created = await run(['call', 'project_create'], {
    name: 'Next job ' + uuid(),
  });
  const next = created.result.projectId;
  assert.notEqual(next, projectId);
  const elsewhere = await run(['call', 'project_edit'], {
    projectId: next,
    takeoffId: 'main',
    expectedRevision: 0,
    commands: [{ name: 'project.rename', payload: { name: 'Second job' } }],
  });
  assert.equal(elsewhere.result.changed, true);
  assert.equal(
    (await qa.api('/api/projects/' + next)).snapshot.name,
    'Second job',
  );
  // Its workers edit any project, but only the lead adds projects or links.
  const { connection: helper } = await run(['worker', '--connection', liveId]);
  const listed = await run(['tools', '--connection', helper]);
  assert.ok(listed.includes('project_edit'));
  const skill = 'terminal-' + uuid().slice(0, 8);
  const written = await run(['call', 'skill_edit', '--connection', liveId], {
    name: skill,
    revision: 0,
    description: 'Terminal check',
    content: 'Use 5% waste.',
  });
  assert.equal(
    (await run(['call', 'skill_read', '--connection', helper], { name: skill }))
      .result.content,
    'Use 5% waste.',
  );
  await qa.api(
    `/api/skills/${skill}?revision=${written.result.revision}`,
    'DELETE',
  );
  for (const name of [
    'project_create',
    'plan_upload',
    'project_import',
    'skill_edit',
  ]) {
    assert.ok(!listed.includes(name));
    await run(['call', name, '--connection', helper], { name: 'Denied' }, true);
  }
  await run(['logout', '--connection', helper]);
  const write = await run(['call', 'project_edit'], {
    takeoffId: 'main',
    expectedRevision: 1,
    commands: [trace('live', 100)],
  });
  assert.ok(write.operationId);
  assert.equal(
    (await run(['call', 'project_read'])).result.counts.geometries,
    1,
  );
  const batch = await run(['call', 'work_start'], {
    agents: [
      {
        scope: 'live-submit',
        takeoffId: 'main',
        sheetId: 'sheet',
        agent: 'writer',
      },
      {
        scope: 'live-delete',
        takeoffId: 'main',
        sheetId: 'sheet',
        agent: 'live',
      },
    ],
  });
  assert.ok(
    (
      await run(['call', 'work_discard'], {
        workId: batch.result.work[1].workId,
      })
    ).operationId,
  );
  const workId = batch.result.work[0].workId;
  await run(['call', 'work_edit'], {
    workId,
    expectedRevision: 0,
    commands: [trace('merged', 120)],
  });
  await run(['call', 'work_submit'], {
    submissions: [{ workId, expectedRevision: 1 }],
  });
  assert.equal(
    (await run(['call', 'project_read'])).result.counts.geometries,
    2,
  );
  // Count the calls one wait makes while the project changes ten times, then
  // repeat behind a server from before messagesOnly.
  let older = false;
  const calls = [];
  const relay = createServer((request, response) => {
    void (async () => {
      const body = await text(request);
      const { name, arguments: args } = JSON.parse(body).params;
      calls.push(name);
      response.setHeader('content-type', 'application/json');
      if (older && 'messagesOnly' in args) {
        response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: 'Input validation error: Invalid arguments for tool activity: Unrecognized key: "messagesOnly"',
                },
              ],
            },
          }),
        );
        return;
      }
      const { authorization, accept } = request.headers;
      const reply = await fetch(origin + request.url, {
        method: 'POST',
        headers: {
          authorization,
          accept,
          'content-type': 'application/json',
          'mcp-protocol-version': request.headers['mcp-protocol-version'],
        },
        body,
      });
      response.setHeader('content-type', reply.headers.get('content-type'));
      response.end(await reply.text());
    })().catch(() => response.destroy());
  });
  await new Promise((ready) => relay.listen(0, '127.0.0.1', ready));
  try {
    const home = join(root, 'relay');
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(
      join(home, liveId + '.json'),
      JSON.stringify({
        ...JSON.parse(readFileSync(join(root, liveId + '.json'), 'utf8')),
        origin: 'http://127.0.0.1:' + String(relay.address().port),
      }),
      { mode: 0o600 },
    );
    let { revision } = await qa.api(base);
    for (const id of [5, 6]) {
      older = id === 6;
      calls.length = 0;
      const waiting = run(
        ['wait', '--seconds', '20', '--after', String(id - 1)],
        null,
        false,
        home,
      );
      while (!calls.includes('activity')) await delay(50);
      for (let i = 0; i < 10; i++) {
        await qa.api(
          base + '/edit',
          'POST',
          edit(revision++, trace('busy' + String(id) + String(i), 200 + i)),
        );
        await delay(250);
      }
      const held = calls.filter((name) => name === 'activity').length;
      if (older) assert(held > 2, 'An older server still wakes on edits');
      else assert.equal(held, 1);
      await qa.api(base + '/messages', 'POST', {
        id,
        operationId: uuid(),
        text: 'Question ' + String(id),
      });
      const answer = await waiting;
      assert.equal(answer.messages[0].text, 'Question ' + String(id));
      assert.equal(answer.next, id);
    }
  } finally {
    relay.close();
  }
  await run(['logout']);
  console.log(
    'Pairing, live edit, submit, discard, denial, access, replay, PNG, quiet wait, older server, worker isolation, 12 drafts and cascading revoke passed.',
  );
} finally {
  for (const key of credentials) await qa.revoke(key);
  await qa.signout();
  rmSync(root, { recursive: true, force: true });
}
