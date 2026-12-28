import assert from 'node:assert/strict';
import { test } from 'node:test';
import { partSize } from '../../src/cloud/protocol';
import {
  indexBlock,
  listedPages,
  listPages,
  indexPerPart,
  observeDirectory,
  partBlocks,
  pageLimit,
  unpackIndex,
} from '../../src/pdf/seek-index';

void test('no part sends more head blocks than earlier servers accept', () => {
  const part = partSize / indexBlock;
  const capture = observeDirectory(() => new Uint8Array());
  // A long xref in the second part, then page entries packed closely together.
  for (let i = 0; i < 200; i++) capture.read((part + i) * indexBlock, 1);
  capture.pages();
  for (let i = 0; i < 500; i++) capture.read(i * indexBlock, 1);
  const blocks = capture.finish();
  const first = partBlocks(blocks, 0, partSize);
  const second = partBlocks(blocks, partSize, partSize);
  assert.equal(first.head.length, indexPerPart);
  assert.equal(second.head.length, indexPerPart);
  // Page entries beyond the limit are stored with the later pages. Long xref
  // reads are left to range lookahead.
  assert.deepEqual(first.pages.slice(0, 2), [indexPerPart, indexPerPart + 1]);
  assert.deepEqual(second.pages, []);
});

void test('the head keeps room for the first pages after a large xref', () => {
  const capture = observeDirectory(() => new Uint8Array());
  for (let i = 0; i < pageLimit; i++) capture.read(i * indexBlock, 1);
  capture.pages();
  const pages = Array.from({ length: 1200 }, (_, i) => 5000 + i * 16);
  for (const block of pages) capture.read(block * indexBlock, 1);
  capture.read(0, 1);
  const blocks = capture.finish();
  assert.equal(new Set(blocks).size, blocks.length);
  assert.equal(blocks[0], 0);
  // The xref run covers one part, which keeps its first 32 blocks.
  assert.deepEqual(blocks.slice(indexPerPart), pages);
});

void test('the page list survives storage in order, at any buffer alignment', () => {
  const blocks = Array.from({ length: 1500 }, (_, i) => (i * 7919) % 196607);
  blocks[0] = 9;
  const list = listPages(blocks);
  const shifted = new Uint8Array(list.length + 1);
  shifted.set(list, 1);
  assert.deepEqual(listedPages(unpackIndex(shifted.subarray(1))), blocks);
  assert.deepEqual(listedPages(new Map()), []);
});
