import { frame, type Job, type ReuseRequest } from './jobs';
import { surveyMetadata } from './survey';
import type { JobSource } from './protocol';
import { readModelImage } from './model-packet';
import type { PageText } from '../pdf/page-text';
import { jpegSize, validJpeg } from './jpeg';

export type OutputBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: 'image/png' | 'image/jpeg'; data: string };
export interface Prepared {
  version: 1;
  /** A committed work assignment precedes this optional local inspection. */
  claimFirst?: boolean;
  search?: { terms: string[]; matchAll: boolean };
  review?: Record<string, unknown>;
  jobs: Job[];
  deviceOnly: boolean;
  modelSync?: 'snapshot' | 'base' | 'changes' | 'current';
  workId?: string;
}
export interface Output {
  bytes: ArrayBuffer;
  source: JobSource;
  modelSync?: Prepared['modelSync'];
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

const compact = (value: string) => value.replace(/\s+/gu, ' ').trim();

/** Search terms are intentionally separate from the page jobs. Cold readers
 * share an extraction and later searches can use cached text. Only matches
 * and coverage warnings are sent into the model context. */
function summarizeSearch(query: NonNullable<Prepared['search']>) {
  const terms = [...new Set(query.terms.map((s) => compact(s).toLowerCase()))];
  const matches: unknown[] = [];
  const review: unknown[] = [];
  const sources: Partial<Record<JobSource, number>> = {};
  return {
    collect(
      sheet: { id: string; name: string },
      source: JobSource,
      raw: unknown,
    ) {
      const data = raw as { text: string; truncated: boolean };
      const body = compact(data.text);
      const lower = body.toLowerCase();
      const name = compact(sheet.name).toLowerCase();
      sources[source] = (sources[source] ?? 0) + 1;
      if (!body || data.truncated)
        review.push({
          sheetId: sheet.id,
          reason: body ? 'truncated' : 'no readable text',
        });
      let at = Infinity;
      const found = terms.filter((term) => {
        const index = lower.indexOf(term);
        if (index >= 0) at = Math.min(at, index);
        return index >= 0 || name.includes(term);
      });
      if (!found.length || (query.matchAll && found.length < terms.length))
        return;
      const start = Math.max(at - 65, 0);
      matches.push({
        sheetId: sheet.id,
        name: sheet.name.slice(0, 160),
        terms: found,
        ...(Number.isFinite(at)
          ? { excerpt: body.slice(start, start + 180) }
          : { nameOnly: true }),
      });
    },
    finish(
      first: Job | ReuseRequest['job'],
      workId: string | undefined,
      checked: number,
    ) {
      const page = first.searchPage;
      if (!page) throw new Error('Missing search page');
      const after = page.offset + checked;
      return text({
        projectId: first.projectId,
        workId,
        revision: first.revision,
        ...page,
        checked,
        next: after < page.total ? after : null,
        sources,
        matches,
        review,
      });
    },
  };
}

/** Keep MCP output, including pixel transforms, identical across transports.
 * The loopback transport can supply pixels entirely on the caller's computer. */
export async function formatJobs<T extends Job | ReuseRequest['job']>(
  input: Omit<Prepared, 'jobs'> & { jobs: T[] },
  execute: (job: T) => Promise<Output>,
  cloud = false,
) {
  const { jobs, workId } = input;
  const search = input.search ? summarizeSearch(input.search) : undefined;
  const content: OutputBlock[] = [];
  const hits = [];
  let total = 0;
  // Bound pending images and emit the batch in request order. A cloud
  // search can overlap four small text jobs. Devices have two slots by default.
  const width =
    cloud && search
      ? 4
      : jobs.some((j) => j.task.kind === 'image' && j.task.dimension > 2048)
        ? 1
        : 2;
  for (let i = 0; i < jobs.length; i += width) {
    const batch = await Promise.all(
      jobs
        .slice(i, i + width)
        .map(async (job) => ({ job, output: await execute(job) })),
    );
    for (const { job, output } of batch) {
      const { task, revision, takeoffId, projectId } = job;
      const { source, bytes, modelSync } = output;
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
          throw new OutputLimit(
            'Request smaller crops, fewer images, or use jpegQuality for scans.',
          );
        const expected = task.survey ?? frame(task.bounds, task.dimension);
        const pixels =
          task.maxImageBytes === undefined ? undefined : jpegSize(bytes);
        if (
          task.maxImageBytes !== undefined &&
          (!pixels || !validJpeg(bytes, expected, task.maxImageBytes))
        )
          throw new OutputLimit(
            'Invalid JPEG size. Request a smaller crop or a larger maxImageBytes.',
          );
        content.push(
          text({
            ...meta,
            mode: task.mode,
            ...(pixels
              ? {
                  imageBytes: bytes.byteLength,
                  reduced:
                    pixels.width !== expected.width ||
                    pixels.height !== expected.height,
                }
              : {}),
            sourceId: task.sheet.assetId,
            ...(task.survey
              ? surveyMetadata(task.survey, pixels)
              : {
                  sheetId: task.sheet.id,
                  pageIndex: task.sheet.pageIndex,
                  pdfToPage: task.sheet.pdfToPage ?? [
                    1,
                    0,
                    0,
                    -1,
                    0,
                    task.sheet.height,
                  ],
                  ...frame(
                    task.bounds,
                    task.dimension,
                    pixels
                      ? {
                          sx: pixels.width / expected.width,
                          sy: pixels.height / expected.height,
                        }
                      : undefined,
                  ),
                  ...pixels,
                }),
          }),
          {
            type: 'image',
            mimeType:
              task.jpegQuality === undefined ? 'image/png' : 'image/jpeg',
            data: base64(bytes),
          },
        );
      } else {
        const data: unknown = JSON.parse(new TextDecoder().decode(bytes));
        if (search && task.kind === 'text') {
          search.collect(task.sheet, source, data);
        } else if (task.kind === 'lines') {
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
        } else {
          if (task.kind === 'text') delete (data as PageText).searchable;
          content.push(text({ ...meta, ...input.review, data }));
        }
      }
    }
  }
  const first = jobs[0];
  if (search && first) content.push(search.finish(first, workId, jobs.length));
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
