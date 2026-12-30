import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { accessKey } from './access-key';
import { openPanel } from './panels';

test('a hidden tab waits for edits and has them all, with an agent’s view and message, once shown', async ({
  page,
  baseURL,
}) => {
  const origin = String(baseURL);
  const file = origin.startsWith('https:')
    ? 'output/test-owner.txt'
    : 'output/local-owner.txt';
  const name = 'Hidden ' + crypto.randomUUID().slice(0, 6);
  // Playwright's pages are always visible.
  await page.addInitScript(() => {
    let state = 'visible';
    Object.defineProperty(document, 'visibilityState', { get: () => state });
    document.addEventListener('test:show', () => {
      state = state === 'visible' ? 'hidden' : 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
    });
  });
  const toggle = () =>
    page.evaluate(() => document.dispatchEvent(new Event('test:show')));
  await page.goto('/');
  await (await accessKey(page)).fill((await readFile(file, 'utf8')).trim());
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page
    .getByRole('button', { name: 'Create project', exact: true })
    .click();
  await page.getByLabel('Project name', { exact: true }).fill(name);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const sync = page.locator('.workspace-settings');
  await expect(sync).toHaveAttribute('data-sync', 'Live');
  await openPanel(page, 'Sheets');
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Import PDF', exact: true }).click();
  await (await chooser).setFiles('tests/fixtures/sheet-name-plan.pdf');
  const canvas = page.getByLabel('Drawing canvas', { exact: true });
  await expect(canvas).toHaveAttribute('data-sheet-id', /.+/);
  await expect(canvas).toHaveAttribute('aria-busy', 'false');
  const sheetId = await canvas.getAttribute('data-sheet-id');
  await openPanel(page, 'Wingman');
  const id = String(new URL(page.url()).searchParams.get('project'));

  // Test requests leave out secure cookies on the local HTTP origin.
  const cookie = (await page.context().cookies())
    .map(({ name, value }) => name + '=' + value)
    .join('; ');
  const headers = { origin, cookie, 'x-bluewing-api': '1' };
  const post = async (url: string, data: object) => {
    const reply = await page.request.post(url, { headers, data });
    expect(reply.ok(), await reply.text()).toBe(true);
    return (await reply.json()) as { revision: number; token: string };
  };
  const { token } = await post('/api/connections', {
    projectId: id,
    writable: true,
    label: name,
  });
  const mcp = async (tool: string, args: object) => {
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
        params: { name: tool, arguments: { projectId: id, ...args } },
      },
    });
    const text = await reply.text();
    expect(text).not.toContain('"isError":true');
  };
  let revision = 1;
  const rename = async (count: number) => {
    for (let i = 0; i < count; i++)
      ({ revision } = await post(`/api/projects/${id}/edit`, {
        expectedRevision: revision,
        operationId: crypto.randomUUID(),
        name: 'project.rename',
        payload: { name: `${name} at ${String(revision + 1)}` },
      }));
  };
  const reads: string[] = [];
  page.on('request', (request) => {
    if (/\/api\/projects\/[a-f0-9-]+\?after=\d+$/.test(request.url()))
      reads.push(request.url());
  });
  const title = page.locator('.project-title');

  await toggle();
  await rename(20);
  await mcp('sheet_render', {
    regions: [
      {
        sheetId,
        maxDimension: 400,
        bounds: { x: 100, y: 90, width: 192, height: 144 },
      },
    ],
    showInWingman: true,
    caption: 'Shared while hidden',
  });
  await mcp('wingman_send', {
    operationId: crypto.randomUUID(),
    text: 'Sent while hidden.',
  });
  // Chat is live. The project is not.
  await expect(page.getByText('Sent while hidden.')).toBeVisible();
  await expect(title).toHaveText(name);
  expect(reads).toEqual([]);

  await toggle();
  await expect(title).toHaveText(`${name} at ${String(revision)}`);
  // The view belongs to the work before the message.
  await page.getByText(/^Worked for/).click();
  await page.getByRole('button', { name: 'Rendered 1' }).click();
  await expect(page.getByText(/Shared while hidden/).first()).toBeVisible();
  expect(reads).toHaveLength(1);

  // A long absence catches up now and then, never from a whole project.
  await toggle();
  await rename(51);
  await expect.poll(() => reads.length).toBeGreaterThan(1);
  await page.waitForTimeout(500);
  // An edit announced during that read is read right after it.
  const before = reads.length;
  expect(before).toBeLessThanOrEqual(3);
  await toggle();
  await expect(title).toHaveText(`${name} at ${String(revision)}`);
  expect(reads).toHaveLength(before + 1);
  expect(reads.join()).not.toContain('after=-1');
  await rename(1);
  await expect(title).toHaveText(`${name} at ${String(revision)}`);
  await sync.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out' }).click();
});
