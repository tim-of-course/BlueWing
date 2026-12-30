import { readFile } from 'node:fs/promises';
import { expect, test, type APIResponse } from '@playwright/test';
import { largeProject, upload } from '../../cloud/tests/large-model.mjs';
import { studioPdf } from '../../cloud/tests/studio-plan.mjs';
import { createProject } from '../../src/core/geometry';
import type { Assembly } from '../../src/core/types';
import { accessKey } from './access-key';
import { openPanel } from './panels';

test('a large project opens, edits, reopens and estimates for an agent in the tab', async ({
  page,
  baseURL,
}) => {
  const origin = String(baseURL);
  const path = origin.startsWith('https:')
    ? 'output/test-owner.txt'
    : 'output/local-owner.txt';
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  await (await accessKey(page)).fill((await readFile(path, 'utf8')).trim());
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Create project', exact: true }),
  ).toBeVisible();

  // Test requests leave out secure cookies on the local HTTP origin.
  const cookie = (await page.context().cookies())
    .map(({ name, value }) => name + '=' + value)
    .join('; ');
  const headers = { origin, cookie, 'x-bluewing-api': '1' };
  const json = async <T>(reply: APIResponse) => {
    expect(reply.ok(), await reply.text()).toBe(true);
    return (await reply.json()) as T;
  };
  const post = async <T>(url: string, data: unknown, type?: string) =>
    json<T>(
      await page.request.post(url, {
        headers: { ...headers, ...(type ? { 'content-type': type } : {}) },
        data,
      }),
    );
  const library = await json<{ assemblies: Record<string, Assembly> }>(
    await page.request.get('/api/library', { headers }),
  );
  const id = crypto.randomUUID();
  const assetId = crypto.randomUUID();
  const name = 'Large web ' + id.slice(0, 6);
  const project = largeProject(
    createProject(name, id),
    assetId,
    library,
    30_000,
  );
  await post('/api/imports/' + id, { begin: true, name });
  const pdf = studioPdf();
  const asset = `/api/projects/${id}/assets/${assetId}`;
  await post(asset + '/start', { name: 'Plan.pdf', bytes: pdf.length });
  const part = await json(
    await page.request.put(asset + '/1', { headers, data: pdf }),
  );
  await post(asset + '/complete', { parts: [part] });
  await post('/api/imports/' + id, upload(project), 'application/x-ndjson');

  const settings = page
    .locator('.workspace-settings[data-sync="Live"]')
    .getByRole('button', { name: 'Settings', exact: true });
  const canvas = page.getByLabel('Drawing canvas', { exact: true });
  const open = async () => {
    const start = Date.now();
    await page.goto('/?project=' + id);
    await expect(settings).toBeVisible({ timeout: 60_000 });
    await expect(canvas).toHaveAttribute('data-sheet-id', /.+/);
    await expect(canvas).toHaveAttribute('aria-busy', 'false');
    console.log('Opened in', Date.now() - start, 'ms');
  };
  await open();

  await settings.click();
  const modal = page.getByRole('dialog', { name: 'Workspace settings' });
  await modal.getByRole('button', { name: 'Agents', exact: true }).click();
  await modal.getByLabel('Use this tab for my agents').check();
  await modal.getByRole('button', { name: 'Close', exact: true }).click();
  const { token } = await post<{ token: string }>('/api/connections', {
    projectId: id,
    writable: true,
    label: name,
  });
  const estimate = async (args: object) => {
    const reply = await page.request.post('/mcp', {
      headers: {
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer ' + token,
        'mcp-protocol-version': '2025-11-25',
      },
      data: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'estimate', arguments: { projectId: id, ...args } },
      },
    });
    const text = await reply.text();
    const line = text.startsWith('{')
      ? text
      : (text
          .split('\n')
          .find((row) => row.startsWith('data:'))
          ?.slice(5) ?? '');
    const { result } = JSON.parse(line) as {
      result: { content: { text: string }[]; isError?: boolean };
    };
    const value = result.content[0]?.text ?? '';
    expect(result.isError, value).toBeFalsy();
    return JSON.parse(value) as {
      source: string;
      revision: number;
      data: unknown;
    };
  };
  const phase = { name: 'totals', takeoffId: 'phase-1' };
  const start = Date.now();
  const near = await estimate({ ...phase, compute: 'device' });
  console.log('The tab estimated in', Date.now() - start, 'ms');
  expect(near.source).toBe('web');
  const far = await estimate({ ...phase, compute: 'cloud' });
  expect(far.data).toEqual(near.data);

  await openPanel(page, 'Sheets');
  const chooser = page.waitForEvent('filechooser');
  const saved = page.waitForResponse((reply) => reply.url().endsWith('/edit'));
  await page.getByRole('button', { name: 'Import PDF', exact: true }).click();
  await (await chooser).setFiles('tests/fixtures/sheet-name-plan.pdf');
  expect((await saved).status()).toBe(200);
  await expect(settings).toBeVisible();
  // The tab holds the new revision, so it can still answer.
  const next = await estimate({ ...phase, compute: 'device' });
  expect(next.source).toBe('web');
  expect(next.revision).toBe(1);

  await open();
  const sheets = await page.request.get('/api/projects/' + id, {
    headers: { ...headers, 'x-bluewing-catch-up-v1': '1' },
  });
  const state = await json<{ revision: number }>(sheets);
  expect(state.revision).toBe(1);
  expect(errors).toEqual([]);
});
