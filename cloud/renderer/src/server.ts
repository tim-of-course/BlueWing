import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';
import { WebSocketServer } from 'ws';
import type { ComputeTask } from '../../../src/cloud/jobs';
import { Pool, RendererBusy, type Reference } from './pool';

// This port is private to the render object. It has no bucket credentials,
// project API token, public route, arbitrary file path or Internet access.
const pool = new Pool(2);
const server = createServer((request, response) => {
  if (request.url !== '/model') {
    response.end('ready');
    return;
  }
  // A page of a calculation that is still open. The host sends the project
  // over a socket as usual after any other answer.
  void json(request)
    .then(async (body) => {
      const task = body as Reference;
      const bytes = await pool.reuse(task);
      if (bytes.length > 8_000_000) throw new Error('Result is too large');
      response.setHeader('x-bluewing-model', task.model).end(bytes);
    })
    .catch(() => response.writeHead(404).end());
});
const sockets = new WebSocketServer({
  server,
  path: '/compute',
  maxPayload: 16 * 1024 * 1024,
  perMessageDeflate: false,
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
      task: ComputeTask;
      indexed?: boolean;
    };
    try {
      message = JSON.parse(raw.toString('utf8')) as typeof message;
    } catch {
      socket.terminate();
      return;
    }
    const { key, size, task } = message;
    const read = (range: {
      begin?: number | undefined;
      end?: number | undefined;
      directory?: true;
    }) =>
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
        message.indexed
          ? (begin, end) => read({ directory: true, begin, end })
          : undefined,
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
