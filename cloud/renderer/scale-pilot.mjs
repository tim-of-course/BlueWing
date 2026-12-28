// Called by scale.mjs with --pilot. An explicit --resume reuses the prior QA
// project. No customer drawings, credentials or machine paths enter the file.
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import { URL } from 'node:url';
import process from 'node:process';
import assert from 'node:assert/strict';
import { indexBlock, unpackIndex } from '../../src/pdf/seek-index.ts';
import {
  Pilot,
  uuid,
  origin,
  remote,
  deviceScript,
  connect,
  call,
  edit,
} from '../tests/pilot.mjs';

async function pixels(bytes) {
  const image = await loadImage(bytes);
  const ctx = createCanvas(image.width, image.height).getContext('2d');
  ctx.drawImage(image, 0, 0);
  return Buffer.from(ctx.getImageData(0, 0, image.width, image.height).data);
}

async function upload(pilot, pdf, directory, pages, state) {
  const { id: projectId } = await pilot.create(
    '165 sheet performance ' + uuid().slice(0, 6),
  );
  const assetId = uuid();
  const path = '/api/projects/' + projectId;
  const base = path + '/assets/' + assetId;
  const { partSize } = await pilot.api(
    base + '/start',
    'POST',
    { name: 'Synthetic 165 sheets.pdf', bytes: pdf.length },
    201,
  );
  const head = unpackIndex(directory);
  const indices = [...head.keys(), ...unpackIndex(pages).keys()];
  const parts = [];
  let next = 0;
  const start = Date.now();
  const send = async () => {
    while (next * partSize < pdf.length) {
      const i = next++;
      const begin = i * partSize,
        end = Math.min(pdf.length, begin + partSize);
      const selected = indices.filter(
        (i) => i * indexBlock >= begin && i * indexBlock < end,
      );
      const bytes = pdf.read(begin, end);
      const upload = () =>
        pilot.api(
          base + '/' + (i + 1),
          'PUT',
          bytes,
          200,
          selected.length
            ? {
                'x-bluewing-blocks': selected.join(','),
                'x-bluewing-head': String(
                  selected.filter((b) => head.has(b)).length,
                ),
              }
            : {},
        );
      try {
        parts[i] = await upload();
      } catch {
        parts[i] = await upload();
      }
      if (selected.length) assert.ok(parts[i].indexed, 'Index staging failed');
      if (i % 10 === 0)
        console.log('Uploaded part', i + 1, 'ms', Date.now() - start);
    }
  };
  try {
    const sent = await Promise.allSettled([send(), send(), send()]);
    for (const result of sent)
      if (result.status === 'rejected') throw result.reason;
    await pilot.api(base + '/complete', 'POST', { parts });
  } catch (error) {
    await pilot.api(base, 'DELETE').catch(() => {});
    throw error;
  }
  console.log(
    'Source persisted',
    pdf.length,
    'bytes in',
    parts.length,
    'parts, ms',
    Date.now() - start,
  );
  const commands = Array.from({ length: 165 }, (_, i) => ({
    name: 'sheet.put',
    payload: {
      id: 'p' + (i + 1),
      assetId,
      pageIndex: i,
      order: i,
      width: 2592,
      height: 1728,
      name: 'Page ' + (i + 1),
    },
  }));
  await pilot.api(
    path + '/edit',
    'POST',
    edit(0, { name: 'batch', payload: { commands } }),
  );
  writeFileSync(state, JSON.stringify({ projectId, assetId }));
  return { projectId, assetId };
}
export async function benchmark(pdf, directory, pages, reference) {
  const tmp = new URL('../../tmp/', import.meta.url);
  mkdirSync(tmp, { recursive: true });
  const state = new URL(
    remote ? 'qa-set-public.json' : 'qa-set-local.json',
    tmp,
  );
  const pilot = new Pilot();
  await pilot.login();
  let helper, client, credential;
  try {
    const { projectId, assetId } = process.argv.includes('--resume')
      ? JSON.parse(readFileSync(state, 'utf8'))
      : await upload(pilot, pdf, directory, pages, state);
    const base = '/api/projects/' + projectId + '/assets/' + assetId;
    const index = await pilot.request(base + '/directory');
    const actual = Buffer.from(await index.arrayBuffer());
    assert.ok(actual.equals(directory), 'Index differs from source');
    console.log('Verified', actual.length, 'directory bytes');
    const access = await pilot.access(projectId, false);
    credential = access.credential;
    client = await connect(access.token);
    helper = spawn(process.execPath, [deviceScript, origin, projectId], {
      env: { ...process.env, BLUEWING_MCP_TOKEN: access.token },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Helper did not connect')),
        20000,
      );
      helper.once('exit', () => {
        clearTimeout(timer);
        reject(new Error('Helper exited'));
      });
      helper.stdout.on('data', (chunk) => {
        if (chunk.toString().includes('is ready')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    const run = (name, args) => call(client, name, { projectId, ...args });
    const region = (sheetId) => ({
      sheetId,
      mode: 'plan',
      bounds: { x: 60, y: 100, width: 500, height: 250 },
      maxDimension: 1024,
    });
    const expected = await pixels(reference);
    for (const compute of ['device', 'cloud']) {
      const started = Date.now();
      const image = await run('sheet_render', {
        compute,
        regions: [region('p83')],
      });
      const ms = Date.now() - started;
      assert.ok(
        expected.equals(await pixels(Buffer.from(image.image, 'base64'))),
        'Unexpected crop pixels',
      );
      assert.ok(
        compute === 'device'
          ? image.meta.source === 'helper'
          : ['cloud', 'cache'].includes(image.meta.source),
      );
      const text = await run('sheet_text', {
        sheetId: 'p142',
        compute,
        bounds: region('p142').bounds,
      });
      assert.equal(text.data.text.trim(), 'SHEET 142');
      const burst = Date.now();
      const more = await run('sheet_render', {
        compute,
        regions: [1, 55, 84, 113, 142, 165].map((i) => region('p' + i)),
      });
      assert.equal(
        more.content.filter((item) => item.type === 'image').length,
        6,
      );
      console.log(
        'First crop',
        image.meta.source,
        ms,
        'ms. Six more',
        Date.now() - burst,
        'ms. Matched first crop pixels and remote page label.',
      );
    }
    const cache = await run('sheet_render', {
      regions: [region('p83')],
      compute: 'cloud',
    });
    assert.equal(cache.meta.source, 'cache');
  } finally {
    if (helper && helper.exitCode === null) {
      const end = once(helper, 'exit');
      helper.kill();
      await end;
    }
    await client?.close();
    if (credential) await pilot.revoke(credential);
    await pilot.signout();
  }
}
