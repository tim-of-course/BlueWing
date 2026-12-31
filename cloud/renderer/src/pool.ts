import { createHash } from 'node:crypto';
import { provide, type Range } from '../../../src/pdf/random-file';
import { Worker } from 'node:worker_threads';
import { SourceReads } from './reads';
import { smallFile } from '../../../src/pdf/seek-index';
import type {
  ComputeTask,
  ModelSteps,
  ModelTask,
  SheetTask,
} from '../../../src/cloud/jobs';

export type Read = (begin: number, end: number) => Promise<Uint8Array>;
type NamedTask = Omit<ModelTask, 'project'> & {
  project: string;
  model: string;
  from?: ModelSteps;
};
export type Work = SheetTask | NamedTask;
export type Reference = Omit<NamedTask, 'project'>;
/** The whole head, or a range of the separately stored page entries. */
export type ReadDirectory = (
  begin?: number,
  end?: number,
) => Promise<Uint8Array>;
interface Item {
  key: string;
  scope: string | undefined;
  size: number;
  task: Work;
  read: Read;
  directory: ReadDirectory | undefined;
  /** Reads a project held elsewhere, only for a thread that needs it. */
  text: (() => string) | undefined;
  resolve: (bytes: Uint8Array) => void;
  reject: (e: Error) => void;
  queuedAt: number;
  passed: number;
}
interface Slot {
  worker: Worker;
  /** The only owner whose PDFs this thread may open. */
  scope: string | undefined;
  key: string;
  size: number;
  /** PDFium found no damage in the open PDF. */
  sound: boolean;
  /** This thread has opened an earlier PDF. */
  reused: boolean;
  models: string[];
  busy: boolean;
  last: number;
}
export type Reply =
  | { range: Range; key: string }
  | { bytes: Uint8Array; models: string[]; sound: boolean }
  | { error: string };

// A saturated pool can recover without changing the drawing or the crop.
export class RendererBusy extends Error {}

// Later requests that can start before any one request.
const maxPasses = 16;
const largeFile = 128 * 1024 * 1024;
// PDFium's memory grows but never shrinks. Above this total for the process,
// start a new thread for the next PDF, which returns the old one's memory.
const reuseLimit = 1024 * 1024 * 1024;
// Repeat a failure in a reused thread only while the caller still waits.
const retryLimit = 10_000;
const reaches = ({ models }: Slot, { model, from }: Reference) =>
  models.includes(model) ||
  !!from?.held.some((state) => models.includes(state.model));
const opened = (slot: Slot, { task, key }: Item) =>
  task.kind === 'calculate' ? reaches(slot, task) : slot.key === key;

const isReference = ({ task, text }: Item) =>
  task.kind === 'calculate' && !task.project && !text;

