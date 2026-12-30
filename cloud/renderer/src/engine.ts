import { parentPort } from 'node:worker_threads';
import type { Reply, Work } from './pool';
import { Models } from './models';
import { createCanvas, ImageData, Path2D } from '@napi-rs/canvas';
import { PdfiumDocument } from '../../../src/pdf/pdfium-document';
import { openFile } from '../../../src/pdf/random-file';
import { paintOverlay } from '../../../src/components/canvas/overlay';
import { frame } from '../../../src/cloud/jobs';
import { calculate } from '../../../src/cloud/calculate';
import { labelSurvey } from '../../../src/cloud/survey';
import { fitJpeg } from '../../../src/cloud/jpeg';
import { renderModel } from '../../../src/cloud/model-image';

Object.assign(globalThis, { Path2D });
if (!parentPort) throw new Error('Expected a PDF worker thread');
const port = parentPort;
let document: PdfiumDocument | undefined;
let directory: Uint8Array | undefined;
const idle = () => {};
async function open(size: number) {
  if (document) return document;
  if (!Number.isSafeInteger(size) || size <= 0)
    throw new Error('Missing source PDF');
  document = await PdfiumDocument.open(
    {
      openFile: (runtime) =>
        openFile(
          runtime,
          (range) => {
            port.postMessage({ range });
          },
          size,
          directory,
        ),
    },
    idle,
    idle,
    idle,
  );
  return document;
}
const models = new Models();
async function report(work: Extract<Work, { kind: 'calculate' }>) {
  const model = models.open(work);
  if (!model) return;
  const task = { ...work, project: model.project };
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
async function perform(task: Work, size: number) {
  if (task.kind === 'calculate') return report(task);
  if (task.kind === 'hold') {
    await models.hold(task.model, task.lines);
    return new Uint8Array();
  }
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
  const { width, height } = task.survey ?? frame(bounds, dimension);
  if (width < 1 || height < 1 || width > 4097 || height > 4097)
    throw new Error('Invalid crop');
  const scale = dimension / Math.max(bounds.width, bounds.height);
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (task.survey) labelSurvey(ctx, task.survey);
  if (task.mode !== 'takeoff') {
    const tiles = task.survey?.tiles ?? [
      { sheet, bounds, dimension, left: 0, top: 0 },
    ];
    for (const tile of tiles) {
      const ratio =
        tile.dimension / Math.max(tile.bounds.width, tile.bounds.height);
      const pixels = await (
        await open(size)
      ).pixels(tile.sheet, tile.bounds, ratio, idle, (p) => p);
      ctx.putImageData(
        new ImageData(pixels.rgba, pixels.width, pixels.height),
        tile.left,
        tile.top,
      );
    }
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
  const quality = task.jpegQuality;
  if (quality === undefined) return canvas.encode('png');
  return fitJpeg(canvas, task.maxImageBytes, (w, h) => {
    if (w === width && h === height) return canvas.encode('jpeg', quality);
    const scaled = createCanvas(w, h);
    const target = scaled.getContext('2d');
    target.imageSmoothingQuality = 'high';
    target.drawImage(canvas, 0, 0, w, h);
    return scaled.encode('jpeg', quality);
  });
}
port.on(
  'message',
  (message: { task: Work; size: number; directory?: Uint8Array }) => {
    if (!document && message.directory) directory = message.directory;
    void perform(message.task, message.size).then(
      (data) => {
        if (!data) {
          port.postMessage({ models: models.ids } satisfies Reply);
          return;
        }
        const bytes = Uint8Array.from(data);
        port.postMessage({ bytes, models: models.ids }, [bytes.buffer]);
      },
      (error: unknown) => {
        port.postMessage({
          error: error instanceof Error ? error.message : 'Renderer error',
          ...(message.task.kind === 'calculate' ? { models: models.ids } : {}),
        });
      },
    );
  },
);
