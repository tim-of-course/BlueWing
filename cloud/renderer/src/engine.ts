import { parentPort } from 'node:worker_threads';
import type { Work } from './pool';
import { Models } from './models';
import { encodePng } from './png';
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
const decodedImages = 64 * 1024 * 1024;
let opened: string | undefined;
const idle = () => {};
async function open(key: string, size: number, directory?: Uint8Array) {
  if (document && opened === key) return document;
  // The pool sends another PDF only when it may share this PDFium runtime.
  const warm = document?.close();
  document = undefined;
  if (warm) models = new Models();
  if (!Number.isSafeInteger(size) || size <= 0)
    throw new Error('Missing source PDF');
  document = await PdfiumDocument.open(
    {
      openFile: (runtime) =>
        openFile(
          runtime,
          (range) => {
            port.postMessage({ range, key });
          },
          size,
          directory,
        ),
    },
    idle,
    idle,
    idle,
    undefined,
    warm,
  );
  // PDFium keeps decoded images under everything a decode depends on, so crops
  // of a scan reuse one and get the same pixels. A failed source read ends this
  // thread, so a damaged decode is never reused.
  document.runtime.fn.EPDF_SetDecodedImageBudget(decodedImages);
  opened = key;
  return document;
}
let models = new Models();
async function report(work: Extract<Work, { kind: 'calculate' }>) {
  const model = models.open(work);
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
async function perform(task: Work, source: () => Promise<PdfiumDocument>) {
  if (task.kind === 'calculate') return report(task);
  const { sheet, bounds, dimension } = task;
  if (task.kind === 'lines') {
    if (!task.probe) throw new Error('Missing vector query');
    const pdf = await source();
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
        JSON.stringify(await (await source()).find(sheet, task.needle, idle)),
      );
    const value = await (
      await source()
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
        await source()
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
  if (quality === undefined) {
    // Skia can still fit the odd photograph under the result limit.
    return (await encodePng(canvas, 8_000_000)) ?? canvas.encode('png');
  }
  return fitJpeg(canvas, task.maxImageBytes, (w, h) => {
    if (w === width && h === height) return canvas.encode('jpeg', quality);
    const scaled = createCanvas(w, h);
    const target = scaled.getContext('2d');
    target.imageSmoothingQuality = 'high';
    target.drawImage(canvas, 0, 0, w, h);
    return scaled.encode('jpeg', quality);
  });
}
interface Message {
  task: Work;
  key: string;
  size: number;
  directory?: Uint8Array;
}
port.on('message', ({ task, key, size, directory }: Message) => {
  void perform(task, () => open(key, size, directory)).then(
    (data) => {
      const bytes = Uint8Array.from(data);
      const sound = document?.intact ?? true;
      port.postMessage({ bytes, models: models.ids, sound }, [bytes.buffer]);
    },
    (error: unknown) => {
      port.postMessage({
        error: error instanceof Error ? error.message : 'Renderer error',
      });
    },
  );
});
