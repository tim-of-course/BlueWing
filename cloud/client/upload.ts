// Runs on an agent's computer with a link from plan_upload or project_import.
// Built as one file with no dependencies. Progress goes to stderr.
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import {
  createPdfRuntime,
  type PdfRuntimeModule,
} from '@embedpdf/engine-runtime';
import wasm from '@embedpdf/engine-runtime-wasm32/wasm-inline';
import { handoffDraft } from '../../src/app/handoff';
import { api, connectApi, retry } from '../../src/cloud/api';
import { handoffLimit } from '../../src/cloud/protocol';
import { uploadSource } from '../../src/cloud/upload';
import { customFile } from '../../src/pdf/file-access';
import { PdfiumDocument } from '../../src/pdf/pdfium-document';
import { observeDirectory, smallFile } from '../../src/pdf/seek-index';
import { importDesktopFile } from './desktop-file';

const maxPages = 2000;
const idle = () => {};
let last = '';
function progress(status: string) {
  if (status && status !== last) process.stderr.write(status + '\n');
  last = status;
}

interface Heap {
  readonly HEAPU8: Uint8Array;
}
let engine: Promise<{ runtime: PdfRuntimeModule; heap: Heap }> | undefined;
function pdfium() {
  return (engine ??= (async () => {
    let heap: Heap | undefined;
    const runtime = await createPdfRuntime({
      prefer: 'wasm',
      wasmBinary: gunzipSync(Buffer.from(wasm, 'base64')),
      wasm: {
        preRun: (module: Heap) => {
          heap = module;
        },
      },
    });
    runtime.fn.EPDF_InitThread();
    if (!heap) throw new Error('PDFium memory is not available');
    return { runtime, heap };
  })());
}

/** The same request always gets the same ID, so repeating a command after an
 * interruption never adds a plan twice. */
function stableId(...parts: string[]) {
  return createHash('sha256')
    .update(JSON.stringify(parts))
    .digest('hex')
    .slice(0, 32)
    .replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}

async function addPlan(path: string, projectId: string, token: string) {
  const { size, mtimeMs } = statSync(path);
  const name = basename(path);
  const id = stableId(token, resolve(path), String(size), String(mtimeMs));
  const file = openSync(path, 'r');
  try {
    const read = (offset: number, length: number) => {
      const bytes = new Uint8Array(length);
      for (let n = 0; n < length;) {
        const count = readSync(file, bytes, n, length - n, offset + n);
        if (!count) throw new Error('The file changed. Try again.');
        n += count;
      }
      return bytes;
    };
    const map = size > smallFile ? observeDirectory(read) : undefined;
    const document = await PdfiumDocument.open(
      { openFile: (runtime) => customFile(runtime, size, map?.read ?? read) },
      idle,
      idle,
      idle,
      undefined,
      await pdfium(),
    );
    let pages;
    try {
      if (document.numPages < 1 || document.numPages > maxPages)
        throw new Error(
          `This PDF has ${String(document.numPages)} pages. Use files of 1 to ${String(maxPages)}.`,
        );
      map?.pages();
      pages = await document.import(id, name, idle);
    } finally {
      document.close();
    }
    for (const page of pages) page.id = stableId(id, String(page.pageIndex));
    const blocks = map?.finish();
    await uploadSource(
      'projects/' + projectId,
      { id, name, length: size, read, ...(blocks ? { blocks } : {}) },
      (status) => {
        if (status) progress(name + ' · ' + status);
      },
    );
    const { revision } = await retry(() =>
      api<{ revision: number }>(`projects/${projectId}/sheets`, 'POST', {
        operationId: id,
        sheets: pages,
      }),
    );
    return { projectId, sheets: pages.length, revision };
  } finally {
    closeSync(file);
  }
}

/** Hold a file of edit commands. The project does not change until the agent
 * passes the returned ID to an edit. */
async function holdCommands(path: string, projectId: string) {
  let input: unknown;
  try {
    input = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('This file is not valid JSON.');
  }
  const commands = Array.isArray(input)
    ? (input as unknown[])
    : (input as { commands?: unknown } | null)?.commands;
  return {
    projectId,
    ...(await retry(() =>
      api<{ commandsId: string; commands: number }>(
        `projects/${projectId}/commands`,
        'POST',
        { commands },
      ),
    )),
  };
}

