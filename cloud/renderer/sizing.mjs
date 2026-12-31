// This file is mounted read-only for the local sizing test only.
// No external port or customer data. The server is the built Linux bundle.
import { readFileSync } from 'node:fs';
import { WebSocket } from 'ws';
import assert from 'node:assert/strict';
import process from 'node:process';
import { json } from 'node:stream/consumers';
import { Buffer } from 'node:buffer';

const { project, pdf } = await json(process.stdin);
const bytes = Buffer.from(pdf, 'base64');
await import('./build/server.mjs');
let reads = 0;
async function job(task) {
  const model = task.kind === 'calculate';
  return new Promise((resolve, reject) => {
    const socket = new WebSocket('ws://127.0.0.1:8080/compute');
    socket.on('error', reject);
    socket.on('close', () => reject(new Error('Render interrupted')));
    socket.on('open', () =>
      socket.send(
        JSON.stringify({
          key: model ? 'model' : 'pdf',
          size: model ? 0 : bytes.length,
          task,
          scope: 'sizing',
        }),
      ),
    );
    socket.on('message', (value, binary) => {
      if (binary) {
        resolve(value);
        socket.close();
      } else {
        const info = JSON.parse(value.toString());
        if (info.error) {
          reject(new Error(info.error));
          socket.close();
          return;
        }
        reads++;
        socket.send(bytes.subarray(info.begin, info.end));
      }
    });
  });
}
const sheet = project.sheets.sheet;
const walls = project.groups.partitions.geometryIds.length;
const overBudget = walls === 3500;
const crop = (i) =>
  job({
    kind: 'image',
    sheet,
    dimension: 4096,
    mode: 'plan',
    bounds: { x: i * 5, y: i * 6, width: 1480, height: 1480 },
    jpegQuality: 85,
    maxImageBytes: 90000,
  });
const report = (name, n) =>
  job({
    kind: 'calculate',
    project: { ...project, revision: n },
    takeoffId: 'main',
    limit: 5,
    offset: 0,
    command:
      name === 'preview'
        ? {
            name,
            payload: {
              commands: [
                {
                  name: 'geometry.delete',
                  payload: { id: project.groups.partitions.geometryIds[n] },
                },
              ],
            },
          }
        : { name },
  }).then((data) => JSON.parse(data.toString()));
const usage = (stage) => {
  const mib = (v) => Math.round(v / 1024 / 1024);
  console.log(
    stage,
    'peak MiB',
    mib(Number(readFileSync('/sys/fs/cgroup/memory.peak', 'utf8'))),
    'RSS MiB',
    mib(process.memoryUsage.rss()),
  );
};
try {
  usage('Start');
  for (let i = 0; i < 3; i++) {
    const pictures = await Promise.all([crop(i), crop(i + 3)]);
    for (const picture of pictures) {
      assert.equal(picture.readUInt16BE(0), 0xffd8);
      assert.ok(picture.length <= 90000);
    }
    usage('Paired 4096 crops');
    const calculations = await Promise.all([
      report('pieces', i),
      report('pieces', i + 3),
    ]);
    for (const c of calculations) {
      assert.equal(c.constructionComplete, !overBudget);
      assert.equal(c.total, overBudget ? 93324 : 84000);
    }
    usage('Paired ' + calculations[0].total + '-piece models');
    const previews = await Promise.all([
      report('preview', i),
      report('preview', i + 3),
    ]);
    assert.ok(
      previews.every(
        (c) => c.changed && c.previewStatus.diagnosticCount > 0 === overBudget,
      ),
    );
    usage('Paired previews');
  }
  assert.equal(reads, 1);
  console.log(
    'Two slots. Six crops, six estimates and six previews passed. Source reads',
    reads,
  );
  process.exit(0);
} catch (reason) {
  console.error(reason);
  process.exit(1);
}
