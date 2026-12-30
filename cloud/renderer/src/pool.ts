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
/** Open a named state, as saved lines, for the calculations that follow. */
type HoldTask = { kind: 'hold'; model: string; lines: string[] };
export type Work = SheetTask | NamedTask | HoldTask;
export type Reference = Omit<NamedTask, 'project'>;
/** The whole head, or a range of the separately stored page entries. */
export type ReadDirectory = (
  begin?: number,
  end?: number,
) => Promise<Uint8Array>;
interface Item {
  key: string;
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
  key: string;
  size: number;
  models: string[];
  busy: boolean;
  last: number;
}
export type Reply =
  | { range: Range }
  | { bytes?: Uint8Array; models: string[]; error?: string }
  | { error: string };

// A saturated pool can recover without changing the drawing or the crop.
export class RendererBusy extends Error {}
/** No thread holds the project. The caller has to send it. */
export class NotOpen extends Error {
  constructor() {
    super('Calculation is not open');
  }
}

// Later requests that can start before any one request.
const maxPasses = 16;
const largeFile = 128 * 1024 * 1024;
const exact = (slot: Slot, { task }: Item) =>
  task.kind === 'calculate' && slot.models.includes(task.model);
const reaches = (slot: Slot, { model, from }: Reference) =>
  slot.models.includes(model) ||
  !!from?.held.some((state) => slot.models.includes(state.model));
const opened = (slot: Slot, { task, key }: Item) =>
  task.kind === 'calculate' ? reaches(slot, task) : slot.key === key;

const isReference = ({ task, text }: Item) =>
  task.kind === 'calculate' && !task.project && !text;

export class Pool {
  private readonly reads = new SourceReads();
  private slots: Slot[] = [];
  private queue: Item[] = [];
  constructor(private readonly capacity: number) {}
  run(
    key: string,
    size: number,
    task: ComputeTask,
    read: Read,
    directory?: ReadDirectory,
  ) {
    if (this.queue.length >= 48)
      return Promise.reject<Uint8Array>(
        new RendererBusy('Renderer is busy. Retry shortly.'),
      );
    // Hash the exact snapshot sent to the thread. Equal revisions can be different drafts.
    let work: Work;
    if (task.kind === 'calculate') {
      const project = JSON.stringify(task.project);
      const model = createHash('sha256')
        .update(JSON.stringify(task.takeoffId))
        .update(project)
        .digest('hex');
      work = { ...task, project, model };
    } else work = task;
    return this.submit(key, size, work, read, directory);
  }
  /** Answer from a project a thread still has, or can reach, or fail. */
  reuse(task: Reference) {
    if (!this.slots.some((s) => reaches(s, task)))
      return Promise.reject<Uint8Array>(new NotOpen());
    return this.open(task);
  }
  hold(model: string, lines: string[]) {
    return this.enqueue({ kind: 'hold', model, lines });
  }
  /** Calculate from a project that this process holds. */
  open(task: Reference, text?: () => string) {
    return this.enqueue({ ...task, kind: 'calculate', project: '' }, text);
  }
  private enqueue(work: Work, text?: () => string) {
    if (this.queue.length >= 48)
      return Promise.reject<Uint8Array>(
        new RendererBusy('Renderer is busy. Retry shortly.'),
      );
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
  ) {
    return new Promise<Uint8Array>((resolve, reject) => {
      this.queue.push({
        key,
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
      const warm = (item: Item) =>
        idle.find((s) => exact(s, item)) ?? idle.find((s) => opened(s, item));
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
        item.reject(new NotOpen());
        continue;
      }
      // PDFium keeps a bounded range cache even on very large plans.
      // Zero-byte jobs never open a source. They can borrow any idle thread
      // without disturbing its current page, ranges or vector index.
      if (!slot && item.size === 0 && this.slots.length >= this.capacity)
        slot = idle[0];
      if (!slot && this.slots.length >= this.capacity) {
        const victim = idle.sort((a, b) => a.last - b.last)[0];
        if (!victim) return;
        this.remove(victim);
      }
      if (!slot) {
        if (item.size > largeFile)
          for (const other of idle)
            if (other.size > largeFile) this.remove(other);
        slot = {
          key: item.key,
          size: item.size,
          models: [],
          worker: new Worker(new URL('./engine.mjs', import.meta.url)),
          busy: false,
          last: 0,
        };
        this.slots.push(slot);
      }
      this.queue.splice(this.queue.indexOf(item), 1);
      this.start(slot, item);
    }
  }
  private start(slot: Slot, item: Item) {
    const { worker } = slot;
    slot.busy = true;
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
      } else if ('models' in message) {
        // A bad request leaves the thread's projects as they were.
        slot.models = message.models;
        const { error, bytes } = message;
        if (error !== undefined) finish(new Error(error), undefined, true);
        else finish(bytes ? undefined : new NotOpen(), bytes, true);
      } else finish(new Error(message.error));
    };
    const finish = (error?: Error, bytes?: Uint8Array, keep = false) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      worker.off('message', receive).off('error', onError).off('exit', onExit);
      slot.busy = false;
      slot.last = Date.now();
      if (error || !bytes) {
        if (!keep) this.remove(slot);
        item.reject(error ?? new Error('No result'));
      } else item.resolve(bytes);
      this.pump();
    };
    worker.on('message', receive).once('error', onError).once('exit', onExit);
    let { task } = item;
    if (item.text && task.kind === 'calculate' && !opened(slot, item))
      task = { ...task, project: item.text() };
    const start = (directory?: Uint8Array) => {
      if (!finished) worker.postMessage({ task, size: item.size, directory });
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
