import { partSize } from '../../src/cloud/protocol';
import { pagesPerPart } from '../../src/pdf/seek-index';
import {
  directoryKey,
  finishIndex,
  indexedPart,
  pagesKey,
  selectBlocks,
} from './pdf-index';
import { previewApi } from './previews';
import {
  body,
  bytes,
  fields,
  hash,
  integer,
  json,
  objectKey,
  Problem,
  requireThat,
  requireWrite,
  str,
  type Actor,
} from './common';
import type { Env } from './env';

interface AssetRow {
  id: string;
  name: string;
  bytes: number;
  creator: string;
  ready: number;
  uploadId: string | null;
  sourceProject: string | null;
  sourceAsset: string | null;
  verifiedKey: string | null;
}
function findAsset(env: Env, project: string, asset: string) {
  return env.DIRECTORY.prepare(
    `SELECT id,name,bytes,creator,ready,upload_id AS uploadId,
       source_project_id AS sourceProject,source_asset_id AS sourceAsset,verified_key AS verifiedKey
     FROM assets WHERE project_id=? AND id=? AND (ready=1 OR created>unixepoch()-604800)`,
  )
    .bind(project, asset)
    .first<AssetRow>();
}
const maxPdf = 768 * 1024 * 1024;
const pdfHeaders = {
  contentType: 'application/pdf',
  contentDisposition: 'attachment',
};
function sourceKey(orgId: string, size: number, hashes: string) {
  return hash(JSON.stringify([orgId, size, partSize, hashes]));
}

