import { calculate } from './calculate';
import { ProjectSession } from '../core/session';
import { renderModel } from './model-image';
import type { ModelTask } from './jobs';

globalThis.onmessage = (event: MessageEvent<ModelTask>) => {
  const task = event.data;
  if (task.render) {
    void renderModel(
      task,
      new ProjectSession(task.project),
      task.render,
      async (pixels, width, height) => {
        const canvas = new OffscreenCanvas(width, height);
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Unable to draw model');
        ctx.putImageData(new ImageData(pixels, width, height), 0, 0);
        return new Uint8Array(
          await (
            await canvas.convertToBlob({ type: 'image/png' })
          ).arrayBuffer(),
        );
      },
    ).then(
      (image) => {
        postMessage({ image }, { transfer: [image.buffer] });
      },
      () => {
        postMessage({ error: true });
      },
    );
    return;
  }
  void calculate(task).then(
    (result) => {
      postMessage({ result });
    },
    () => {
      postMessage({ error: true });
    },
  );
};
