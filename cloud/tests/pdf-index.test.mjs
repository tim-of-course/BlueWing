import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';
import {
  directoryKey,
  finishIndex,
  indexedPart,
  pagesKey,
} from '../src/pdf-index.ts';
import { partSize } from '../../src/cloud/protocol.ts';
import { customFile } from '../../src/pdf/file-access.ts';
import { PdfiumDocument } from '../../src/pdf/pdfium-document.ts';
import { openFile, provide } from '../../src/pdf/random-file.ts';
import {
  indexBlock,
  indexEntry,
  indexHead,
  indexLimit,
  observeDirectory,
  partBlocks,
  unpackIndex,
} from '../../src/pdf/seek-index.ts';
import { pdfFile } from './studio-plan.mjs';

const count = 700;
const objects = [
  '<< /Type /Catalog /Pages 2 0 R >>',
  `<< /Type /Pages /Count ${count} /Kids [${Array.from({ length: count }, (_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`,
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
];
for (let i = 0; i < count; i++) {
  const code = `BT /F 24 Tf 20 100 Td (SHEET ${i + 1}) Tj ET\n`.padEnd(48000);
  objects.push(
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
    `<< /Length ${code.length} >>\nstream\n${code}endstream`,
  );
}
const pdf = pdfFile(objects);
const idle = () => {};
const open = (openFile) => PdfiumDocument.open({ openFile }, idle, idle, idle);

async function store(blocks, legacy) {
  const files = new Map();
  const env = {
    FILES: {
      put: (key, bytes, options) => {
        files.set(key, { bytes: bytes.slice(), ...options });
        return Promise.resolve();
      },
      get: (key) => {
        const file = files.get(key);
        return Promise.resolve(
          file && {
            customMetadata: file.customMetadata,
            arrayBuffer: () => Promise.resolve(file.bytes.slice().buffer),
          },
        );
      },
    },
  };
  const upload = {
    uploadId: 'upload',
    uploadPart: (partNumber) =>
      Promise.resolve({ partNumber, etag: String(partNumber) }),
  };
  const parts = [];
  for (let start = 0; start < pdf.length; start += partSize) {
    const { head, pages } = partBlocks(blocks, start, partSize);
    const data = Uint8Array.from(pdf.subarray(start, start + partSize)).buffer;
    const part = await indexedPart(
      env,
      upload,
      parts.length + 1,
      data,
      legacy ? [...head, ...pages] : head,
      legacy ? [] : pages,
    );
    parts.push(part);
  }
  // Main's server stored no page count with a part.
  if (legacy)
    for (const { customMetadata } of files.values())
      delete customMetadata.pages;
  const sums = await finishIndex(env, 'plan', 'upload', parts);
  assert.equal(sums.length, parts.length * 64);
  return {
    head: files.get(directoryKey('plan')).bytes,
    pages: files.get(pagesKey('plan'))?.bytes,
  };
}

test('a long PDF opens from a small head, loads later pages on demand and survives lost chunks', async () => {
  const capture = observeDirectory((offset, length) =>
    pdf.subarray(offset, offset + length),
  );
  const local = await open((runtime) =>
    customFile(runtime, pdf.length, capture.read),
  );
  capture.pages();
  const sheets = await local.import('asset', 'Plan', idle);
  const blocks = capture.finish();
  assert.ok(blocks.length > indexHead + indexLimit);

  const { head, pages } = await store(blocks);
  // Older readers accept at most 384 entries and ignore the page list.
  assert.ok(head.length <= (indexHead + 2) * indexEntry);
  assert.equal(head.length + pages.length, (blocks.length + 2) * indexEntry);
  for (const [block, bytes] of unpackIndex(head)) {
    const original = pdf.subarray(block * indexBlock, (block + 1) * indexBlock);
    assert.deepEqual(
      Buffer.from(bytes.subarray(0, original.length)),
      original.length ? original : Buffer.alloc(0),
    );
  }

  async function read(directory, order, chunk) {
    let ranges = 0,
      chunks = 0;
    const document = await open((runtime) =>
      openFile(
        runtime,
        (range) => {
          const { begin, end } = range;
          if (!range.pages) ranges++;
          provide(
            range,
            range.pages
              ? chunk(++chunks, begin, end)
              : pdf.subarray(begin, end),
          );
        },
        pdf.length,
        directory,
      ),
    );
    for (const index of order) {
      const { text } = await document.text(sheets[index], idle, {
        x: 0,
        y: 0,
        width: 300,
        height: 200,
      });
      assert.equal(text.trim(), `SHEET ${index + 1}`);
    }
    return { ranges, chunks };
  }
  const chunk = (_n, begin, end) => pages.subarray(begin, end);
  const late = [count - 2, 0, 350, 20];
  assert.equal((await read(head, [0], chunk)).chunks, 0);
  const normal = await read(head, [count - 2], chunk);
  assert.equal(normal.chunks, Math.ceil(pages.length / indexEntry / 384));
  assert.ok(normal.ranges <= 2);
  // After one failed, short or mislabeled chunk, only the original is read.
  const lost = await read(head, late, () => undefined);
  assert.equal(lost.chunks, 1);
  assert.ok(lost.ranges > normal.ranges);
  const damaged = pages.slice();
  damaged[384 * indexEntry] ^= 1;
  for (const second of [
    (begin, end) => pages.subarray(begin, end - 1),
    (begin, end) => damaged.subarray(begin, end),
  ])
    assert.equal(
      (
        await read(head, late, (n, begin, end) =>
          n === 2 ? second(begin, end) : chunk(n, begin, end),
        )
      ).chunks,
      2,
    );
  await read(head.subarray(0, head.length - 9), late, chunk);

  // Parts from an earlier client or server have only head blocks.
  const old = await store(blocks.slice(0, 200), true);
  assert.equal(old.pages, undefined);
  assert.equal(old.head.length, 200 * indexEntry);
  assert.equal((await read(old.head, late, chunk)).chunks, 0);
});
