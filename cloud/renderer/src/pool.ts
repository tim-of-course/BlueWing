import { createHash } from 'node:crypto';
import { provide, type Range } from '../../../src/pdf/random-file';
import { Worker } from 'node:worker_threads';
import { SourceReads } from './reads';
import { smallFile } from '../../../src/pdf/seek-index';
import type {
  ComputeTask,
  ModelTask,
  SheetTask,
} from '../../../src/cloud/jobs';

export type Read = (begin: number, end: number) => Promise<Uint8Array>;
export type Work =
  SheetTask | (Omit<ModelTask, 'project'> & { project: string; model: string });
interface Item {
  key: string;
  size: number;
  task: Work;
  read: Read;
  directory: (() => Promise<Uint8Array>) | undefined;
  resolve: (bytes: Uint8Array) => void;
  reject: (e: Error) => void;
  queuedAt: number;
}
interface Slot {
  worker: Worker;
  key: string;
  models: string[];
  busy: boolean;
  last: number;
}
export type Reply =
  | { range: Range }
  | { bytes: Uint8Array; models: string[] }
  | { error: string };

export class ModelMiss extends Error {}

// A saturated pool can recover without changing the drawing or the crop.
export class RendererBusy extends Error {}

export class Pool {
  private readonly reads = new SourceReads();
  private slots: Slot[] = [];
  private queue: Item[] = [];
  constructor(private readonly capacity: number) {}
  has(model: string) {
    return this.slots.some((s) => s.models.includes(model));
  }
  run(
    key: string,
    size: number,
    task: ComputeTask | Work,
    read: Read,
    directory?: () => Promise<Uint8Array>,
  ) {
    if (this.queue.length >= 48)
      return Promise.reject<Uint8Array>(
        new RendererBusy('Renderer is busy. Retry shortly.'),
      );
    return new Promise<Uint8Array>((resolve, reject) => {
      // Hash the exact snapshot sent to the thread. Equal revisions can be different drafts.
      let work: Work;
      if (task.kind === 'calculate' && !('model' in task)) {
        const project = JSON.stringify(task.project);
        const model = createHash('sha256')
          .update(JSON.stringify(task.takeoffId))
          .update(project)
          .digest('hex');
        work = { ...task, project, model };
      } else work = task;
      this.queue.push({
        key,
        size,
        task: work,
        read,
        directory,
        resolve,
        reject,
        queuedAt: Date.now(),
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
      const oldest = this.queue[0];
      if (!oldest) return;
      const age = Date.now() - oldest.queuedAt;
      if (age > 45_000) {
        this.queue.shift();
        oldest.reject(
          new RendererBusy('Renderer queue expired. Retry shortly.'),
        );
        continue;
      }
      const idle = this.slots.filter((s) => !s.busy);
      if (!idle.length && this.slots.length >= this.capacity) return;
      const warm = ({ task, key }: Item) =>
        idle.find((s) =>
          task.kind === 'calculate'
            ? s.models.includes(task.model)
            : s.key === key,
        );
      // Give the next free thread to the oldest request after ten seconds.
      // A reference can only run on its owner. Let unrelated work use
      // idle slots while that thread is busy. Recheck after every eviction.
      const runnable = ({ task }: Item) =>
        task.kind !== 'calculate' ||
        task.project ||
        !this.has(task.model) ||
        idle.some((s) => s.models.includes(task.model));
      const item =
        (age < 10_000 && this.queue.find(warm)) || this.queue.find(runnable);
      if (!item) return;
      let slot = warm(item);
      if (!slot && item.task.kind === 'calculate' && !item.task.project) {
        this.queue.splice(this.queue.indexOf(item), 1);
        item.reject(new ModelMiss());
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
        slot = {
          key: item.key,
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
        const { begin, end } = range;
        void this.reads
          .get(
            `${item.key}:${String(begin)}:${String(end)}`,
            () => item.read(begin, end),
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
        item.reject(error ?? new Error('No result'));
      } else item.resolve(bytes);
      this.pump();
    };
    worker.on('message', receive).once('error', onError).once('exit', onExit);
    const start = (directory?: Uint8Array) => {
      if (!finished)
        worker.postMessage({ task: item.task, size: item.size, directory });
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
