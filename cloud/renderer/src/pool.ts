import { provide, type Range } from '../../../src/pdf/random-file';
import { Worker } from 'node:worker_threads';
import { SourceReads } from './reads';
import { smallFile } from '../../../src/pdf/seek-index';
import type { ComputeTask } from '../../../src/cloud/jobs';

export type Read = (begin: number, end: number) => Promise<Uint8Array>;
/** The whole head, or a range of the separately stored page entries. */
export type ReadDirectory = (
  begin?: number,
  end?: number,
) => Promise<Uint8Array>;
interface Item {
  key: string;
  size: number;
  task: ComputeTask;
  read: Read;
  directory: ReadDirectory | undefined;
  resolve: (bytes: Uint8Array) => void;
  reject: (e: Error) => void;
  queuedAt: number;
}
interface Slot {
  worker: Worker;
  key: string;
  size: number;
  busy: boolean;
  last: number;
}
export type Reply =
  { range: Range } | { bytes: Uint8Array } | { error: string };

// A saturated pool can recover without changing the drawing or the crop.
export class RendererBusy extends Error {}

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
    return new Promise<Uint8Array>((resolve, reject) => {
      this.queue.push({
        key,
        size,
        task,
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
      const i = this.queue.findIndex((item) => {
        if (
          item.size > 128 * 1024 * 1024 &&
          this.slots.some((s) => s.busy && s.size > 128 * 1024 * 1024)
        )
          return false;
        return true;
      });
      if (i < 0) return;
      const item = this.queue[i];
      if (!item) return;
      if (Date.now() - item.queuedAt > 45_000) {
        this.queue.splice(i, 1);
        item.reject(new RendererBusy('Renderer queue expired. Retry shortly.'));
        continue;
      }
      let slot = this.slots.find((s) => !s.busy && s.key === item.key);
      // PDFium keeps a bounded range cache even on very large plans.
      // Zero-byte jobs never open a source. They can borrow any idle thread
      // without disturbing its current page, ranges or vector index.
      if (!slot && item.size === 0 && this.slots.length >= this.capacity)
        slot = this.slots.find((s) => !s.busy);
      if (!slot && this.slots.length >= this.capacity) {
        const victim = this.slots
          .filter((s) => !s.busy)
          .sort((a, b) => a.last - b.last)[0];
        if (!victim) return;
        this.remove(victim);
      }
      if (!slot) {
        if (item.size > 128 * 1024 * 1024)
          for (const other of this.slots)
            if (!other.busy && other.size > 128 * 1024 * 1024)
              this.remove(other);
        slot = {
          key: item.key,
          size: item.size,
          worker: new Worker(new URL('./engine.mjs', import.meta.url)),
          busy: false,
          last: 0,
        };
        this.slots.push(slot);
      }
      this.queue.splice(i, 1);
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
      } else if ('error' in message) finish(new Error(message.error));
      else finish(undefined, message.bytes);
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
