import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { invoke } from '@tauri-apps/api/core';
import {
  nativeFileSource,
  readNativeFile,
  writeNativeFile,
} from '../../src/app/files';
import type { NativeInvoke } from '../../src/platform/storage';

void test('native import opens a snapshot descriptor and reads PDF bytes only on request', async () => {
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  const call: NativeInvoke = <T>(
    command: string,
    args?: Record<string, unknown>,
  ): Promise<T> => {
    calls.push({ command, ...(args ? { args } : {}) });
    const result: unknown =
      command === 'file_snapshot_open'
        ? { token: 'snapshot', name: 'large.pdf', length: 349354454 }
        : [3, 4, 5];
    return Promise.resolve(result as T);
  };
  const file = await readNativeFile('/plans/large.pdf', call);
  assert.equal(file.data.length, 0);
  assert.deepEqual(file.nativeSource, { token: 'snapshot', length: 349354454 });
  assert.deepEqual(calls, [
    { command: 'file_snapshot_open', args: { path: '/plans/large.pdf' } },
  ]);
  assert.ok(file.nativeSource);
  const range = nativeFileSource(file.nativeSource, call);
  assert.deepEqual(await range.read(123, 3), new Uint8Array([3, 4, 5]));
  assert.deepEqual(calls[1], {
    command: 'file_snapshot_read',
    args: { token: 'snapshot', offset: 123, length: 3 },
  });
});

type Invocation = { command: string; args?: unknown; options?: unknown };
function writer(fail?: (command: string) => string | undefined) {
  const calls: Invocation[] = [];
  const call = (<T>(command: string, args?: unknown, options?: unknown) => {
    calls.push({ command, args, options });
    const error = fail?.(command);
    return error === undefined
      ? Promise.resolve(undefined as T)
      : // Tauri rejects with the command's error string, not an Error.
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        Promise.reject(error);
  }) as typeof invoke;
  return { call, calls };
}
const pathHeader = (call: Invocation) =>
  Buffer.from(
    (call.options as { headers: Record<string, string> }).headers[
      'x-bluewing-file-path'
    ] ?? '',
    'base64',
  ).toString('utf8');

void test('native exports send raw bytes with an ASCII header for any UTF-8 path', async () => {
  const { call, calls } = writer();
  const data = new Uint8Array([0, 255, 128, 13, 10]);
  for (const path of [
    'C:/exports/plan.png',
    '/Users/estimator/Job Files/level 2.png',
    'C:\\Users\\Zoë\\Обмер\\平面図 ✓.png',
  ]) {
    await writeNativeFile(path, data, call);
    const sent = calls.at(-1);
    assert.ok(sent);
    assert.equal(sent.command, 'write_file_bytes');
    assert.equal(sent.args, data);
    const header = (sent.options as { headers: Record<string, string> })
      .headers['x-bluewing-file-path'];
    assert.match(header ?? '', /^[A-Za-z0-9+/=]+$/);
    assert.equal(pathHeader(sent), path);
  }
  assert.equal(calls.length, 3);
});

void test('a bridge 9 shell without raw writes receives base64 from then on', async () => {
  const { call, calls } = writer((command) =>
    command === 'write_file_bytes'
      ? 'Command write_file_bytes not found'
      : undefined,
  );
  const data = new Uint8Array([0, 255, 128]);
  await writeNativeFile('C:/exports/Zoë.png', data, call);
  await writeNativeFile('C:/exports/second.png', data, call);
  assert.deepEqual(
    calls.map(({ command, args }) => ({ command, args })),
    [
      { command: 'write_file_bytes', args: data },
      {
        command: 'write_file',
        args: { path: 'C:/exports/Zoë.png', data: 'AP+A' },
      },
      {
        command: 'write_file',
        args: { path: 'C:/exports/second.png', data: 'AP+A' },
      },
    ],
  );
});

void test('real disk errors from raw writes are reported without a base64 retry', async () => {
  const { call, calls } = writer((command) =>
    command === 'write_file_bytes'
      ? 'Access is denied. (os error 5)'
      : undefined,
  );
  const data = new Uint8Array([1, 2, 3]);
  for (let attempt = 0; attempt < 2; attempt++)
    await assert.rejects(
      writeNativeFile('C:/locked/plan.png', data, call),
      (error) => error === 'Access is denied. (os error 5)',
    );
  assert.deepEqual(
    calls.map(({ command }) => command),
    ['write_file_bytes', 'write_file_bytes'],
  );
});
