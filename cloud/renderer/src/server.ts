import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { Readable } from 'node:stream';
import { json } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { WebSocketServer } from 'ws';
import type { ComputeTask } from '../../../src/cloud/jobs';
import { readLines } from '../../../src/cloud/project-stream';
import {
  ProjectServer,
  type At,
  type ServerRequest,
} from '../../src/project-server';
import { NotOpen, Pool, RendererBusy, type Reference } from './pool';

// This port is private to the render object. It has no bucket credentials,
// project API token, public route, arbitrary file path or Internet access.
const pool = new Pool(2);
const projects = new ProjectServer();
/** Organizations never share this process when it holds large projects. */
async function answer(request: IncomingMessage, response: ServerResponse) {
  if (request.url === '/load') {
    const lines = readLines(
      Readable.toWeb(request) as ReadableStream<Uint8Array>,
    );
    response.end(JSON.stringify(await projects.load(lines)));
  } else if (request.url === '/project') {
    const input = (await json(request)) as ServerRequest;
    response.end(JSON.stringify(await projects.run(input)));
  } else if (request.url === '/outline') {
    const outline = projects.outline((await json(request)) as At);
    if (outline) response.end(JSON.stringify(outline));
    else response.writeHead(404).end();
  } else if (request.url === '/read') {
    const lines = projects.read((await json(request)) as At);
    if (!lines) response.writeHead(404).end();
    else
      await pipeline(
        Readable.from(
          (function* () {
            for (const line of lines) yield line + '\n';
          })(),
        ),
        response,
      );
  } else if (request.url === '/hold') {
    const lines: string[] = [];
    const input = Readable.toWeb(request) as ReadableStream<Uint8Array>;
    for await (const line of readLines(input)) lines.push(line);
    await pool.hold(String(request.headers['x-bluewing-model']), lines);
    response.end();
  } else if (request.url === '/model') {
    const task = (await json(request)) as Reference;
    // A project this process holds, or a calculation that is still open. The
    // host sends the project over a socket as usual after a miss.
    const text = projects.modelText(task.model, task);
    try {
      const bytes = await (text ? pool.open(task, text) : pool.reuse(task));
      if (bytes.length > 8_000_000)
        throw new Error('Result is too large. Request a smaller crop or page.');
      response.setHeader('x-bluewing-model', task.model).end(bytes);
    } catch (error) {
      // The name tells the host that this renderer can load a project by name.
      if (task.from) response.setHeader('x-bluewing-model', task.model);
      const busy = error instanceof RendererBusy;
      const missing = !text && (!task.from || error instanceof NotOpen);
      response
        .writeHead(busy ? 429 : missing ? 404 : 422)
        .end(error instanceof Error && task.from ? error.message : undefined);
    }
  } else response.end('ready');
}
const server = createServer((request, response) => {
  void answer(request, response).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Request failed');
    if (response.headersSent) response.destroy();
    else response.writeHead(500).end();
  });
});
// An import arrives at the speed of the user's connection.
server.requestTimeout = 600_000;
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
