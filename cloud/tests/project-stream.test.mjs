import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { createProject } from '../../src/core/geometry.ts';
import {
  addLine,
  projectJson,
  projectLines,
  readLines,
  textStream,
} from '../../src/cloud/project-stream.ts';

function fixture(count) {
  const project = createProject('Wide — name');
  for (let i = 0; i < count; i++)
    project.sheets['sheet-' + i] = { id: 'sheet-' + i, name: 'é'.repeat(900) };
  return project;
}

test('streamed text equals the plain JSON, including empty tables', async () => {
  for (const count of [0, 1, 2000]) {
    const project = fixture(count);
    const text = await new Response(textStream(projectJson(project))).text();
    assert.equal(text, JSON.stringify(project));
  }
});

test('lines rebuild the project across arbitrary byte boundaries', async () => {
  const project = fixture(2000);
  assert.ok([...projectLines(project)].length > 8);
  const bytes = new Uint8Array(
    await new Response(textStream(projectLines(project), '\n')).arrayBuffer(),
  );
  const pieces = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 65_537)
        controller.enqueue(bytes.subarray(i, i + 65_537));
      controller.close();
    },
  });
  const copy = {};
  for await (const line of readLines(pieces)) addLine(copy, JSON.parse(line));
  assert.deepEqual(copy, project);
});

test('empty pieces are never sent, because Workers refuse them', async () => {
  const pieces = ['', 'a', '', '', 'b', ''];
  const reader = textStream(pieces.values()).getReader();
  const sent = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    sent.push(new TextDecoder().decode(value));
  }
  assert.deepEqual(sent, ['a', 'b']);
});