export class Pool {
  private readonly reads = new SourceReads();
  private slots: Slot[] = [];
  private queue: Item[] = [];
  constructor(
    private readonly capacity: number,
    private readonly memory = () => process.memoryUsage.rss(),
  ) {}
  /** The next PDF of the same scope can use the runtime a thread already has.
   * Another scope's never does, because a damaged PDF could affect it. Without
   * a scope, a new thread opens every PDF. The order of jobs never changes. */
  run(
    key: string,
    size: number,
    task: ComputeTask,
    read: Read,
    directory?: ReadDirectory,
    scope?: string,
  ) {
    if (this.queue.length >= 48)
      return Promise.reject<Uint8Array>(
        new RendererBusy('Renderer is busy. Retry shortly.'),
      );
    // Without a name, hash the exact snapshot sent to the thread. Equal
    // revisions can be different drafts.
    let work: Work;
    if (task.kind === 'calculate') {
      const project = JSON.stringify(task.project);
      const model =
        task.model ??
        createHash('sha256')
          .update(JSON.stringify(task.takeoffId))
          .update(project)
          .digest('hex');
      work = { ...task, project, model };
    } else work = task;
    return this.submit(key, size, work, read, directory, undefined, scope);
  }
  /** Answer from a project a thread still has, or can step to, or fail. */
  reuse(task: Reference) {
    const work = { ...task, kind: 'calculate' as const, project: '' };
    if (this.queue.length >= 48 || !this.slots.some((s) => reaches(s, task)))
      return Promise.reject<Uint8Array>(new Error('Calculation is not open'));
    return this.submit('model', 0, work, () =>
      Promise.reject(new Error('Expected no PDF')),
    );
  }
  /** Calculate from a project that this process holds. */
  open(task: Reference, text: () => string) {
    if (this.queue.length >= 48)
      return Promise.reject<Uint8Array>(
        new RendererBusy('Renderer is busy. Retry shortly.'),
      );
    const work = { ...task, kind: 'calculate' as const, project: '' };
    const read = () => Promise.reject(new Error('Expected no PDF'));
    return this.submit('model', 0, work, read, undefined, text);
  }
  private submit(
    key: string,
    size: number,
    task: Work,
    read: Read,
    directory?: () => Promise<Uint8Array>,
    text?: () => string,
    scope?: string,
  ) {
    return new Promise<Uint8Array>((resolve, reject) => {
      this.queue.push({
        key,
        scope,
        size,
        task,
        read,
        directory,
        text,
        resolve,
        reject,
        queuedAt: Date.now(),
        passed: 0,
      });
      this.pump();
    });
  }
  private remove(slot: Slot) {
    this.slots = this.slots.filter((s) => s !== slot);
    void slot.worker.terminate();
  }
  private reusable(slot: Slot, { scope }: Item) {
    return (
      !!scope &&
      scope === slot.scope &&
      slot.sound &&
      this.memory() < reuseLimit
    );
  }
  private add({ key, scope, size }: Item) {
    const slot: Slot = {
      key,
      scope,
      size,
      sound: true,
      reused: false,
      models: [],
      worker: new Worker(new URL('./engine.mjs', import.meta.url)),
      busy: false,
      last: 0,
    };
    this.slots.push(slot);
    // A thread can also stop between jobs. Nothing should wait for it then.
    slot.worker
      .on('error', () => {})
      .once('exit', () => {
        this.slots = this.slots.filter((s) => s !== slot);
      });
    return slot;
  }
  private pump() {
    while (this.queue.length) {
      const blocked = this.slots.some((s) => s.busy && s.size > largeFile);
      const ready = this.queue.filter(
        (q) =>
          (!blocked || q.size <= largeFile) &&
          // Without its project, a page can only wait for its own thread.
          (!isReference(q) || !this.slots.some((s) => s.busy && opened(s, q))),
      );
      const oldest = ready[0];
      if (!oldest) return;
      if (Date.now() - oldest.queuedAt > 45_000) {
        this.queue.splice(this.queue.indexOf(oldest), 1);
        oldest.reject(
          new RendererBusy('Renderer queue expired. Retry shortly.'),
        );
        continue;
      }
      const idle = this.slots.filter((s) => !s.busy);
      if (!idle.length && this.slots.length >= this.capacity) return;
      const warm = (item: Item) => idle.find((s) => opened(s, item));
      // Prefer work a free thread already has open. Stop at a request that
      // has been passed often enough, so nothing waits long for its turn.
      // Moving work off a busy thread repeats it, so that takes twice as long.
      const last = ready.findIndex((q) => q.passed >= maxPasses);
      const found = ready.findIndex(warm);
      const next = found < 0 || (last >= 0 && found > last) ? 0 : found;
      const item = ready[next] ?? oldest;
      for (const older of ready.slice(0, next))
        older.passed += this.slots.some((s) => opened(s, older)) ? 0.5 : 1;
      let slot = warm(item);
      if (!slot && isReference(item)) {
        this.queue.splice(this.queue.indexOf(item), 1);
        item.reject(new Error('Calculation is not open'));
        continue;
      }
      // PDFium keeps a bounded range cache even on very large plans.
      // Zero-byte jobs never open a source. They can borrow any idle thread
      // without disturbing its current page, ranges or vector index.
      if (!slot && item.size === 0 && this.slots.length >= this.capacity)
        slot = idle[0];
      if (!slot) {
        if (this.slots.length >= this.capacity) {
          const victim = idle.sort((a, b) => a.last - b.last)[0];
          if (!victim) return;
          if (this.reusable(victim, item)) slot = victim;
          else this.remove(victim);
        }
        if (item.size > largeFile)
          for (const other of idle)
            if (other !== slot && other.size > largeFile) this.remove(other);
        if (slot) {
          const { key, size } = item;
          Object.assign(slot, { key, size, models: [], last: 0, reused: true });
        } else slot = this.add(item);
      }
      this.queue.splice(this.queue.indexOf(item), 1);
      this.start(slot, item);
    }
  }
  private start(slot: Slot, item: Item) {
    const { worker } = slot;
    slot.busy = true;
    const started = Date.now();
    let finished = false;
    const timer = setTimeout(() => {
      finish(new Error('Renderer timed out'));
    }, 60000);
    const onError = (error: Error) => {
      finish(error);
    };
    const onExit = () => {
      finish(new Error('Renderer exited'));
    };
    const receive = (message: Reply) => {
      if ('range' in message) {
        const { range } = message;
        // Never answer one PDF's read with another's bytes.
        if (message.key !== item.key) {
          provide(range);
          return;
        }
        const { begin, end, pages } = range;
        const read = (pages && item.directory) || item.read;
        void this.reads
          .get(
            `${item.key}:${pages ? 'pages:' : ''}${String(begin)}:${String(end)}`,
            () => read(begin, end),
            end - begin,
          )
          .then(
            (bytes) => {
              provide(range, bytes);
            },
            () => {
              provide(range);
            },
          );
      } else if ('error' in message) finish(new Error(message.error));
      else {
        slot.models = message.models;
        slot.sound = message.sound;
        finish(undefined, message.bytes);
      }
    };
    const finish = (error?: Error, bytes?: Uint8Array) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      worker.off('message', receive).off('error', onError).off('exit', onExit);
      slot.busy = false;
      slot.last = Date.now();
      if (error || !bytes) {
        this.remove(slot);
        // An earlier PDF could have caused this. Try once in a new thread.
        if (
          slot.reused &&
          !isReference(item) &&
          Date.now() - started < retryLimit
        ) {
          this.start(this.add(item), item);
          return;
        }
        item.reject(error ?? new Error('No result'));
      } else item.resolve(bytes);
      this.pump();
    };
    worker.on('message', receive).once('error', onError).once('exit', onExit);
    let { task } = item;
    if (item.text && task.kind === 'calculate' && !opened(slot, item))
      task = { ...task, project: item.text() };
    const start = (directory?: Uint8Array) => {
      if (!finished)
        worker.postMessage({ task, key: item.key, size: item.size, directory });
    };
    if (!slot.last && item.size > smallFile && item.directory)
      void this.reads
        .get(item.key + ':directory', item.directory)
        .then(start, () => {
          start();
        });
    else start();
  }
}
