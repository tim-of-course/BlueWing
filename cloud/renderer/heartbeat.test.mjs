// A real helper and a disposable loopback server. No live credentials.
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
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

// cloud/src/devices.ts asks this to tell a slow helper from one that is gone.
test(
  'a helper with a job in progress still answers a question at once',
  { timeout: 20_000 },
  async (t) => {
    let started;
    const working = new Promise((resolve) => {
      started = resolve;
    });
    // The PDF request never finishes, so neither does the job.
    const http = createServer(() => {
      started();
    });
    const server = new WebSocketServer({ server: http });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    t.after(() => {
      for (const client of server.clients) client.terminate();
      http.closeAllConnections();
      http.close();
    });
    const projectId = randomUUID();
    const device = spawn(
      process.execPath,
      [
        process.env.BLUEWING_TEST_DEVICE ??
          fileURLToPath(new URL('build/device.mjs', import.meta.url)),
        'http://127.0.0.1:' + http.address().port,
        projectId,
      ],
      {
        windowsHide: true,
        env: {
          ...process.env,
          BLUEWING_MCP_TOKEN: 'bwm_' + randomUUID(),
          BLUEWING_SLOTS: '1',
        },
        stdio: 'ignore',
      },
    );
    t.after(() => device.kill());
    const [socket] = await once(server, 'connection');
    const said = [];
    socket.on('message', (raw) => said.push(raw.toString()));
    const task = {
      kind: 'text',
      mode: 'source',
      sheet: { assetId: 'a', pageIndex: 0 },
    };
    socket.send(
      JSON.stringify({
        kind: 'compute',
        jobId: randomUUID(),
        fingerprint: 'f',
        job: { projectId, revision: 1, task },
      }),
    );
    await working;
    assert.ok(said.some((text) => text.startsWith('bases:')));
    const jobId = randomUUID();
    const start = Date.now();
    socket.send(
      JSON.stringify({ kind: 'model', jobId, job: { workId: 'none' } }),
    );
    while (!said.includes('miss:' + jobId)) await once(socket, 'message');
    assert.ok(Date.now() - start < 1000);
  },
);
