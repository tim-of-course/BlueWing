import {
  PAGE_PREVIEW_DIMENSION,
  PAGE_RENDERER_VERSION,
} from '../../src/pdf/image-resolution';
import { maxPreview } from '../../src/cloud/protocol';
import { smallFile } from '../../src/pdf/seek-index';
import { checkWriter } from './access';
import { bytes, json, requireThat, type Actor } from './common';
import type { Env } from './env';

const maxPages = 1000;

/** A complete PNG with the preview's long edge. Browsers check the exact page
 * proportions before display and fall back to the PDF on any mismatch. */
export function validPreview(data: ArrayBuffer) {
  const view = new DataView(data);
  return (
    data.byteLength >= 57 &&
    view.getUint32(0) === 0x89504e47 &&
    view.getUint32(4) === 0x0d0a1a0a &&
    view.getUint32(8) === 13 &&
    view.getUint32(12) === 0x49484452 &&
    Math.min(view.getUint32(16), view.getUint32(20)) > 0 &&
    Math.max(view.getUint32(16), view.getUint32(20)) ===
      PAGE_PREVIEW_DIMENSION &&
    view.getUint32(data.byteLength - 8) === 0x49454e44
  );
}

/** Placeholders for the web editor, stored beside the immutable original they
 * were rendered from. Agents, exports and cloud renders read only the PDF. */
export async function previewApi(
  env: Env,
  actor: Actor,
  project: string,
  original: { key: string; bytes: number; copied: boolean },
  page: string | undefined,
  request: Request,
) {
  requireThat(
    actor.kind === 'session',
    403,
    'Previews are for the web editor.',
  );
  requireThat(
    new URL(request.url).searchParams.get('renderer') === PAGE_RENDERER_VERSION,
    404,
    'No previews for this renderer',
  );
  // A small PDF loads as fast as its previews would.
  const small = original.bytes <= smallFile;
  // A copy shows its source project's previews but never writes there.
  const limit = small || original.copied ? 0 : maxPages;
  const prefix = `${original.key}.preview/${PAGE_RENDERER_VERSION}/`;
  if (page === undefined) {
    requireThat(request.method === 'GET', 405, 'Choose a page');
    const pages: number[] = [];
    if (small) return json({ pages, limit });
    let cursor: string | undefined;
    do {
      const list = await env.FILES.list({
        prefix,
        ...(cursor ? { cursor } : {}),
      });
      for (const { key } of list.objects)
        pages.push(Number(key.slice(prefix.length)));
      cursor = list.truncated ? list.cursor : undefined;
    } while (cursor);
    return json({ pages, limit });
  }
  const key = prefix + String(Number(page));
  if (request.method === 'PUT') {
    // Published projects only, so a cancelled import never has previews.
    await checkWriter(env, actor, project);
    requireThat(Number(page) < limit, 403, 'This preview cannot be stored');
    bytes(request, maxPreview);
    const data = await request.arrayBuffer();
    requireThat(validPreview(data), 400, 'Invalid page preview');
    await env.FILES.put(key, data, {
      httpMetadata: { contentType: 'image/png' },
    });
    return json({ ok: true }, 201);
  }
  requireThat(request.method === 'GET', 405, 'Previews can be read or added');
  const file = await env.FILES.get(key);
  requireThat(file, 404, 'Preview not found');
  return new Response(file.body, {
    headers: {
      'content-type': 'image/png',
      'cache-control': 'private, no-store',
      'content-length': String(file.size),
      'x-content-type-options': 'nosniff',
      etag: file.httpEtag,
    },
  });
}
