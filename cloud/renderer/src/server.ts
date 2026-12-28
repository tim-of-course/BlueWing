import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import type { ComputeTask } from '../../../src/cloud/jobs';
import { ModelMiss, Pool, RendererBusy, type Work } from './pool';

// This port is private to the render object. It has no bucket credentials,
// project API token, public route, arbitrary file path or Internet access.
const pool = new Pool(2);
const server = createServer((_request, response) => {
  response.end('ready');
});
const sockets = new WebSocketServer({
  server,
  path: '/compute',
  maxPayload: 16 * 1024 * 1024,
  perMessageDeflate: false,
});
// Piggyback capability and residency on the upgrade. Older hosts ignore
// this header and older containers receive an ordinary full job.
sockets.on('headers', (headers, request) => {
  const model = request.headers['x-bluewing-model'];
  if (typeof model === 'string')
    headers.push('X-Bluewing-Model: ' + (pool.has(model) ? 'hit' : 'miss'));
});
sockets.on('connection', (socket) => {
  let pending: ((bytes: Uint8Array) => void) | undefined;
  let started = false;
  const timer = setTimeout(() => {
    socket.terminate();
  }, 100_000);
  socket.on('error', () => {
    socket.terminate();
  });
  socket.on('close', () => {
    clearTimeout(timer);
    pending?.(new Uint8Array());
  });
  socket.on('message', (raw, binary) => {
    if (binary) {
      if (!pending || !Buffer.isBuffer(raw)) {
        socket.terminate();
        return;
      }
      const resolve = pending;
      pending = undefined;
      resolve(raw);
      return;
    }
    if (started || !Buffer.isBuffer(raw)) {
      socket.terminate();
      return;
    }
    started = true;
    let message: {
      key: string;
      size: number;
      task: ComputeTask | Work;
      indexed?: boolean;
    };
    try {
      message = JSON.parse(raw.toString('utf8')) as typeof message;
    } catch {
      socket.terminate();
      return;
    }
    const { key, size, task } = message;
    const read = (
      range: { begin: number; end: number } | { directory: true },
    ) =>
      new Promise<Uint8Array>((resolve, reject) => {
        if (socket.readyState !== 1) {
          reject(new Error('Disconnected'));
          return;
        }
        pending = resolve;
        socket.send(JSON.stringify(range));
      });
    void pool
      .run(
        key,
        size,
        task,
        (begin, end) => read({ begin, end }),
        message.indexed ? () => read({ directory: true }) : undefined,
      )
      .then(
        (bytes) => {
          if (socket.readyState !== 1) return;
          if (bytes.length > 8_000_000)
            socket.send(
              JSON.stringify({
                error: 'Result is too large. Request a smaller crop or page.',
              }),
            );
          else socket.send(bytes);
        },
        (error: unknown) => {
          if (error instanceof ModelMiss && socket.readyState === 1) {
            started = false;
            socket.send(JSON.stringify({ kind: 'miss' }));
            return;
          }
          if (socket.readyState === 1)
            socket.send(
              JSON.stringify({
                error: error instanceof Error ? error.message : 'Render failed',
                retryable: error instanceof RendererBusy,
              }),
            );
        },
      );
  });
});
server.listen(
  Number(process.env.PORT ?? 8080),
  process.env.BLUEWING_INTERNAL === '1' ? '0.0.0.0' : '127.0.0.1',
);
