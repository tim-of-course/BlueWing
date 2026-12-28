import { calculate } from './calculate';
import { ProjectSession } from '../core/session';
import { renderModel } from './model-image';
import type { Project } from '../core/types';
import type { ModelTask } from './jobs';

export interface ModelRequest {
  task: Omit<ModelTask, 'project'>;
  /** Omitted when this worker already holds the exact project. */
  project?: string;
}
let project: Project | undefined;
let model: { takeoffId: string; session: ProjectSession } | undefined;

async function perform({ task: request, project: text }: ModelRequest) {
  const { takeoffId } = request;
  if (text !== undefined) {
    // Release the old calculation first. The new one needs memory of its own.
    model = undefined;
    project = JSON.parse(text) as Project;
  }
  if (!project) throw new Error('Missing project');
  if (model?.takeoffId !== takeoffId) {
    model = undefined;
    model = { takeoffId, session: new ProjectSession(project) };
  }
  const { session } = model;
  const task: ModelTask = { ...request, project };
  if (!task.render) {
    postMessage({ result: await calculate(task, session) });
    return;
  }
  const image = await renderModel(
    task,
    session,
    task.render,
    async (pixels, width, height) => {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Unable to draw model');
      ctx.putImageData(new ImageData(pixels, width, height), 0, 0);
      return new Uint8Array(
        await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer(),
      );
    },
  );
  postMessage({ image }, { transfer: [image.buffer] });
}

globalThis.onmessage = (event: MessageEvent<ModelRequest>) => {
  void perform(event.data).catch(() => {
    postMessage({ error: true });
  });
};
