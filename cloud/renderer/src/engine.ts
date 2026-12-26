import { parentPort } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { ProjectSession } from '../../../src/core/session';
import { createCanvas, ImageData, Path2D } from '@napi-rs/canvas';
import { PdfiumDocument } from '../../../src/pdf/pdfium-document';
import type { PdfiumSource } from '../../../src/pdf/pdfium-source';
import { paintOverlay } from '../../../src/components/canvas/overlay';
import {
  frame,
  type ComputeTask,
  type ModelTask,
} from '../../../src/cloud/jobs';
import { calculate } from '../../../src/cloud/calculate';
import { renderModel } from '../../../src/cloud/model-image';

Object.assign(globalThis, { Path2D });
if (!parentPort) throw new Error('Expected a PDF worker thread');
const port = parentPort;
let document: PdfiumDocument | undefined;
let source: PdfiumSource | undefined;
let pending: ((bytes: Uint8Array) => void) | undefined;
const blockSize = 4 * 1024 * 1024;
const blocks = new Map<number, Uint8Array>();
const idle = () => {};
function request(begin: number, end: number) {
  if (pending) throw new Error('Unexpected concurrent range request');
  return new Promise<Uint8Array>((resolve) => {
    pending = resolve;
    port.postMessage({ range: { begin, end } });
  });
}
async function read(begin: number, end: number, size: number) {
  const start = Math.floor(begin / blockSize) * blockSize;
  if (end > start + blockSize) {
    const result = new Uint8Array(end - begin);
    result.set(await read(begin, start + blockSize, size));
    result.set(
      await read(start + blockSize, end, size),
      start + blockSize - begin,
    );
    return result;
  }
  let block = blocks.get(start);
  if (!block) {
    block = await request(start, Math.min(start + blockSize, size));
    if (blocks.size >= 8) blocks.delete(blocks.keys().next().value ?? 0);
    blocks.set(start, block);
  }
  return block.subarray(begin - start, end - start);
}
async function open(size: number) {
  if (document) return document;
  if (!Number.isSafeInteger(size) || size <= 0)
    throw new Error('Missing source PDF');
  const input =
    size <= blockSize ? { bytes: await request(0, size) } : { length: size };
  document = await PdfiumDocument.open(
    input,
    (rangeId, begin, end) => {
      void read(begin, end, size).then(
        (bytes) => source?.receive({ type: 'range-result', rangeId, bytes }),
        () =>
          source?.receive({
            type: 'range-result',
            rangeId,
            error: 'PDF range failed',
          }),
      );
    },
    (s) => {
      source = s;
    },
    idle,
  );
  return document;
}
// Model pages, totals and diagnostics reuse the same immutable calculation.
// Project ID and revision alone cannot distinguish parallel draft workspaces.
let model: { key: string; session: ProjectSession } | undefined;
async function report(task: ModelTask) {
  const key = createHash('sha256')
    .update(JSON.stringify([task.takeoffId, task.project]))
    .digest('hex');
  if (!model || model.key !== key) {
    model = undefined;
    model = { key, session: new ProjectSession(task.project) };
  }
  if (task.render)
    return renderModel(
      task,
      model.session,
      task.render,
      (pixels, width, height) => {
        const canvas = createCanvas(width, height);
        canvas
          .getContext('2d')
          .putImageData(new ImageData(pixels, width, height), 0, 0);
        return canvas.encode('png');
      },
    );
  return Buffer.from(JSON.stringify(await calculate(task, model.session)));
}
async function perform(task: ComputeTask, size: number) {
  if (task.kind === 'calculate') return report(task);
  const { sheet, bounds, dimension } = task;
  if (task.kind === 'lines') {
    if (!task.probe) throw new Error('Missing vector query');
    const pdf = await open(size);
    const lines = await pdf.lines(
      sheet,
      { ...task.probe, ...(task.includeText ? { includeText: true } : {}) },
      idle,
    );
    return Buffer.from(JSON.stringify(lines));
  }
  if (task.kind === 'text') {
    if (task.needle)
      return Buffer.from(
        JSON.stringify(await (await open(size)).find(sheet, task.needle, idle)),
      );
    const value = await (
      await open(size)
    ).text(sheet, idle, bounds, task.titleBlock ? 1500 : 12000);
    return Buffer.from(
      JSON.stringify({ ...value, status: value.text ? 'text' : 'no-text' }),
    );
  }
  const { width, height } = frame(bounds, dimension);
  if (width < 1 || height < 1 || width > 4097 || height > 4097)
    throw new Error('Invalid crop');
  const scale = dimension / Math.max(bounds.width, bounds.height);
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (task.mode !== 'takeoff') {
    const pixels = await (
      await open(size)
    ).pixels(sheet, bounds, scale, idle, (p) => p);
    ctx.putImageData(new ImageData(pixels.rgba, width, height), 0, 0);
  } else {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
  }
  if (task.overlay) {
    ctx.scale(scale, scale);
    ctx.translate(-bounds.x, -bounds.y);
    paintOverlay(
      ctx as unknown as CanvasRenderingContext2D,
      task.overlay,
      scale,
    );
  }
  return canvas.encode('png');
}
port.on(
  'message',
  (message: { bytes: Uint8Array } | { task: ComputeTask; size: number }) => {
    if ('bytes' in message) {
      const resolve = pending;
      pending = undefined;
      resolve?.(message.bytes);
      return;
    }
    void perform(message.task, message.size).then(
      (data) => {
        const bytes = Uint8Array.from(data);
        port.postMessage({ bytes }, [bytes.buffer]);
      },
      (error: unknown) => {
        port.postMessage({
          error: error instanceof Error ? error.message : 'Renderer error',
        });
      },
    );
  },
);
