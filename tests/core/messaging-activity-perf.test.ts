import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  Messaging,
  type Message,
  type MessageWait,
  type MessagingStorage,
} from '../../src/app/messaging';
import type { WingmanActivity } from '../../src/app/wingman-types';
import { activityEntity, changedTargets } from '../../src/app/wingman-activity';
import { createProject } from '../../src/core/geometry';
import type { ConstructionContext } from '../../src/core/construction-types';

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

function fixture() {
  const messages = new Map<string, Message[]>();
  const activity = new Map<string, WingmanActivity[]>();
  const writes: { projectId: string; entries: WingmanActivity[] }[] = [];
  const storage: MessagingStorage = {
    read: (id) => Promise.resolve(structuredClone(messages.get(id) ?? [])),
    write: (id, rows) => {
      messages.set(id, structuredClone(rows));
      return Promise.resolve();
    },
    readActivity: (id) =>
      Promise.resolve(structuredClone(activity.get(id) ?? [])),
    writeActivity: (id, entries) => {
      writes.push({ projectId: id, entries: structuredClone(entries) });
      activity.set(id, structuredClone(entries));
      return Promise.resolve();
    },
    exportAttachment: (attachment) => Promise.resolve(attachment),
  };
  return { messaging: new Messaging(storage), storage, activity, writes };
}

let started = 0;
function entry(id: string): WingmanActivity {
  return {
    id,
    startedAt: ++started,
    afterMessageId: 0,
    command: 'project.inspect',
    category: 'Read',
    outcome: 'working',
    description: id,
  };
}

function start(messaging: Messaging, id: string) {
  const finish = messaging.startActivity(entry(id));
  assert.ok(finish);
  return finish;
}

const outcomes = (entries: readonly WingmanActivity[]) =>
  entries.map((item) => [item.id, item.outcome]);

