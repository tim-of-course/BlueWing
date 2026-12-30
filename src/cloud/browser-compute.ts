import { paintOverlay } from '../components/canvas/overlay';
import type { PdfDocuments } from '../pdf/documents';
import {
  frame,
  type ComputeTask,
  type DeviceRequest,
  type ModelTask,
  type ReuseRequest,
} from './jobs';
import { labelSurvey } from './survey';
import { fitJpeg } from './jpeg';
import type { ModelRequest } from './model-worker';

function bytes(data: unknown) {
  return new TextEncoder().encode(JSON.stringify(data));
}

/** A project's exact text can stand in for the project. */
type SerializedModelTask = Omit<ModelTask, 'project'> & { project: string };

// The next page of an estimate usually follows within seconds. Keep one worker
// with its latest calculation. A job takes the worker out while it runs, and
// only a finished job returns it, so a reply can never reach another job.
interface Calculator {
  worker: Worker;
  project: string;
}
let spare: Calculator | undefined;
let expiry: ReturnType<typeof setTimeout> | undefined;
let closings = 0;

function discard() {
  clearTimeout(expiry);
  spare?.worker.terminate();
  spare = undefined;
}
/** Also stops a running job from keeping the closed project's worker. */
export function closeCalculator() {
  closings++;
  discard();
}

async function calculate(
  { project, ...task }: ModelTask | SerializedModelTask,
  signal: AbortSignal,
) {
  const opened = closings;
  // Compare the content itself. Every draft restarts its revisions at zero.
  const text = typeof project === 'string' ? project : JSON.stringify(project);
  const { worker, project: held } = spare ?? {
    worker: new Worker(new URL('./model-worker.ts', import.meta.url), {
      type: 'module',
    }),
    project: undefined,
  };
  spare = undefined;
  clearTimeout(expiry);
  let fail = () => {};
  try {
    const output = await new Promise<Uint8Array<ArrayBuffer>>(
      (resolve, reject) => {
        fail = () => {
          reject(new Error('Calculation unavailable'));
        };
        worker.onmessage = (
          e: MessageEvent<{
            result?: unknown;
            error?: boolean;
            image?: Uint8Array<ArrayBuffer>;
          }>,
        ) => {
          if (e.data.error) fail();
          else if (e.data.image) resolve(e.data.image);
          else resolve(bytes(e.data.result));
        };
        worker.onerror = fail;
        signal.addEventListener('abort', fail, { once: true });
        worker.postMessage({
          task,
          ...(held === text ? {} : { project: text }),
        } satisfies ModelRequest);
      },
    );
    if (opened === closings) {
      discard();
      spare = { worker, project: text };
      expiry = setTimeout(discard, 60_000);
    } else worker.terminate();
    return output;
  } catch (error) {
    worker.terminate();
    throw error;
  } finally {
    signal.removeEventListener('abort', fail);
  }
}

export async function execute(
  pdf: PdfDocuments,
  task: ComputeTask | SerializedModelTask,
  signal: AbortSignal,
) {
  if (task.kind === 'calculate') return calculate(task, signal);
  const { sheet, bounds, dimension } = task;
  const read = <T>(id: string, job: () => Promise<T>) => {
    signal.throwIfAborted();
    return pdf.outlast(id, job);
  };
  if (task.kind === 'lines') {
    const { probe } = task;
    if (!probe) throw new Error('Missing vector query');
    return bytes(
      await read(sheet.assetId, () =>
        pdf.lines(
          sheet,
          { ...probe, ...(task.includeText ? { includeText: true } : {}) },
          signal,
        ),
      ),
    );
  }
  if (task.kind === 'text') {
    const { needle } = task;
    if (needle)
      return bytes(
        await read(sheet.assetId, () => pdf.find(sheet, needle, signal)),
      );
    const text = await read(sheet.assetId, () =>
      pdf.text(sheet, signal, task.titleBlock ? undefined : bounds),
    );
    return bytes({ ...text, status: text.text ? 'text' : 'no-text' });
  }
  const { width, height } = task.survey ?? frame(bounds, dimension);
  if (width < 1 || height < 1 || width > 3073 || height > 3073)
    throw new Error('Invalid dimensions');
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  if (task.survey) labelSurvey(ctx, task.survey);
  if (task.mode !== 'takeoff') {
    const tiles = task.survey?.tiles ?? [
      { sheet, bounds, dimension, left: 0, top: 0 },
    ];
    for (const tile of tiles) {
      const image = await read(tile.sheet.assetId, () =>
        pdf.renderPixels(tile.sheet, tile.bounds, tile.dimension, signal),
      );
      try {
        ctx.drawImage(image.bitmap, tile.left, tile.top);
      } finally {
        image.bitmap.close();
      }
    }
  } else {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
  }
  if (task.overlay) {
    const scale = dimension / Math.max(bounds.width, bounds.height);
    ctx.scale(scale, scale);
    ctx.translate(-bounds.x, -bounds.y);
    paintOverlay(ctx, task.overlay, scale);
  }
  const encode = async (w: number, h: number) => {
    signal.throwIfAborted();
    const target =
      w === width && h === height ? canvas : document.createElement('canvas');
    if (target !== canvas) {
      target.width = w;
      target.height = h;
      const scaled = target.getContext('2d');
      if (!scaled) throw new Error('Canvas unavailable');
      scaled.imageSmoothingQuality = 'high';
      scaled.drawImage(canvas, 0, 0, w, h);
    }
    const blob = await new Promise<Blob>((resolve, reject) => {
      target.toBlob(
        (value) => {
          if (value) resolve(value);
          else reject(new Error('Encoding failed'));
        },
        task.jpegQuality === undefined ? 'image/png' : 'image/jpeg',
        (task.jpegQuality ?? 85) / 100,
      );
    });
    return new Uint8Array(await blob.arrayBuffer());
  };
  return task.jpegQuality === undefined
    ? encode(width, height)
    : fitJpeg(canvas, task.maxImageBytes, encode);
}
export type SerializedRequest = Pick<DeviceRequest, 'kind' | 'jobId'> & {
  job: ReuseRequest['job'] & { task: SerializedModelTask };
};
export async function assist(
  pdf: PdfDocuments,
  projectId: string,
  socket: WebSocket,
  request: DeviceRequest | SerializedRequest,
) {
  const { jobId, job } = request;
  const abort = new AbortController();
  // The project's room waits a little longer than this.
  const timeout = setTimeout(
    () => {
      abort.abort();
    },
    'large' in job ? 9500 : 2150,
  );
  const stop = () => {
    abort.abort();
  };
  socket.addEventListener('close', stop, { once: true });
  try {
    if (job.projectId === projectId && document.visibilityState === 'visible') {
      const output = await execute(pdf, job.task, abort.signal);
      if (
        output.byteLength <= 8_000_000 &&
        !abort.signal.aborted &&
        socket.readyState === WebSocket.OPEN
      ) {
        socket.send(new Blob([jobId, output]));
        return;
      }
    }
  } catch {
    /* The cloud is the fallback for unsupported jobs and sleeping tabs. */
  } finally {
    socket.removeEventListener('close', stop);
    clearTimeout(timeout);
  }
  if (socket.readyState === WebSocket.OPEN) socket.send(jobId);
}
