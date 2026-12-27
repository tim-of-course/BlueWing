// A real helper and a disposable loopback server. No live credentials.
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';

test(
  'a silent socket reconnects while an answering one stays connected',
  { timeout: 125_000 },
  async (t) => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    t.after(() => {
      for (const client of server.clients) client.terminate();
      server.close();
    });
    await once(server, 'listening');
    const { port } = server.address();
    let visits = 0,
      answered = 0;
    const done = new Promise((resolve, reject) => {
      server.on('connection', (socket) => {
        const n = ++visits;
        if (n > 2) reject(new Error('Responsive connection was replaced'));
        socket.on('message', (raw) => {
          if (raw.toString() !== 'ping') return;
          if (n === 1) return;
          socket.send('pong');
          if (++answered >= 2) resolve();
        });
      });
    });
    const device = spawn(
      process.execPath,
      [
        process.env.BLUEWING_TEST_DEVICE ??
          fileURLToPath(new URL('build/device.mjs', import.meta.url)),
        'http://127.0.0.1:' + port,
        randomUUID(),
      ],
      {
        windowsHide: true,
        env: { ...process.env, BLUEWING_MCP_TOKEN: 'bwm_' + randomUUID() },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    t.after(() => device.kill());
    await Promise.race([
      done,
      once(device, 'exit').then(() => {
        throw new Error('The helper stopped unexpectedly');
      }),
    ]);
    assert.equal(visits, 2);
    assert.equal(answered, 2);
  },
);