/** Lets every queued microtask and the next timer turn run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

void test('finished activity shows immediately and coalesces writes behind one in flight', async () => {
  const { messaging, storage, writes } = fixture();
  await messaging.bind('one');
  const changes: string[] = [];
  messaging.subscribe((change) => changes.push(change));
  const write = storage.writeActivity.bind(storage);
  const held = gate();
  let calls = 0;
  storage.writeActivity = async (id, entries) => {
    if (++calls === 1) await held.promise;
    return write(id, entries);
  };
  const a = start(messaging, 'a');
  const b = start(messaging, 'b');
  const c = start(messaging, 'c');
  changes.length = 0;
  await a({ outcome: 'succeeded' });
  assert.deepEqual(changes, ['activity']);
  assert.deepEqual(outcomes(messaging.activity), [
    ['a', 'succeeded'],
    ['b', 'working'],
    ['c', 'working'],
  ]);
  await settle();
  assert.equal(calls, 1, 'The first finish starts one write');
  // A CLI call returns while the previous durable write is still pending.
  await b({ outcome: 'failed' });
  await c({ outcome: 'succeeded' });
  assert.deepEqual(outcomes(messaging.activity), [
    ['a', 'succeeded'],
    ['b', 'failed'],
    ['c', 'succeeded'],
  ]);
  await settle();
  assert.equal(calls, 1, 'Later finishes wait for the write in flight');
  held.open();
  await messaging.flushActivity();
  assert.equal(calls, 2, 'Two later finishes share one write');
  assert.deepEqual(
    writes.map((item) => item.entries.map((row) => row.id)),
    [['a'], ['a', 'b', 'c']],
  );
  assert.deepEqual(
    writes.map((item) => item.projectId),
    ['one', 'one'],
  );
});

void test('finishes in the same turn share one write without working entries', async () => {
  const { messaging, writes } = fixture();
  await messaging.bind('one');
  const a = start(messaging, 'a');
  const b = start(messaging, 'b');
  start(messaging, 'still-working');
  void a({ outcome: 'succeeded' });
  void b({ outcome: 'succeeded' });
  await messaging.flushActivity();
  assert.deepEqual(
    writes.map((item) => item.entries.map((row) => row.id)),
    [['a', 'b']],
  );
  assert.equal(messaging.activity.length, 3);
});

void test('unbinding waits for pending activity and a reopened project reads it back', async () => {
  const { messaging, storage, activity } = fixture();
  await messaging.bind('one');
  const write = storage.writeActivity.bind(storage);
  const held = gate();
  storage.writeActivity = async (id, entries) => {
    await held.promise;
    return write(id, entries);
  };
  const finish = start(messaging, 'a');
  await finish({ outcome: 'succeeded' });
  let unbound = false;
  const closing = messaging.bind(null).then(() => {
    unbound = true;
  });
  await settle();
  assert.equal(unbound, false, 'Close waits for the activity write');
  assert.equal(activity.get('one'), undefined);
  held.open();
  await closing;
  assert.deepEqual(outcomes(activity.get('one') ?? []), [['a', 'succeeded']]);
  assert.equal(messaging.activity.length, 0);
  await messaging.bind('one');
  assert.deepEqual(outcomes(messaging.activity), [['a', 'succeeded']]);
});

void test('a command finishing while its project is rebound stays in the loaded activity', async () => {
  const { messaging, storage } = fixture();
  await messaging.bind('one');
  const finish = start(messaging, 'late');
  const read = storage.readActivity.bind(storage);
  const write = storage.writeActivity.bind(storage);
  const reading = gate();
  const held = gate();
  const writing = gate();
  let reads = 0;
  // The first read returns stale activity; its write lands just afterwards.
  storage.readActivity = async (id) => {
    if (++reads > 1) return read(id);
    reading.open();
    await held.promise;
    const stale = await read(id);
    writing.open();
    return stale;
  };
  storage.writeActivity = async (id, entries) => {
    await writing.promise;
    return write(id, entries);
  };
  const rebinding = messaging.bind('one');
  await reading.promise;
  await finish({ outcome: 'succeeded' });
  held.open();
  await rebinding;
  assert.equal(reads, 2, 'A write during the read causes one fresh read');
  assert.deepEqual(outcomes(messaging.activity), [['late', 'succeeded']]);
});

void test('activity finished after its project closes is saved to that project', async () => {
  const { messaging, activity } = fixture();
  await messaging.bind('one');
  const finish = start(messaging, 'a');
  await messaging.bind('two');
  await finish({ outcome: 'succeeded' });
  assert.equal(messaging.activity.length, 0);
  await messaging.flushActivity();
  assert.deepEqual(outcomes(activity.get('one') ?? []), [['a', 'succeeded']]);
  assert.equal(activity.get('two'), undefined);
});

void test('a failed activity write is reported and cleared by the next successful write', async () => {
  const { messaging, storage } = fixture();
  await messaging.bind('one');
  const changes: string[] = [];
  messaging.subscribe((change) => changes.push(change));
  const write = storage.writeActivity.bind(storage);
  storage.writeActivity = () => Promise.reject(new Error('Disk full'));
  await start(messaging, 'a')({ outcome: 'succeeded' });
  await messaging.flushActivity();
  assert.match(
    messaging.status().activityError ?? '',
    /^Could not save Wingman activity: .*Disk full/,
  );
  assert.equal(changes.at(-1), 'activity');
  storage.writeActivity = write;
  const errorChanges = changes.length;
  await start(messaging, 'b')({ outcome: 'succeeded' });
  await messaging.flushActivity();
  assert.equal(messaging.status().activityError, null);
  assert.equal(changes.at(-1), 'activity');
  // start, finish, then the error clearing.
  assert.equal(changes.length - errorChanges, 3);
  await start(messaging, 'c')({ outcome: 'succeeded' });
  await messaging.flushActivity();
  assert.equal(
    changes.length - errorChanges,
    5,
    'An unchanged error state publishes nothing extra',
  );
});

void test('a write failure for a closed project does not mark the open project', async () => {
  const { messaging, storage } = fixture();
  await messaging.bind('one');
  const finish = start(messaging, 'a');
  await messaging.bind('two');
  storage.writeActivity = () => Promise.reject(new Error('Disk full'));
  await finish({ outcome: 'succeeded' });
  await messaging.flushActivity();
  assert.equal(messaging.status().activityError, null);
});

function constructionProject(levels: number) {
  const project = createProject('Construction');
  const construction: ConstructionContext = {
    openings: {},
    headers: {},
    placements: {},
    levels: Object.fromEntries(
      Array.from({ length: levels }, (_, index) => [
        `l${String(index)}`,
        {
          id: `l${String(index)}`,
          name: `Level ${String(index)}`,
          elevation: 0,
        },
      ]),
    ),
  };
  let resolutions = 0;
  // resolveConstruction reads the stored context exactly once per call.
  Object.defineProperty(project, 'construction', {
    enumerable: true,
    get() {
      resolutions++;
      return construction;
    },
  });
  return { project, resolutions: () => resolutions };
}

void test('activity rows resolve construction lazily once per workspace view', () => {
  const first = constructionProject(300);
  const view = Object.freeze(first.project);
  activityEntity(view, 'geometry', 'missing');
  assert.equal(first.resolutions(), 0);
  for (let i = 0; i < 300; i++) {
    assert.ok(activityEntity(view, 'level', `l${String(i)}`));
  }
  assert.equal(activityEntity(view, 'wall', 'missing'), undefined);
  assert.equal(first.resolutions(), 1);

  const next = constructionProject(0);
  assert.equal(
    activityEntity(Object.freeze(next.project), 'level', 'l0'),
    undefined,
  );
  assert.equal(next.resolutions(), 1);
  assert.ok(activityEntity(view, 'level', 'l0'));
  assert.equal(first.resolutions(), 1);
});

const level = (index: number) => ({
  kind: 'level',
  id: `l${String(index)}`,
  label: `Level ${String(index)}`,
});

void test('branch.merge targets resolve construction once, keep labels and the 50-target cap', () => {
  const { project, resolutions } = constructionProject(60);
  const merge = (ids: string[]) =>
    changedTargets(
      { name: 'branch.merge', payload: { branch: 'b' } },
      {
        changes: ids.map((id) => ({
          path: ['construction', 'levels', id],
          change: 'modified',
        })),
      },
      project,
    );
  assert.deepEqual(merge(['l1', 'missing', 'l2']), [level(1), level(2)]);
  assert.equal(resolutions(), 1);
  const all = merge(Array.from({ length: 60 }, (_, i) => `l${String(i)}`));
  assert.equal(all.length, 50);
  assert.deepEqual(all.at(-1), level(49));
  assert.equal(resolutions(), 2, 'One resolution per changedTargets call');
});

void test('batch targets share one construction resolution across children', () => {
  const { project, resolutions } = constructionProject(3);
  const targets = changedTargets(
    {
      name: 'batch',
      payload: {
        commands: [
          { name: 'level.put', payload: {} },
          { name: 'project.inspect', payload: {} },
          { name: 'level.put', payload: {} },
          {
            name: 'batch',
            payload: { commands: [{ name: 'level.put', payload: {} }] },
          },
        ],
      },
    },
    [{ id: 'l0' }, { id: 'l1' }, { id: 'l2' }, [{ id: 'l2' }]],
    project,
  );
  assert.deepEqual(targets, [level(0), level(2), level(2)]);
  assert.equal(resolutions(), 1);
});

void test('targets outside construction never resolve it', () => {
  const { project, resolutions } = constructionProject(1);
  assert.deepEqual(
    changedTargets(
      { name: 'geometry.move', payload: { ids: ['missing'] } },
      {},
      project,
    ),
    [],
  );
  assert.equal(resolutions(), 0);
});

async function withMessages(count: number) {
  const { messaging } = fixture();
  await messaging.bind('one');
  for (let i = 0; i < count; i++)
    await messaging.send(`m${String(i)}`, [], i % 2 ? 'agent' : 'user');
  return messaging;
}

/** Counts transcript scans; send() replaces the array, so install after sending. */
function countScans(messaging: Messaging) {
  const rows = (messaging as unknown as { messages: Message[] }).messages;
  let scans = 0;
  for (const method of ['filter', 'some'] as const) {
    const original = rows[method].bind(rows) as (...args: never[]) => unknown;
    Object.defineProperty(rows, method, {
      configurable: true,
      value: (...args: never[]) => {
        scans++;
        return original(...args);
      },
    });
  }
  return () => scans;
}