async function start(
  env: Env,
  actor: Actor,
  project: string,
  asset: string,
  key: string,
  request: Request,
) {
  const input = await body(request, 16_384);
  const size = integer(input.bytes, 'PDF length', 5, maxPdf);
  const name = str(input.name, 'PDF name', 512);
  let lookup: string | undefined;
  if (env.SOURCE_REUSE === 'verified' && input.partHashes !== undefined) {
    const sums = input.partHashes;
    requireThat(
      typeof sums === 'string' &&
        sums.length === Math.ceil(size / partSize) * 64 &&
        /^[0-9a-f]+$/.test(sums),
      400,
      'Invalid PDF part hashes',
    );
    // Only a connection to every project can issue an upload link, so a digest
    // never reaches a file its sender could not already read.
    requireThat(
      actor.kind === 'session' || actor.upload,
      403,
      'Use the web editor or an upload link to import a PDF.',
    );
    lookup = await sourceKey(actor.orgId, size, sums);
    // A browser hint is only a lookup. Only a published, server-verified
    // original in the same organization can supply the bytes and key.
    const linked = await env.DIRECTORY.prepare(
      `INSERT OR IGNORE INTO assets(project_id,id,name,bytes,creator,ready,source_project_id,source_asset_id,verified_key)
       SELECT dest.id,?,?,a.bytes,?,1,a.project_id,a.id,a.verified_key
       FROM assets a JOIN projects src ON src.id=a.project_id
       JOIN projects dest ON dest.org_id=src.org_id
       WHERE dest.id=? AND dest.org_id=? AND (dest.ready=1 OR (dest.ready=0 AND dest.revision=-1 AND dest.creator=?))
       AND src.ready=1 AND a.ready=1 AND a.source_project_id IS NULL AND a.verified_key=? AND a.bytes=?
       LIMIT 1`,
    )
      .bind(asset, name, actor.id, project, actor.orgId, actor.id, lookup, size)
      .run();
    if (linked.meta.changes) return json({ ready: true, partSize }, 201);
  }
  // Reserve the bytes atomically, including unfinished uploads from other tabs.
  const result = await env.DIRECTORY.prepare(
    `INSERT OR IGNORE INTO assets(project_id,id,name,bytes,creator)
    SELECT ?,?,?,?,? FROM organizations o JOIN projects p ON p.org_id=o.id WHERE o.id=? AND p.id=?
    AND (p.ready=1 OR (p.ready=0 AND p.revision=-1 AND p.creator=?))
    AND o.storage_limit>=?+
    (SELECT COALESCE(sum(bytes),0) FROM stored_bytes WHERE org_id=o.id)`,
  )
    .bind(
      project,
      asset,
      name,
      size,
      actor.id,
      actor.orgId,
      project,
      actor.id,
      size,
    )
    .run();
  if (!result.meta.changes) {
    const row = await findAsset(env, project, asset);
    requireThat(row, 413, 'Organization storage limit would be exceeded');
    requireThat(
      (row.ready || row.creator === actor.id) &&
        row.bytes === size &&
        row.name === name &&
        (!lookup || !row.verifiedKey || lookup === row.verifiedKey),
      409,
      'Asset already exists',
    );
    requireThat(
      row.ready || row.uploadId,
      409,
      'Upload is still starting. Retry shortly.',
    );
    return json({ ready: !!row.ready, partSize });
  }
  try {
    const upload = await env.FILES.createMultipartUpload(key, {
      httpMetadata: pdfHeaders,
    });
    const started = await env.DIRECTORY.prepare(
      'UPDATE assets SET upload_id=? WHERE project_id=? AND id=?',
    )
      .bind(upload.uploadId, project, asset)
      .run();
    if (!started.meta.changes) {
      await upload.abort();
      throw new Problem(409, 'Upload cancelled.');
    }
    return json({ ready: false, partSize }, 201);
  } catch (error) {
    await env.DIRECTORY.prepare(
      'DELETE FROM assets WHERE project_id=? AND id=? AND ready=0',
    )
      .bind(project, asset)
      .run();
    throw error;
  }
}
async function download(
  env: Env,
  row: AssetRow,
  key: string,
  request: Request,
) {
  requireThat(row.ready, 404, 'PDF not found');
  const headers = new Headers({
    'content-type': 'application/pdf',
    'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(row.name)}`,
    'cache-control': 'private, no-store',
    'accept-ranges': 'bytes',
    'content-length': String(row.bytes),
    'x-content-type-options': 'nosniff',
  });
  if (request.method === 'HEAD') return new Response(null, { headers });
  let range: { offset: number; length: number } | undefined;
  const header = request.headers.get('range');
  if (header) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(header);
    const offset = Number(match?.[1]);
    const end = Math.min(row.bytes - 1, Number(match?.[2] || row.bytes - 1));
    requireThat(
      Number.isSafeInteger(offset) &&
        Number.isSafeInteger(end) &&
        end >= offset,
      416,
      'Invalid byte range',
    );
    range = { offset, length: end - offset + 1 };
    headers.set(
      'content-range',
      `bytes ${String(offset)}-${String(end)}/${String(row.bytes)}`,
    );
    headers.set('content-length', String(range.length));
  }
  const file = await env.FILES.get(key, range ? { range } : {});
  requireThat(file, 404, 'PDF not found');
  headers.set('etag', file.httpEtag);
  return new Response(file.body, { headers, status: range ? 206 : 200 });
}
export async function assetApi(
  env: Env,
  actor: Actor,
  project: string,
  asset: string,
  path: string,
  request: Request,
) {
  const key = objectKey(actor.orgId, project, asset);
  if (request.method !== 'GET' && request.method !== 'HEAD')
    requireWrite(actor);
  if (path === 'start' && request.method === 'POST')
    return start(env, actor, project, asset, key, request);
  const row = await findAsset(env, project, asset);
  requireThat(row, 404, 'PDF not found');
  const original = row.sourceProject
    ? objectKey(actor.orgId, row.sourceProject, row.sourceAsset ?? asset)
    : key;
  const preview = /^preview(?:-(\d+))?$/.exec(path);
  if (preview) {
    requireThat(row.ready, 404, 'PDF not found');
    const source = {
      key: original,
      bytes: row.bytes,
      copied: original !== key,
    };
    return previewApi(env, actor, project, source, preview[1], request);
  }
  if (path === 'parts' && request.method === 'GET') {
    requireThat(row.ready, 404, 'PDF not found');
    const meta = (await env.FILES.head(directoryKey(original)))?.customMetadata;
    if (!meta?.sha256)
      return new Response(null, {
        status: 204,
        headers: { 'cache-control': 'private, no-store' },
      });
    return json({
      partSize: Number(meta.partSize),
      sha256: meta.sha256.match(/.{64}/g),
    });
  }
  if (path === 'directory' && request.method === 'GET') {
    requireThat(row.ready, 404, 'PDF not found');
    // A range addresses the page entries stored apart from the head.
    const ranged = request.headers.has('range');
    const directory = await (ranged
      ? env.FILES.get(pagesKey(original), { range: request.headers })
      : env.FILES.get(directoryKey(original)));
    if (directory?.size === 0) await directory.body.cancel();
    return new Response(directory?.size ? directory.body : null, {
      status: !directory?.size ? 204 : ranged ? 206 : 200,
      headers: {
        'content-type': 'application/octet-stream',
        'cache-control': 'no-store, private',
        'x-content-type-options': 'nosniff',
      },
    });
  }
  if (!path && ['GET', 'HEAD'].includes(request.method))
    return download(env, row, original, request);
  requireThat(
    row.creator === actor.id,
    403,
    'Another user started this upload',
  );
  if (row.ready && path === 'complete' && request.method === 'POST')
    return json({ ready: true });
  requireThat(!row.ready && row.uploadId, 409, 'PDF source is immutable');
  const upload = env.FILES.resumeMultipartUpload(key, row.uploadId);
  const count = Math.ceil(row.bytes / partSize);
  if (request.method === 'PUT') {
    const part = integer(Number(path), 'part number', 1, count);
    const length = bytes(request, partSize);
    requireThat(
      length === Math.min(partSize, row.bytes - (part - 1) * partSize) &&
        request.body,
      400,
      'Incorrect part length',
    );
    const start = (part - 1) * partSize;
    const blocks = selectBlocks(
      request.headers.get('x-bluewing-blocks'),
      start,
      length,
    );
    const pages = selectBlocks(
      request.headers.get('x-bluewing-pages'),
      start,
      length,
      pagesPerPart,
    );
    if (part === 1 || blocks.length || pages.length) {
      const buffer = await request.arrayBuffer();
      if (part === 1)
        requireThat(
          new TextDecoder().decode(buffer.slice(0, 1024)).includes('%PDF-'),
          400,
          'Only PDF files can be imported',
        );
      return json(await indexedPart(env, upload, part, buffer, blocks, pages));
    }
    return json(
      await indexedPart(env, upload, part, request.body, blocks, pages),
    );
  }
  if (path === 'complete' && request.method === 'POST') {
    const { parts } = await body(request, 131072);
    requireThat(
      Array.isArray(parts) && parts.length === count,
      400,
      'Missing upload parts',
    );
    const list = parts.map((part: unknown, i) => {
      const entry = fields(part);
      requireThat(
        entry.partNumber === i + 1,
        400,
        'Upload parts are out of order',
      );
      const item = {
        partNumber: i + 1,
        etag: str(entry.etag, 'part ETag', 1024),
      };
      return item;
    });
    // A completed R2 upload may precede a retry after the D1 response was lost.
    const prior = await env.FILES.head(key);
    const object = prior ?? (await upload.complete(list));
    requireThat(object.size === row.bytes, 409, 'Incomplete PDF upload');
    // Only use the part IDs of a successful completion. A replay can have
    // different arguments and is never allowed to replace the directory.
    // A missing or incomplete digest disables reuse. Never persist a digest
    // supplied by the browser as proof of an original's contents.
    const sums = !prior
      ? await finishIndex(env, key, row.uploadId, list).catch(() => undefined)
      : (await env.FILES.head(directoryKey(key)).catch(() => null))
          ?.customMetadata?.sha256;
    const verified =
      sums?.length === count * 64
        ? await sourceKey(actor.orgId, row.bytes, sums)
        : null;
    const completed = await env.DIRECTORY.prepare(
      'UPDATE assets SET ready=1, upload_id=NULL, verified_key=? WHERE project_id=? AND id=? AND upload_id=? AND EXISTS (SELECT 1 FROM projects p WHERE p.id=assets.project_id AND p.ready IN (0,1))',
    )
      .bind(verified, project, asset, row.uploadId)
      .run();
    if (!completed.meta.changes) {
      const cancelled = await env.DIRECTORY.prepare(
        'SELECT 1 FROM projects WHERE id=? AND org_id=? AND ready=3 AND revision=-1',
      )
        .bind(project, actor.orgId)
        .first();
      if (cancelled)
        await env.FILES.delete([key, directoryKey(key), pagesKey(key)]);
      requireThat(
        !cancelled && (await findAsset(env, project, asset))?.ready,
        409,
        'Upload was cancelled.',
      );
    }
    return json({ ready: true });
  }
  if (!path && request.method === 'DELETE') {
    await upload.abort();
    await env.DIRECTORY.prepare(
      'DELETE FROM assets WHERE project_id=? AND id=? AND upload_id=? AND ready=0',
    )
      .bind(project, asset, row.uploadId)
      .run();
    return json({ ok: true });
  }
  throw new Problem(404, 'Unknown PDF operation');
}
