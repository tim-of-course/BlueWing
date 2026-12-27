import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { stageWebUpdate } from '../../src/platform/updates';
import type { NativeInvoke } from '../../src/platform/storage';

void test('update verifies every file before staging and never activates', async () => {
  const calls: string[] = [];
  const urls: string[] = [];
  let corrupt = true;
  const call: NativeInvoke = <T>(command: string): Promise<T> => {
    calls.push(command);
    return Promise.resolve({
      bridgeVersion: 1,
      cachedVersions: [],
      runningSource: 'development-server',
    } as T);
  };
  const hash = createHash('sha256').update('content').digest('hex');
  const fetchFile: typeof fetch = (input) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    urls.push(url);
    return Promise.resolve(
      url.endsWith('manifest.json')
        ? Response.json({
            version: 'v2',
            bridgeVersion: 1,
            files: [
              { path: 'index.html', sha256: hash },
              { path: 'app.js', url: 'assets/code.js', sha256: hash },
            ],
          })
        : new Response(url.endsWith('code.js') && corrupt ? 'bad' : 'content'),
    );
  };
  await assert.rejects(
    stageWebUpdate(
      'https://example.test/releases/manifest.json',
      call,
      fetchFile,
    ),
    /SHA-256/,
  );
  assert.deepEqual(calls, ['cache_info']);
  corrupt = false;
  assert.equal(
    await stageWebUpdate(
      'https://example.test/releases/manifest.json',
      call,
      fetchFile,
    ),
    'v2',
  );
  assert.deepEqual(calls, ['cache_info', 'cache_info', 'cache_stage']);
  assert.ok(urls.every((url) => url.startsWith('https://example.test/')));
  assert.ok(urls.includes('https://example.test/releases/assets/code.js'));
});

void test('bridge mismatch rejects before downloading bundle files', async () => {
  const call: NativeInvoke = <T>(): Promise<T> =>
    Promise.resolve({ bridgeVersion: 1, cachedVersions: [] } as T);
  let downloads = 0;
  const fetchFile: typeof fetch = () => {
    downloads++;
    return Promise.resolve(
      Response.json({
        version: 'v2',
        bridgeVersion: 2,
        files: [{ path: 'index.html', sha256: '0'.repeat(64) }],
      }),
    );
  };
  await assert.rejects(
    stageWebUpdate('https://example.test/manifest.json', call, fetchFile),
    /bridge/,
  );
  assert.equal(downloads, 1);
});

void test('installed version rejects after the manifest without fetching assets', async () => {
  const calls: string[] = [];
  const urls: string[] = [];
  const call: NativeInvoke = <T>(command: string): Promise<T> => {
    calls.push(command);
    return Promise.resolve({ bridgeVersion: 6, cachedVersions: ['v2'] } as T);
  };
  const fetchFile: typeof fetch = (input) => {
    urls.push(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    return Promise.resolve(
      Response.json({
        version: 'v2',
        bridgeVersion: 6,
        files: [{ path: 'index.html', sha256: '0'.repeat(64) }],
      }),
    );
  };
  await assert.rejects(
    stageWebUpdate('https://example.test/manifest.json', call, fetchFile),
    /Web version already exists; use a new version/,
  );
  assert.deepEqual(calls, ['cache_info']);
  assert.deepEqual(urls, ['https://example.test/manifest.json']);
});

void test('reserved active marker rejects before downloading bundle files', async () => {
  const calls: string[] = [];
  const call: NativeInvoke = <T>(command: string): Promise<T> => {
    calls.push(command);
    return Promise.resolve({ bridgeVersion: 1, cachedVersions: [] } as T);
  };
  for (const version of ['active', 'AcTiVe', 'active.']) {
    let downloads = 0;
    const fetchFile: typeof fetch = () => {
      downloads++;
      return Promise.resolve(
        Response.json({
          version,
          bridgeVersion: 1,
          files: [{ path: 'index.html', sha256: '0'.repeat(64) }],
        }),
      );
    };
    await assert.rejects(
      stageWebUpdate('https://example.test/manifest.json', call, fetchFile),
      /Invalid web manifest/,
    );
    assert.equal(downloads, 1);
  }
  assert.deepEqual(calls, ['cache_info', 'cache_info', 'cache_info']);
});

void test('stages verified installed files alongside downloads for local misses', async () => {
  const content = 'good';
  const sha256 = createHash('sha256').update(content).digest('hex');
  const paths = [
    'index.html',
    'assets/engine.wasm',
    'changed.js',
    'missing.js',
    'fallback.js',
    'unreadable.js',
  ];
  const downloads: string[] = [];
  const calls: unknown[] = [];
  const call: NativeInvoke = <T>(
    command: string,
    args?: unknown,
  ): Promise<T> => {
    if (command === 'cache_info')
      return Promise.resolve({
        bridgeVersion: 1,
        cachedVersions: [],
        runningSource: 'cached',
      } as T);
    calls.push({ command, args });
    return Promise.resolve(undefined as T);
  };
  const fetchFile: typeof fetch = (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === 'https://host/manifest.json')
      return Promise.resolve(
        Response.json({
          version: 'v2',
          bridgeVersion: 1,
          files: paths.map((path) => ({
            path,
            url: 'dist/' + path,
            sha256,
            size: content.length,
          })),
        }),
      );
    if (url.startsWith('https://host/')) downloads.push(url);
    if (url === '/changed.js') return Promise.resolve(new Response('evil'));
    if (url === '/missing.js')
      return Promise.resolve(new Response(content, { status: 404 }));
    if (url === '/fallback.js') return Promise.resolve(new Response('<html>'));
    if (url === '/unreadable.js')
      return Promise.reject(new Error('read failed'));
    return Promise.resolve(new Response(content));
  };
  await stageWebUpdate('https://host/manifest.json', call, fetchFile);
  assert.deepEqual(
    downloads,
    paths.slice(2).map((path) => 'https://host/dist/' + path),
  );
  assert.deepEqual(calls, [
    {
      command: 'cache_stage',
      args: {
        version: 'v2',
        files: paths.map((path) => ({ path, data: btoa(content) })),
      },
    },
  ]);
});