void test('delivery returns an empty tail without scanning at or after the last message', async () => {
  const messaging = await withMessages(3);
  const scans = countScans(messaging);
  assert.deepEqual(messaging.delivery(3), { projectId: 'one', messages: [] });
  assert.deepEqual(messaging.delivery(9), { projectId: 'one', messages: [] });
  assert.equal(scans(), 0);
  assert.deepEqual(
    messaging.delivery(1).messages.map((message) => message.id),
    [2, 3],
  );
  assert.deepEqual(
    messaging.delivery().messages.map((message) => [message.id, message.text]),
    [
      [1, 'm0'],
      [2, 'm1'],
      [3, 'm2'],
    ],
  );
  assert.deepEqual(messaging.delivery(0, 'two'), {
    projectId: 'two',
    messages: [],
  });
  const { messaging: empty } = fixture();
  assert.deepEqual(empty.delivery(), { projectId: null, messages: [] });
});

function track<T>(promise: Promise<T>) {
  const state: { settled: boolean; value?: T } = { settled: false };
  void promise.then((value) => {
    state.settled = true;
    state.value = value;
  });
  return state;
}

async function activityBurst(messaging: Messaging) {
  for (const id of ['x', 'y', 'z'])
    await start(messaging, id)({ outcome: 'succeeded' });
  await messaging.flushActivity();
  await settle();
}

