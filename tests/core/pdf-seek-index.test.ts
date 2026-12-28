import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  indexBlock,
  indexHead,
  listedPages,
  listPages,
  observeDirectory,
  pageLimit,
  unpackIndex,
} from '../../src/pdf/seek-index';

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
  assert.deepEqual(blocks.slice(indexHead - 32), pages);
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
