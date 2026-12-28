import assert from 'node:assert/strict';
import { test } from 'node:test';
import { partSize } from '../../src/cloud/protocol';
import {
  indexBlock,
  indexLimit,
  indexPerPart,
  observeDirectory,
  packIndex,
  unpackIndex,
} from '../../src/pdf/seek-index';

void test('page discovery takes priority over a large xref in the same upload part', () => {
  const capture = observeDirectory(() => new Uint8Array());
  for (let i = 0; i < indexLimit; i++) capture.read(i * indexBlock, 1);
  capture.pages();
  const page = partSize / indexBlock - 2;
  capture.read((page + 1) * indexBlock - 1, 2);
  capture.read(page * indexBlock, 1);
  const blocks = capture.finish(partSize);
  assert.deepEqual(blocks.slice(0, 2), [page, page + 1]);
  assert.equal(blocks.length, 34);
  assert.equal(new Set(blocks).size, blocks.length);
});

void test('a long book retains scattered page records within both upload limits', () => {
  const capture = observeDirectory(() => new Uint8Array());
  capture.pages();
  const pages = Array.from({ length: 1200 }, (_, i) => i * 16);
  for (const block of pages) capture.read(block * indexBlock, 1);
  const blocks = capture.finish(partSize);
  assert.deepEqual(blocks, pages);
  const first = blocks.filter((block) => block * indexBlock < partSize);
  assert.ok(first.length <= indexPerPart);
  const part = new Uint8Array(partSize);
  const last = first.at(-1);
  assert.ok(last !== undefined);
  part[last * indexBlock] = 42;
  assert.equal(unpackIndex(packIndex(part, 0, first)).get(last)?.[0], 42);
});