void test('messages.wait ignores activity and wakes for user messages, resume, end and project changes', async () => {
  const cases: [string, (messaging: Messaging) => Promise<unknown>][] = [
    ['messages', (messaging) => messaging.send('Go', [], 'user')],
    [
      'resumed',
      (messaging) => {
        messaging.setPaused(true);
        messaging.setPaused(false);
        return Promise.resolve();
      },
    ],
    [
      'ended',
      (messaging) => {
        messaging.stopWaiting();
        return Promise.resolve();
      },
    ],
    ['project_changed', (messaging) => messaging.bind('two')],
  ];
  for (const [status, wake] of cases) {
    const current = await withMessages(1);
    const waiting = track(current.wait(1, 20000));
    await settle();
    const scans = countScans(current);
    await activityBurst(current);
    assert.equal(waiting.settled, false, `${status}: activity must not wake`);
    assert.equal(scans(), 0, `${status}: activity must not scan messages`);
    await current.send('Agent note', [], 'agent');
    await settle();
    assert.equal(waiting.settled, false, `${status}: agent rows do not wake`);
    await wake(current);
    await settle();
    assert.equal(waiting.settled, true, `${status}: must wake`);
    const result = waiting.value as MessageWait;
    assert.equal(result.status, status);
    if (status === 'messages')
      assert.deepEqual(
        result.messages.map((message) => [message.sender, message.text]),
        [
          ['agent', 'Agent note'],
          ['user', 'Go'],
        ],
      );
    if (status === 'project_changed') assert.deepEqual(result.messages, []);
  }
});

void test('messages.read ignores activity and wakes for new rows and project changes', async () => {
  const wakes: [string, (messaging: Messaging) => Promise<unknown>][] = [
    ['message', (messaging) => messaging.send('Reply', [], 'agent')],
    ['project', (messaging) => messaging.bind('two')],
  ];
  for (const [name, wake] of wakes) {
    const messaging = await withMessages(1);
    const reading = track(messaging.read(1, 20000));
    await settle();
    const scans = countScans(messaging);
    await activityBurst(messaging);
    assert.equal(reading.settled, false, `${name}: activity must not wake`);
    assert.equal(scans(), 0, `${name}: activity must not scan messages`);
    await wake(messaging);
    await settle();
    assert.equal(reading.settled, true, `${name}: must wake`);
    assert.deepEqual(
      (reading.value ?? []).map((message) => message.text),
      name === 'message' ? ['Reply'] : [],
    );
  }
});
