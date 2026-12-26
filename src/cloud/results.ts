import { frame, type Job } from './jobs';
import type { JobSource } from './protocol';
import { readModelImage } from './model-packet';

export type OutputBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: 'image/png'; data: string };
export interface Prepared {
  version: 1;
  review?: Record<string, unknown>;
  jobs: Job[];
  deviceOnly: boolean;
  modelSync?: 'snapshot' | 'base' | 'changes' | 'current';
  workId?: string;
}
export interface Output {
  bytes: ArrayBuffer;
  source: JobSource;
  modelSync?: 'current' | 'snapshot';
}

export class OutputLimit extends Error {}
export function base64(bytes: ArrayBuffer) {
  const view = new Uint8Array(bytes) as Uint8Array & {
    toBase64?: () => string;
  };
  if (view.toBase64) return view.toBase64();
  let encoded = '';
  for (let i = 0; i < view.length; i += 24576)
    encoded += btoa(String.fromCharCode(...view.subarray(i, i + 24576)));
  return encoded;
}
function text(data: unknown): OutputBlock {
  const value = JSON.stringify(data);
  if (value.length > 100_000)
    throw new OutputLimit(
      'Result is too long. Use a smaller limit, narrower search or fewer commands.',
    );
  return { type: 'text', text: value };
}

/** Keep MCP output, including pixel transforms, identical across transports.
 * The loopback transport can supply pixels entirely on the caller's computer. */
export async function formatJobs(
  input: Prepared,
  execute: (job: Job) => Promise<Output>,
) {
  const { jobs, workId } = input;
  const content: OutputBlock[] = [];
  const hits = [];
  let total = 0;
  for (const job of jobs) {
    const { task, revision, takeoffId, projectId } = job;
    const { source, bytes, modelSync } = await execute(job);
    const meta = {
      projectId,
      takeoffId,
      revision,
      ...(workId ? { workId } : {}),
      source,
      ...(modelSync ? { modelSync } : {}),
      ...(input.modelSync ? { modelSync: input.modelSync } : {}),
    };
    if (task.kind === 'calculate' && task.render) {
      const { data, offset } = readModelImage(
        bytes,
        task.render.width,
        task.render.height,
      );
      if (bytes.byteLength > 8_000_000)
        throw new OutputLimit('Reduce the model image size.');
      content.push(text({ ...data, ...meta }), {
        type: 'image',
        mimeType: 'image/png',
        data: base64(bytes.slice(offset)),
      });
    } else if (task.kind === 'image') {
      total += bytes.byteLength;
      if (total > 8_000_000)
        throw new OutputLimit('Request smaller crops or fewer images.');
      content.push(
        text({
          ...meta,
          sheetId: task.sheet.id,
          mode: task.mode,
          sourceId: task.sheet.assetId,
          pageIndex: task.sheet.pageIndex,
          pdfToPage: task.sheet.pdfToPage ?? [
            1,
            0,
            0,
            -1,
            0,
            task.sheet.height,
          ],
          ...frame(task.bounds, task.dimension),
        }),
        { type: 'image', mimeType: 'image/png', data: base64(bytes) },
      );
    } else {
      const data: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (task.kind === 'lines') {
        content.push(
          text({
            ...meta,
            sheetId: task.sheet.id,
            ...job.inspection,
            feetPerUnit: task.sheet.calibration?.feetPerUnit ?? null,
            format:
              '[x1,y1,x2,y2] in page units. Source strokes may be hidden by clipping or later fills. Verify visually.',
            data,
          }),
        );
      } else if (task.kind === 'text' && task.titleBlock) {
        const { text: value, truncated } = data as {
          text: string;
          truncated: boolean;
        };
        hits.push({
          sheetId: task.sheet.id,
          source,
          region: task.bounds,
          text: value.slice(0, 1500),
          truncated: truncated || value.length > 1500,
        });
      } else if (task.kind === 'text' && task.needle) {
        const { hasText, more, matches } = data as Record<string, unknown>;
        hits.push({ sheetId: task.sheet.id, source, hasText, more, matches });
      } else content.push(text({ ...meta, ...input.review, data }));
    }
  }
  const first = jobs[0];
  if (
    first?.task.kind === 'text' &&
    (first.task.needle || first.task.titleBlock)
  ) {
    content.push(
      text({
        projectId: first.projectId,
        revision: first.revision,
        workId,
        needle: first.task.needle,
        sheets: hits,
      }),
    );
  }
  return { content };
}