/** Store the handoff document of one takeoff, in place of its last one. */
async function storeHandoff(path: string, projectId: string, takeoff: string) {
  const data = readFileSync(path);
  if (data.length > handoffLimit)
    throw new Error(
      'Handoff documents can be up to 25 MB. Crop or compress the screenshots.',
    );
  // The viewer also reads the status only when the page has exactly one. Match
  // every way HTML allows to write it, so a second one is never missed.
  const [metadata, ...others] = data
    .toString()
    .matchAll(
      /<script\b(?=[^>]*\bid\s*=\s*["']?bluewing-handoff\b)(?=[^>]*\btype\s*=\s*["']?application\/json\b)[^>]*>([\s\S]*?)<\/script\b/gi,
    );
  const draft = others.length ? undefined : handoffDraft(metadata?.[1]);
  if (draft === undefined)
    throw new Error(
      'This page must say once whether it is a draft. Start from the page in the handoff section of skill_read.',
    );
  const query = new URLSearchParams({
    takeoffId: takeoff,
    draft: String(draft),
  });
  const { takeoffId } = await retry(() =>
    api<{ takeoffId: string }>(
      `projects/${projectId}/handoffs?${query.toString()}`,
      'PUT',
      data,
    ),
  );
  return { projectId, takeoffId, status: draft ? 'Draft' : 'Complete' };
}

async function addProject(path: string) {
  const { DatabaseSync } = await import('node:sqlite').catch(() => {
    throw new Error('Importing a .bluewing file needs Node.js 22.13 or later.');
  });
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    const imported = await importDesktopFile(
      {
        rows: (sql, ...values) => db.prepare(sql).all(...values),
        source(id, length) {
          const data = db
            .prepare('SELECT data FROM assets WHERE id=?')
            .get(id)?.data;
          if (!(data instanceof Uint8Array) || data.length !== length)
            throw new Error('Cannot read a source PDF');
          return {
            view: (offset, count) => data.subarray(offset, offset + count),
            close: idle,
          };
        },
      },
      async () => (await pdfium()).runtime,
      progress,
    );
    return { projectId: imported.id, name: imported.name };
  } finally {
    db.close();
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { takeoff: { type: 'string', multiple: true } },
  });
  const [link = '', ...files] = positionals;
  const url = URL.canParse(link) ? new URL(link) : undefined;
  const [, projectId, token] =
    /^\/upload\/(?:([a-f0-9-]{36})\/)?(bwu_[\w-]{43})$/.exec(
      url?.pathname ?? '',
    ) ?? [];
  if (
    !url ||
    !token ||
    !files.length ||
    !(
      url.protocol === 'https:' ||
      ['127.0.0.1', 'localhost'].includes(url.hostname)
    )
  )
    throw new Error(
      'Usage: node bluewing-upload.mjs <link from plan_upload or project_import> <files> [--takeoff <takeoffId>]',
    );
  const kinds = projectId ? ['.pdf', '.json', '.html'] : ['.bluewing'];
  // Check every name first, so a typing mistake uploads nothing.
  for (const path of files)
    if (
      !kinds.some((kind) => path.toLowerCase().endsWith(kind)) ||
      !statSync(path, { throwIfNoEntry: false })?.isFile()
    )
      throw new Error(`Not a ${kinds.join(' or ')} file: ${path}`);
  const [takeoff = '', ...otherTakeoffs] = values.takeoff ?? [];
  const handoffs = files.filter((path) => path.toLowerCase().endsWith('.html'));
  // Never guess. A change order would replace the document of Main.
  if (
    handoffs.length &&
    (!takeoff || otherTakeoffs.length || handoffs.length > 1)
  )
    throw new Error(
      'Pass one handoff document at a time, with one --takeoff and its takeoffId.',
    );
  connectApi(url.origin, token);
  const added = [];
  const failed = [];
  for (const file of files)
    try {
      added.push({
        file,
        ...(!projectId
          ? await addProject(file)
          : file.toLowerCase().endsWith('.json')
            ? await holdCommands(file, projectId)
            : file === handoffs[0]
              ? await storeHandoff(file, projectId, takeoff)
              : await addPlan(file, projectId, token)),
      });
    } catch (error) {
      failed.push({
        file,
        error: error instanceof Error ? error.message : 'Upload failed',
      });
    }
  if (failed.length) process.exitCode = 1;
  console.log(JSON.stringify({ added, ...(failed.length ? { failed } : {}) }));
}
main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Upload failed');
  process.exitCode = 1;
});
