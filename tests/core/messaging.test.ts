import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  Messaging,
  type Message,
  type MessagingStorage,
} from '../../src/app/messaging';
import type { WingmanActivity } from '../../src/app/wingman-types';
import {
  boundActivity,
  groupActivity,
  workDuration,
} from '../../src/app/wingman-activity';
import { dispatchCli, parseCli } from '../../src/app/cli';
import { Application } from '../../src/app/application';
import { createProject } from '../../src/core/geometry';
import { ProjectSession } from '../../src/core/session';

function fixture() {
  const saved = new Map<string, Message[]>();
  const storage: MessagingStorage = {
    read: (id) => Promise.resolve(structuredClone(saved.get(id) ?? [])),
    write: (id, messages) => {
      saved.set(id, structuredClone(messages));
      return Promise.resolve();
    },
    readActivity: () => Promise.resolve([]),
    writeActivity: () => Promise.resolve(),
    exportAttachment: (attachment) =>
      Promise.resolve({ ...attachment, path: `/local/${attachment.id}.png` }),
  };
  return { messaging: new Messaging(storage), storage };
}
void test('project open tolerates missing images and protects unreadable transcripts', async () => {
  const project = createProject('Clinic');
  const image = {
    id: 'a',
    name: 'detail.png',
    path: 'missing.png',
    width: 2,
    height: 3,
    dataUrl: 'data:image/png;base64,',
  };
  const history = JSON.stringify([
    {
      id: 1,
      text: 'See detail',
      sender: 'user',
      createdAt: '2026-11-17',
      attachments: [image, { ...image, path: 'readable.png' }],
      views: [{ image }],
    },
  ]);
  let reads = 0;
  let source = history;
  const writes: string[] = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      __TAURI_INTERNALS__: {
        invoke(
          command: string,
          args: { path?: string; key?: string; data?: string },
        ) {
          if (command === 'app_data_read')
            return Promise.resolve(
              args.key?.startsWith('wingman-activity-') ? null : source,
            );
          if (command === 'unreadable_paths')
            return Promise.resolve(['missing.png']);
          if (command === 'read_file') reads++;
          if (command === 'read_file' && args.path === 'readable.png')
            return Promise.resolve({ data: 'eA==' });
          if (command === 'app_data_write') {
            if (args.key?.startsWith('wingman-messages-'))
              writes.push(args.data ?? '');
            return Promise.resolve();
          }
          return Promise.reject(new Error('Unreadable file'));
        },
      },
    },
  });
  try {
    for (source of [history, '', '{}', '[{"id":1}]']) {
      const app = new Application(true);
      Object.assign(app.storage, {
        open: () => Promise.resolve(),
        load: () => Promise.resolve(project),
        loadBranches: () => Promise.resolve([]),
      });
      await app.dispatch({ name: 'project.open', payload: { path: 'clinic' } });
      assert.equal(app.project?.id, project.id);
      if (source === history) {
        const row = (await app.messaging.read())[0];
        assert.equal(app.messaging.status().loadError, null);
        assert.equal(reads, 0);
        assert.deepEqual(row?.attachments[0], image);
        const reply = await dispatchCli(app, ['messages.read']);
        assert.deepEqual(reply.response.messages?.[0]?.attachments, [
          {
            id: 'a',
            name: image.name,
            width: 2,
            height: 3,
            path: image.path,
            unavailable: true,
          },
          {
            id: 'a',
            name: image.name,
            width: 2,
            height: 3,
            path: 'readable.png',
          },
        ]);
        assert.equal(reads, 0);
        const readable = row.attachments[1];
        assert.ok(readable);
        assert.deepEqual(
          await Promise.all([
            app.messaging.loadImage(readable),
            app.messaging.loadImage(readable),
          ]),
          [image.dataUrl + 'eA==', image.dataUrl + 'eA=='],
        );
        assert.equal(reads, 1);
        await assert.rejects(app.messaging.loadImage(image), /Unreadable/);
        assert.equal(readable.dataUrl, image.dataUrl);
        assert.equal(
          reply.response.messages[0].views?.[0]?.image?.unavailable,
          true,
        );
        await app.messaging.send('Reply', [], 'agent');
        const saved = JSON.parse(writes[0] ?? '[]') as Message[];
        assert.deepEqual(saved[0], row);
        assert.equal(reads, 2);
      } else {
        assert.match(app.messaging.status().loadError ?? '', /load Wingman/);
        await assert.rejects(app.messaging.read(), /load Wingman/);
        await assert.rejects(app.messaging.wait(0, 0), /load Wingman/);
        await assert.rejects(
          app.messaging.send('hi', [], 'agent'),
          /load Wingman/,
        );
      }
    }
    assert.equal(writes.length, 1);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
void test('message results and CLI metadata cannot mutate the accepted conversation', async () => {
  const { messaging } = fixture();
  await messaging.bind('one');
  const attachment = {
    id: 'isolated',
    name: 'detail.png',
    dataUrl: 'data:image/png;base64,eA==',
    width: 10,
    height: 20,
  };
  const sending = messaging.send('original', [attachment], 'user');
  attachment.name = 'changed input';
  const sent = await sending;
  const expected = structuredClone(sent);
  assert.equal(expected.attachments[0]?.name, 'detail.png');
  sent.text = 'changed return';
  assert.ok(sent.attachments[0]);
  sent.attachments[0].dataUrl = 'changed return';
  const snapshot = messaging.snapshot();
  assert.ok(snapshot.messages[0]?.attachments[0]);
  snapshot.messages[0].attachments[0].name = 'changed snapshot';
  const read = await messaging.read();
  assert.ok(read[0]);
  read[0].attachments.length = 0;
  const wait = await messaging.wait(0, 0);
  assert.ok(wait.messages[0]);
  wait.messages[0].text = 'changed wait';
  const delivery = messaging.delivery();
  assert.ok(delivery.messages[0]?.attachments[0]);
  delivery.messages[0].attachments[0].name = 'changed metadata';
  delivery.messages.length = 0;
  assert.deepEqual(await messaging.read(), [expected]);
});
void test('reply views keep their own positions after reopening, and user views export a PNG with the normalized marks', async () => {
  const { messaging } = fixture();
  await messaging.bind('one');
  const visual = {
    projectId: 'one',
    takeoffId: 'main',
    revision: 7,
    frame: { width: 800, height: 600 },
    view: {
      kind: 'plan' as const,
      sheetId: 'sheet',
      bounds: { x: 12, y: 10, width: 80, height: 60 },
    },
  };
  const finish = messaging.startActivity({
    id: 'v',
    startedAt: 1,
    afterMessageId: 0,
    command: 'sheet.render',
    category: 'Rendered',
    outcome: 'working',
    description: 'Detail',
  });
  await finish?.({ visual, outcome: 'succeeded' });
  const marks = [
    { kind: 'text' as const, points: [{ x: 0, y: 1 }], text: 'Corner' },
  ];
  const [view] = messaging.resolveViews([
    { viewId: 'v', caption: 'Detail', annotations: marks },
  ]);
  assert.ok(view);
  await messaging.send('', [], 'agent', [view]);
  for (const annotations of [
    [
      {
        kind: 'freehand' as const,
        points: [
          { x: 0, y: 0 },
          { x: 1, y: 1 },
        ],
      },
    ],
    [
      {
        kind: 'text' as const,
        points: [{ x: 1.1, y: 0.9 }],
        text: 'Beyond edge',
      },
    ],
    [{ kind: 'arrow' as const, points: [{ x: 0, y: 0 }] }],
  ])
    assert.throws(() => messaging.resolveViews([{ viewId: 'v', annotations }]));
  const image = {
    id: 'view-image',
    width: 800,
    height: 600,
    name: 'Annotated view',
    dataUrl: 'data:image/png;base64,eA==',
  };
  await messaging.send('', [], 'user', [{ ...view, image }]);
  await messaging.bind('one');
  assert.throws(
    () => messaging.resolveViews([{ viewId: 'v' }]),
    /Unknown rendered view/,
  );
  const [reply, user] = messaging.delivery().messages;
  assert.deepEqual(reply?.views?.[0], view);
  assert.equal(user?.views?.[0]?.image?.path, '/local/view-image.png');
  assert.deepEqual(user.views[0].annotations, marks);
  assert.ok(!JSON.stringify(user).includes('dataUrl'));
});
void test('reads clone once and status notifications do not clone pending results', async () => {
  const { messaging } = fixture();
  await messaging.bind('one');
  await messaging.send(
    'old screenshot',
    [
      {
        id: 'large',
        name: 'large.png',
        dataUrl: 'x'.repeat(1024 * 1024),
        width: 100,
        height: 100,
      },
    ],
    'user',
  );
  const clone = globalThis.structuredClone;
  let calls = 0;
  globalThis.structuredClone = ((
    ...args: Parameters<typeof structuredClone>
  ) => {
    calls++;
    return clone(...args);
  }) as typeof structuredClone;
  try {
    assert.equal((await messaging.read()).length, 1);
    assert.equal(calls, 1);
    calls = 0;
    const pending = messaging.read(1, 5);
    messaging.setPaused(true);
    messaging.setPaused(false);
    assert.equal(messaging.status().paused, false);
    assert.equal(calls, 0);
    assert.deepEqual(await pending, []);
    assert.equal(calls, 1);
  } finally {
    globalThis.structuredClone = clone;
  }
});
void test('CLI envelopes project-scope and filter messages without transcript clones', async () => {
  const { messaging } = fixture();
  await messaging.bind('one');
  await messaging.send(
    'old screenshot',
    [
      {
        id: 'large',
        name: 'large.png',
        dataUrl: 'x'.repeat(1024 * 1024),
        width: 100,
        height: 100,
      },
    ],
    'user',
  );
  await messaging.send('latest', [], 'agent');
  const application = {
    messaging,
    project: null,
    dispatch: () =>
      Promise.resolve({ data: {}, projectId: 'one', revision: 0 }),
  };
  const clone = globalThis.structuredClone;
  let calls = 0;
  globalThis.structuredClone = ((
    ...args: Parameters<typeof structuredClone>
  ) => {
    calls++;
    return clone(...args);
  }) as typeof structuredClone;
  try {
    const empty = await dispatchCli(application, [
      'project.inspect',
      '{"messagesAfter":2}',
    ]);
    assert.deepEqual(empty.response.messages, []);
    const latest = await dispatchCli(application, [
      'project.inspect',
      '{"messagesAfter":1}',
    ]);
    assert.deepEqual(
      latest.response.messages?.map((message) => message.text),
      ['latest'],
    );
    const changed = await dispatchCli(application, [
      'project.inspect',
      '{"projectId":"other","messagesAfter":900}',
    ]);
    assert.equal(changed.response.messagesProjectId, 'other');
    assert.deepEqual(changed.response.messages, []);
    assert.ok(!JSON.stringify(changed).includes('/local/large.png'));
    assert.equal(calls, 0);
  } finally {
    globalThis.structuredClone = clone;
  }
});
void test('message and status publications let presentation retain unchanged rows', async () => {
  const { messaging, storage } = fixture();
  const changes: string[] = [];
  messaging.subscribe((change) => changes.push(change));
  await messaging.bind('one');
  await messaging.send('first', [], 'user');
  messaging.setPaused(true);
  const waiting = messaging.wait(1, 1000);
  messaging.stopWaiting();
  await waiting;
  assert.deepEqual(changes, [
    'bind',
    'message',
    'status',
    'status',
    'status',
    'status',
  ]);
  const before = changes.length;
  storage.write = () => Promise.reject(new Error('Disk full'));
  await assert.rejects(messaging.send('lost', [], 'user'), /Disk full/);
  assert.equal(changes.length, before);
  assert.deepEqual(messaging.snapshot(1).messages, []);
});
void test('reconnect preserves IDs, full attachments and nondestructive cursors', async () => {
  const { messaging, storage } = fixture();
  await messaging.bind('one');
  await messaging.send(
    'Review this',
    [
      {
        id: 'image',
        name: 'detail.png',
        dataUrl: 'data:image/png;base64,eA==',
        width: 10,
        height: 20,
      },
    ],
    'user',
  );
  const connected = new Messaging(storage);
  await connected.bind('one');
  const messages = await connected.read();
  assert.equal(messages[0]?.attachments[0]?.path, '/local/image.png');
  assert.deepEqual(await connected.read(), messages);
  assert.deepEqual(await connected.read(1), []);
  assert.equal((await connected.send('Received', [], 'agent')).id, 2);
  await connected.bind('two');
  assert.deepEqual(await connected.read(), []);
  await connected.bind('one');
  assert.equal((await connected.read()).length, 2);
});
void test('multiple waiters receive the same reply and do not block sends', async () => {
  const { messaging } = fixture();
  await messaging.bind('one');
  const a = messaging.read(0, 1000);
  const b = messaging.read(0, 1000);
  const message = await messaging.send('reply', [], 'user');
  assert.deepEqual(await a, [message]);
  assert.deepEqual(await b, [message]);
  assert.deepEqual(await messaging.read(message.id, 5), []);
  const waiting = messaging.read(message.id, 1000);
  await messaging.bind(null);
  assert.deepEqual(await waiting, []);
});
void test('failed persistence does not publish a message or consume an ID', async () => {
  const { messaging, storage } = fixture();
  await messaging.bind('one');
  const write = storage.write.bind(storage);
  storage.write = () => Promise.reject(new Error('Disk full'));
  await assert.rejects(messaging.send('lost', [], 'agent'), /Disk full/);
  assert.deepEqual(messaging.snapshot().messages, []);
  storage.write = write;
  assert.equal((await messaging.send('saved', [], 'agent')).id, 1);
});
void test('pause invalidates queued actions across immediate resume, while chat continues', async () => {
  const { messaging } = fixture();
  await messaging.bind('one');
  const beforePause = messaging.cliTicket();
  messaging.setPaused(true);
  const duringPause = messaging.cliTicket();
  await messaging.send('Please wait', [], 'user');
  messaging.setPaused(false);
  assert.throws(beforePause, /Wingman is paused/);
  assert.throws(duringPause, /Wingman is paused/);
  assert.doesNotThrow(messaging.cliTicket());
  assert.equal(messaging.snapshot().messages.length, 1);
});
void test('CLI parsing owns origin and validates the envelope cursor', () => {
  assert.equal(parseCli(['help']).origin, 'cli');
  assert.equal(
    parseCli(['project.inspect', '{"messagesAfter":3}']).messagesAfter,
    3,
  );
  assert.throws(
    () => parseCli(['project.inspect', '{"origin":"ui"}']),
    /Unknown request field/,
  );
  assert.throws(
    () => parseCli(['project.inspect', '{"messagesAfter":-1}']),
    /nonnegative integer/,
  );
  // Windows PowerShell 5.1 passes '{"payload":{}}' as {payload:{}}.
  assert.throws(
    () => parseCli(['project.inspect', '{payload:{}}']),
    /PowerShell 5\.1.*bluewing project\.inspect --stdin/,
  );
  assert.throws(
    () => parseCli(['project.inspect'], '{payload:{}}'),
    SyntaxError,
  );
});
void test('CLI parses one leading UTF-8 BOM from stdin or argument JSON', () => {
  const source = '\uFEFF{"payload":{"text":"I’m measuring 8′"}}';
  assert.deepEqual(parseCli(['messages.send'], source).payload, {
    text: 'I’m measuring 8′',
  });
  assert.deepEqual(parseCli(['messages.send', source]).payload, {
    text: 'I’m measuring 8′',
  });
  assert.deepEqual(
    parseCli(['help', '\uFEFF{"payload":{"command":"messages.read"}}']).payload,
    { command: 'messages.read' },
  );
  assert.throws(
    () => parseCli(['messages.send'], '\uFEFF' + source),
    SyntaxError,
  );
});
void test('short help and command help parse without requesting the full registry', () => {
  assert.equal(parseCli([]).name, 'help');
  assert.equal(parseCli(['--help']).name, 'help');
  assert.deepEqual(parseCli(['help', 'messages.wait']).payload, {
    command: 'messages.wait',
  });
  assert.equal(parseCli(['commands.list']).name, 'commands.list');
  assert.deepEqual(
    parseCli(['help'], '{"payload":{"command":"sheet.render"}}').payload,
    {
      command: 'sheet.render',
    },
  );
});
void test('Wingman wait wakes for user input, permits agent sends, and shows only active waiters', async () => {
  const { messaging } = fixture();
  await messaging.bind('one');
  const pending = messaging.wait(0, 1000);
  assert.equal(messaging.snapshot().waiting, true);
  await messaging.send('Still checking', [], 'agent');
  assert.equal(messaging.snapshot().waiting, true);
  const user = await messaging.send('Use 12 feet', [], 'user');
  const reply = await pending;
  assert.equal(reply.status, 'messages');
  assert.equal(reply.messages.at(-1)?.id, user.id);
  assert.equal(reply.messages.length, 2);
  assert.equal(reply.projectId, 'one');
  assert.equal(messaging.snapshot().waiting, false);
  assert.deepEqual((await messaging.wait(0, 0)).messages, reply.messages);
});
void test('Resume CLI wakes pending waits and renewals between native exchanges', async () => {
  const { messaging } = fixture();
  await messaging.bind('one');
  messaging.setPaused(true);
  const poll = await messaging.wait(0, 0);
  const pending = messaging.wait(0, 1000);
  messaging.setPaused(false);
  const resumed = await pending;
  assert.equal(resumed.status, 'resumed');
  assert.deepEqual(resumed.messages, []);
  assert.equal((await messaging.wait(0, 0, poll.waitToken)).status, 'resumed');
  assert.equal(
    (await messaging.wait(0, 0, resumed.waitToken)).status,
    'timeout',
  );
});
void test('ending a conversation wakes all waits, prevents renewal, and permits a new conversation', async () => {
  const { messaging } = fixture();
  await messaging.bind('one');
  const a = messaging.wait(0, 1000);
  const b = messaging.wait(0, 1000);
  messaging.setPaused(true);
  assert.equal(messaging.snapshot().waiting, true);
  messaging.stopWaiting();
  const ended = await a;
  assert.equal(ended.status, 'ended');
  assert.equal((await b).status, 'ended');
  assert.equal(messaging.snapshot().waiting, false);
  assert.equal(
    (await messaging.wait(0, 1000, ended.waitToken)).status,
    'ended',
  );
  const next = messaging.wait(0, 1000);
  await messaging.send('Start again', [], 'user');
  assert.equal((await next).status, 'messages');
});
void test('project switching and reopening stop waits without borrowing another conversation', async () => {
  const { messaging } = fixture();
  await messaging.bind('two');
  await messaging.send('Other project', [], 'user');
  await messaging.bind('one');
  const first = messaging.wait(0, 1000);
  await messaging.bind('two');
  const changed = await first;
  assert.equal(changed.status, 'project_changed');
  assert.equal(changed.projectId, 'one');
  assert.deepEqual(changed.messages, []);
  assert.equal(messaging.snapshot().waiting, false);
  const oldToken = (await messaging.wait(1, 0)).waitToken;
  await messaging.bind('two');
  assert.equal((await messaging.wait(1, 0, oldToken)).status, 'ended');
  await messaging.bind(null);
  await assert.rejects(messaging.wait(), /Open a project/);
});
void test('timeouts return received agent messages and release only their own waiting indicator', async () => {
  const { messaging } = fixture();
  await messaging.bind('one');
  await messaging.send('Agent message', [], 'agent');
  const long = messaging.wait(0, 1000);
  const timed = await messaging.wait(0, 1);
  assert.equal(timed.status, 'timeout');
  assert.equal(timed.messages.at(-1)?.id, 1);
  assert.equal(messaging.snapshot().waiting, true);
  messaging.stopWaiting();
  await long;
  assert.equal(messaging.snapshot().waiting, false);
});
void test('queued CLI cancellation returns before a running action ends and never replays', async () => {
  const { messaging } = fixture();
  let release!: () => void;
  const busy = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const queued = messaging.scheduleCli(
    (operation) => busy.then(operation),
    () => {
      calls++;
      return Promise.resolve('ran');
    },
  );
  const rejected = assert.rejects(queued, { code: 'WINGMAN_PAUSED' });
  messaging.setPaused(true);
  messaging.setPaused(false);
  await rejected;
  assert.equal(calls, 0);
  release();
  await busy;
  await Promise.resolve();
  assert.equal(calls, 0);
  assert.equal(
    await messaging.scheduleCli(
      (operation) => Promise.resolve().then(operation),
      () => Promise.resolve('fresh'),
    ),
    'fresh',
  );
});
void test('an executing CLI operation may finish after pause', async () => {
  const { messaging } = fixture();
  let release!: () => void;
  const operation = new Promise<string>((resolve) => {
    release = () => {
      resolve('finished');
    };
  });
  const running = messaging.scheduleCli(
    (fn) => Promise.resolve().then(fn),
    () => operation,
  );
  await Promise.resolve();
  messaging.setPaused(true);
  release();
  assert.equal(await running, 'finished');
});
void test('success and failure envelopes carry full unconsumed messages', async () => {
  const { messaging } = fixture();
  await messaging.bind('one');
  await messaging.send('first', [], 'user');
  const message = await messaging.send('second', [], 'user');
  const application = {
    messaging,
    project: null,
    dispatch: () =>
      Promise.resolve({ data: {}, projectId: 'one', revision: 0 }),
  };
  const args = ['project.inspect', '{"messagesAfter":1}'];
  assert.deepEqual((await dispatchCli(application, args)).response.messages, [
    message,
  ]);
  assert.match(
    (await dispatchCli(application, args)).response.messageGuidance ?? '',
    /messages.send/,
  );
  assert.equal(
    (await dispatchCli(application, ['project.inspect', '{"messagesAfter":2}']))
      .response.messageGuidance,
    undefined,
  );
  application.dispatch = () =>
    Promise.reject(
      Object.assign(new Error('Paused'), { code: 'WINGMAN_PAUSED' }),
    );
  const failed = await dispatchCli(application, args);
  assert.equal(failed.exitCode, 1);
  assert.deepEqual(failed.response.messages, [message]);
  assert.deepEqual((await dispatchCli(application, args)).response.messages, [
    message,
  ]);
});
void test('CLI strips image data from message results and identifies the cursor project', async () => {
  const { messaging } = fixture();
  await messaging.bind('one');
  const message = await messaging.send(
    'image',
    [
      {
        id: 'a',
        name: 'a.png',
        dataUrl: 'data:image/png;base64,eA==',
        width: 1,
        height: 1,
      },
    ],
    'user',
  );
  const application = {
    messaging,
    project: null,
    dispatch: (): Promise<{
      data: unknown;
      projectId: string;
      revision: number;
    }> =>
      Promise.resolve({
        data: message,
        projectId: 'one',
        revision: 0,
      }),
  };
  const sent = await dispatchCli(application, ['messages.send']);
  assert.equal(sent.response.messagesProjectId, 'one');
  assert.ok(!JSON.stringify(sent).includes('dataUrl'));
  assert.ok(JSON.stringify(sent).includes('/local/a.png'));
  application.dispatch = () =>
    Promise.resolve({ data: [message], projectId: 'one', revision: 0 });
  const read = await dispatchCli(application, ['messages.read']);
  assert.ok(!JSON.stringify(read).includes('dataUrl'));
  const changed = await dispatchCli(application, [
    'messages.read',
    '{"projectId":"old","messagesAfter":900}',
  ]);
  assert.deepEqual(changed.response.messages, []);
  assert.equal(changed.response.messagesProjectId, 'old');
  application.dispatch = async () => ({
    data: await messaging.wait(0, 0),
    projectId: 'one',
    revision: 0,
  });
  const waiting = await dispatchCli(application, ['messages.wait']);
  assert.ok(!JSON.stringify(waiting).includes('dataUrl'));
  assert.ok(JSON.stringify(waiting).includes('/local/a.png'));
  assert.equal(waiting.response.messagesProjectId, 'one');
});
void test('stale Wingman requests cannot touch the open presentation or receive its chat', async () => {
  const app = new Application(false);
  const project = createProject('Other job');
  app.session = new ProjectSession(project, { save: () => Promise.resolve() });
  const { messaging } = fixture();
  Object.assign(app, { messaging });
  await messaging.bind(project.id);
  await messaging.send('Private job detail', [], 'user');
  const unexpected = () => assert.fail('Touched the other job presentation');
  app.presentation = {
    inspect: unexpected,
    flash: unexpected,
    publish: unexpected,
    hasMessageDraft: () => false,
  };
  for (const name of [
    'messages.send',
    'messages.read',
    'messages.wait',
    'wingman.inspect',
    'wingman.flash',
  ]) {
    const result = await dispatchCli(app, [name], '{"projectId":"previous"}');
    assert.equal(result.exitCode, 1);
    assert.ok('error' in result.response);
    assert.match(result.response.error.message, /Project changed/);
    assert.deepEqual(result.response.messages, []);
    assert.equal(result.response.messagesProjectId, 'previous');
    assert.equal(result.response.messageGuidance, undefined);
  }
  assert.equal((await messaging.read()).length, 1);
});
void test('one project cursor selects rows once and rejects replay overrides and future IDs', async () => {
  const app = new Application(false);
  const project = createProject('Clinic');
  app.session = new ProjectSession(project, { save: () => Promise.resolve() });
  const { messaging } = fixture();
  Object.assign(app, { messaging });
  await messaging.bind(project.id);
  await messaging.send('Earlier', [], 'agent');
  const user = await messaging.send('Change the height', [], 'user');
  const call = (name: string, messagesAfter: number, payload = {}) =>
    dispatchCli(
      app,
      [name],
      JSON.stringify({ projectId: project.id, messagesAfter, payload }),
    );
  for (const name of ['messages.read', 'messages.wait']) {
    const payload = name === 'messages.wait' ? { timeoutMs: 0 } : {};
    const reply = (await call(name, 1, payload)).response;
    assert.ok('data' in reply);
    assert.deepEqual(reply.messages, [user]);
    if (name === 'messages.read') assert.equal(reply.data, null);
    else
      assert.deepEqual(Object.keys(reply.data as object).sort(), [
        'projectId',
        'status',
        'waitToken',
      ]);
    assert.equal((await call(name, 2, { ...payload, after: 0 })).exitCode, 1);
  }
  for (const name of [
    'messages.read',
    'messages.wait',
    'messages.send',
    'project.inspect',
  ]) {
    const rejected = (await call(name, 3, { text: 'Premature' })).response;
    assert.ok('error' in rejected);
    assert.match(rejected.error.message, /ahead.*last message ID \(2\)/);
    assert.deepEqual(rejected.messages, []);
  }
  const sent = (await call('messages.send', 1, { text: 'Acknowledged' }))
    .response;
  assert.ok('data' in sent);
  assert.deepEqual(sent.data, { id: 3 });
  assert.deepEqual(
    sent.messages.map((m) => m.id),
    [2, 3],
  );
});
void test('connect separates prior requests and answers from live Wingman input', async () => {
  const { messaging } = fixture();
  await messaging.bind('one');
  const first = await messaging.send('Check the wall', [], 'user');
  const done = await messaging.send('Checked', [], 'agent');
  const open = await messaging.send('Check the opening too', [], 'user');
  const application = {
    messaging,
    project: null,
    dispatch: () =>
      Promise.resolve({ projectId: 'one', revision: 0, data: null }),
  };
  const connect = () =>
    dispatchCli(application, ['connect', '{"projectId":"one"}']);
  const initial = (await connect()).response;
  assert.deepEqual(initial.messageHistory, [first, done, open]);
  assert.deepEqual(initial.messages, []);
  assert.equal(initial.messageGuidance, undefined);
  application.dispatch = async () => {
    await messaging.send('New while connecting', [], 'user');
    return { projectId: 'one', revision: 0, data: null };
  };
  const later = (
    await dispatchCli(application, [
      'connect',
      '{"projectId":"one","messagesAfter":2}',
    ])
  ).response;
  assert.deepEqual(later.messageHistory, [open]);
  assert.deepEqual(
    later.messages?.map((row) => row.id),
    [4],
  );
  assert.match(later.messageGuidance ?? '', /messages.send/);
});

void test('concurrent activity belongs to its starting turn, only saved replies close work', async () => {
  const { messaging, storage } = fixture();
  const app = new Application(false);
  Object.assign(app, { messaging });
  const project = createProject('Estimator');
  app.session = new ProjectSession(project, { save: () => Promise.resolve() });
  await messaging.bind(project.id);
  const saved = new Map<string, WingmanActivity[]>();
  storage.writeActivity = (id, entries) => {
    saved.set(id, structuredClone(entries));
    return Promise.resolve();
  };
  storage.readActivity = (id) => Promise.resolve(saved.get(id) ?? []);
  const cli = (name: string, payload = {}) =>
    app.dispatch({ name, payload, origin: 'cli' });
  await cli('messages.wait', { timeoutMs: 0 });
  await cli('messages.wait', { timeoutMs: 0 });
  assert.equal(messaging.activity.length, 0);
  const pending = cli('messages.read', { waitMs: 2000 });
  await cli('performance.status');
  const initial = messaging.activity[0];
  assert.equal(initial?.outcome, 'working');
  await assert.rejects(cli('missing.command'), /Unknown command/);
  const writeMessages = storage.write.bind(storage);
  storage.write = () => Promise.reject(new Error('Disk unavailable'));
  await assert.rejects(
    cli('messages.send', { text: 'Unsaved reply' }),
    /Disk unavailable/,
  );
  storage.write = writeMessages;
  assert.deepEqual([...groupActivity(messaging.activity, []).keys()], [0]);
  await messaging.send('Use the latest drawing', [], 'user');
  await pending;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  app.libraryStore.read = async () => {
    await gate;
    throw new Error('Library unavailable');
  };
  const late = assert.rejects(cli('library.inspect'), /Library unavailable/);
  await cli('messages.send', { text: 'Checked' });
  await cli('messages.read');
  release();
  await late;
  const turns = groupActivity(messaging.activity, [2]);
  assert.deepEqual(
    turns.get(2)?.map((e) => [e.command, e.outcome]),
    [
      ['messages.read', 'succeeded'],
      ['performance.status', 'succeeded'],
      ['missing.command', 'failed'],
      ['library.inspect', 'failed'],
    ],
  );
  assert.equal(turns.get(0)?.[0]?.afterMessageId, 2);
  assert.equal(turns.get(2)?.[0]?.id, initial.id);
  const before = structuredClone(messaging.activity);
  await messaging.bind(null);
  await messaging.bind(project.id);
  assert.deepEqual(messaging.activity, before);
  assert.deepEqual(
    messaging.delivery(1).messages.map((m) => m.id),
    [2],
  );
  assert.equal(workDuration(2000, 163000), '2m 41s');
});

void test('activity storage evicts complete turns before trimming details and counts UTF-8 bytes', () => {
  const entry = (i: number): WingmanActivity => ({
    id: String(i),
    command: 'test',
    category: 'Read',
    description: 'Read dimensions',
    outcome: 'succeeded',
    startedAt: i,
    afterMessageId: i < 100 ? 0 : 1,
  });
  const entries = Array.from({ length: 501 }, (_, i) => entry(i));
  assert.equal(boundActivity(entries, [1]).length, 401);
  assert.equal(boundActivity(entries, [])[0]?.id, '1');
  const large = entries
    .slice(100, 103)
    .map((e) => ({ ...e, description: '界'.repeat(300000) }));
  const trimmed = boundActivity(large, []);
  assert.deepEqual(
    trimmed.map((e) => e.id),
    ['101', '102'],
  );
  assert.ok(Buffer.byteLength(JSON.stringify(trimmed)) <= 2 * 1024 * 1024);
});

void test('a screenshot returning just after a skipped read shares one fresh read', async () => {
  const { messaging, storage } = fixture();
  await messaging.bind('one');
  const image = {
    id: 'a',
    name: 'a.png',
    dataUrl: 'data:image/png;base64,',
    path: 'a.png',
    width: 100,
    height: 100,
  };
  let reads = 0;
  storage.readImage = () => Promise.resolve(String(++reads));
  const scrolling = new AbortController();
  const skipped = messaging.loadImage(image, scrolling.signal);
  scrolling.abort();
  // Let the queue skip the read before its promise settles.
  await Promise.resolve();
  const returning = messaging.loadImage(image);
  await skipped;
  const duplicate = messaging.loadImage(image);
  assert.deepEqual(await Promise.all([returning, duplicate]), [
    image.dataUrl + '1',
    image.dataUrl + '1',
  ]);
});

void test('scrolling skips queued screenshots and switching projects discards late reads', async () => {
  const { messaging, storage } = fixture();
  await messaging.bind('one');
  const image = {
    id: 'a',
    name: 'a.png',
    dataUrl: 'data:image/png;base64,',
    path: 'a.png',
    width: 100,
    height: 100,
  };
  const reads: string[] = [];
  let finish!: (data: string) => void;
  storage.readImage = (path) => {
    reads.push(path);
    return new Promise((resolve) => {
      finish = resolve;
    });
  };
  const first = messaging.loadImage(image);
  const scrolling = new AbortController();
  const skipped = messaging.loadImage(
    { ...image, path: 'b.png' },
    scrolling.signal,
  );
  scrolling.abort();
  await Promise.resolve();
  assert.deepEqual(reads, ['a.png']);
  await messaging.bind('two');
  finish('old');
  assert.deepEqual(await Promise.all([first, skipped]), [
    image.dataUrl,
    image.dataUrl,
  ]);
  assert.deepEqual(reads, ['a.png']);
  storage.readImage = () => Promise.resolve('new');
  assert.equal(await messaging.loadImage(image), image.dataUrl + 'new');
});

const text = (id: number, sender: Message['sender'], value: string) => ({
  id,
  sender,
  text: value,
  createdAt: '2026-12-01',
  attachments: [],
});
function slowFixture() {
  const { storage, messaging } = fixture();
  const reads: {
    projectId: string;
    answer(messages: Message[]): void;
    fail(error: Error): void;
  }[] = [];
  const activity: string[] = [];
  storage.read = (projectId) =>
    new Promise((answer, fail) => {
      reads.push({ projectId, answer, fail });
    });
  storage.readActivity = (projectId) => {
    activity.push(projectId);
    return Promise.resolve([]);
  };
  return { storage, messaging, reads, activity };
}
const turn = () => new Promise((resolve) => setImmediate(resolve));

void test('an early bind reads messages and activity together and sends behind them', async () => {
  const { messaging, reads, activity } = slowFixture();
  const changes: string[] = [];
  messaging.subscribe((change) => changes.push(change));
  const loaded = messaging.bindEarly('a');
  await turn();
  assert.deepEqual(changes, ['bind']);
  assert.equal(messaging.status().projectId, 'a');
  assert.equal(messaging.status().loading, true);
  assert.deepEqual(activity, ['a']);
  const sent = messaging.send('Next', [], 'user');
  messaging.startActivity({
    id: 'live',
    startedAt: 1,
    afterMessageId: 0,
    command: 'sheet.render',
    category: 'Rendered',
    description: 'Plan',
    outcome: 'succeeded',
  });
  reads[0]?.answer([text(1, 'user', 'Hi'), text(2, 'agent', 'Hello')]);
  await loaded;
  assert.equal(messaging.status().loading, false);
  assert.equal((await sent).id, 3);
  assert.deepEqual(
    messaging.delivery().messages.map((message) => message.id),
    [1, 2, 3],
  );
  // A view shared while loading belongs to the turn after the saved reply.
  assert.deepEqual(
    messaging.activity.map((entry) => [entry.id, entry.afterMessageId]),
    [['live', 2]],
  );
  assert.deepEqual(
    changes.filter((change) => change !== 'activity'),
    ['bind', 'load', 'message'],
  );
});

void test('switching abandons a slow load without mixing projects or waiting', async () => {
  const { messaging, reads } = slowFixture();
  const first = messaging.bindEarly('a');
  await turn();
  const lost = assert.rejects(messaging.send('For A', [], 'user'), /Open a/);
  await messaging.bind(null);
  await first;
  await lost;
  const second = messaging.bindEarly('b');
  await turn();
  reads[0]?.answer([text(1, 'agent', 'Private to A')]);
  await turn();
  assert.deepEqual(messaging.snapshot().messages, []);
  assert.equal(messaging.status().loading, true);
  reads[1]?.answer([text(1, 'agent', 'For B')]);
  await second;
  assert.deepEqual(
    messaging.snapshot().messages.map((message) => message.text),
    ['For B'],
  );
  // Reopening A while B loads keeps only the newest answer.
  const third = messaging.bindEarly('b');
  const fourth = messaging.bindEarly('a');
  await third;
  await turn();
  const last = reads.at(-1);
  assert.equal(last?.projectId, 'a');
  last.answer([]);
  await fourth;
  assert.equal(messaging.status().projectId, 'a');
  assert.deepEqual(messaging.snapshot().messages, []);
});

void test('a failed early load reports its error and blocks sends like a normal bind', async () => {
  const { messaging, storage, reads } = slowFixture();
  storage.readActivity = () => Promise.reject(new Error('No history'));
  const loaded = messaging.bindEarly('a');
  await turn();
  reads[0]?.fail(new Error('Offline'));
  await loaded;
  const early = messaging.status();
  storage.read = () => Promise.reject(new Error('Offline'));
  await messaging.bind('a');
  assert.deepEqual(early, messaging.status());
  assert.match(early.loadError ?? '', /load Wingman conversation: Offline/);
  await assert.rejects(messaging.send('Hi', [], 'user'), /Offline/);
});

void test('a hosted project opens before its chat, and a refused project leaves none', async () => {
  const { storage, reads } = slowFixture();
  const id = '00000000-0000-4000-8000-000000000001';
  let refuse = false;
  const cloud = {
    chat: Object.assign(storage, { bind: () => undefined }),
    library: { read: () => Promise.resolve('{}') },
    namespace: '',
    subscribe: () => () => undefined,
    open: () => Promise.resolve(),
    close: () => Promise.resolve(),
    loadBranches: () => Promise.resolve([]),
    load: () =>
      refuse
        ? Promise.reject(new Error('Project not found'))
        : Promise.resolve({ ...createProject('Clinic'), id }),
    attach: (project: ReturnType<typeof createProject>) =>
      new ProjectSession(project),
  } as unknown as NonNullable<ConstructorParameters<typeof Application>[1]>;
  const app = new Application(false, cloud);
  await app.dispatch({ name: 'project.open', payload: { path: id } });
  assert.equal(app.project?.id, id);
  assert.equal(app.messaging.status().loading, true);
  await app.dispatch({ name: 'project.close', ...app.observe() });
  assert.equal(app.messaging.status().projectId, null);
  refuse = true;
  await assert.rejects(
    app.dispatch({ name: 'project.open', payload: { path: id } }),
    /not found/,
  );
  assert.equal(app.project, null);
  assert.equal(app.messaging.status().projectId, null);
  assert.equal(reads.length, 2);
});
