import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { takeoffGuide } from '../../src/app/takeoff-guide';
import { accessKey } from './access-key';
import { projectMenu } from './workspace-actions';

const pixel =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
/** The page the guide tells agents to start from, filled in. */
const handoff = (draft: boolean, text: string) =>
  (/<!doctype html>[^]*<\/html>/.exec(takeoffGuide)?.[0] ?? '')
    .replace('{"draft": true}', `{"draft": ${String(draft)}}`)
    .replaceAll('base64,"', `base64,${pixel}"`)
    .replace(
      '</body>',
      `<h2>${text}</h2><script>document.body.textContent = 'Script ran'</script></body>`,
    );

test('an agent stores a handoff document and the project menu opens it', async ({
  page,
  baseURL,
  request,
}) => {
  const origin = String(baseURL);
  const file = origin.startsWith('https:')
    ? 'output/test-owner.txt'
    : 'output/local-owner.txt';
  const name = 'Handoff web ' + crypto.randomUUID().slice(0, 6);
  await page.goto('/');
  await (await accessKey(page)).fill((await readFile(file, 'utf8')).trim());
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page
    .getByRole('button', { name: 'Create project', exact: true })
    .click();
  await page.getByLabel('Project name').fill(name);
  await page.getByLabel('Project name').press('Enter');
  await expect(page.locator('.project-title')).toHaveText(name);
  await expect(page).toHaveURL(/project=/);
  const projectId = new URL(page.url()).searchParams.get('project') ?? '';
  const send = (path: string, method: string, body: object = {}) =>
    page.evaluate(
      async ([path, method, body]) => {
        const response = await fetch('/api/' + path, {
          method,
          headers: {
            'content-type': 'application/json',
            'x-bluewing-api': '1',
          },
          body,
        });
        return (await response.json()) as Record<string, string>;
      },
      [path, method, JSON.stringify(body)] as const,
    );

  const menu = projectMenu(page);
  await menu.click();
  await expect(page.getByText('No handoff stored yet')).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Open handoff from a file' }),
  ).toBeVisible();
  await page.keyboard.press('Escape');

  const { token = '', credential = '' } = await send('connections', 'POST', {
    label: 'Handoff check',
    writable: true,
  });
  try {
    const reply = await request.post('/mcp', {
      headers: {
        authorization: 'Bearer ' + token,
        accept: 'application/json, text/event-stream',
      },
      data: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'plan_upload', arguments: { projectId } },
      },
    });
    const link = /bwu_[\w-]{43}/.exec(await reply.text())?.[0] ?? '';
    const store = async (draft: boolean, text: string) => {
      const response = await request.put(
        `/api/projects/${projectId}/handoffs?takeoffId=main&draft=${String(draft)}`,
        {
          headers: { authorization: 'Bearer ' + link, 'x-bluewing-api': '1' },
          data: Buffer.from(handoff(draft, text)),
        },
      );
      expect(response.status()).toBe(200);
    };
    const row = page.getByRole('button', { name: /^Main handoff/ });
    const dialog = page.getByRole('dialog', { name: 'Main handoff' });
    const frame = page.frameLocator('iframe[title="Handoff document"]');
    await store(true, 'First version');
    await menu.click();
    await expect(row).toContainText('Draft');
    if (process.env.BLUEWING_SCREENSHOTS)
      await page.screenshot({ path: 'tmp/handoff-menu.png' });
    await row.click();
    await expect(dialog.getByRole('status')).toHaveText('Draft');
    await expect(
      frame.getByRole('heading', { name: 'First version' }),
    ).toBeVisible();
    // The site's own policy lets its styles and images in, but no scripts.
    const necessary = frame.getByAltText('Roof height note');
    const supporting = frame.getByAltText('Ceiling tag');
    await expect(necessary).toHaveJSProperty('naturalWidth', 1);
    await expect(supporting).toBeHidden();
    await frame.getByRole('radio', { name: 'All' }).check();
    await expect(supporting).toBeVisible();
    await expect(frame.getByText('Script ran')).toBeHidden();
    const saving = page.waitForEvent('download');
    await dialog.getByRole('button', { name: 'Download' }).click();
    const saved = await saving;
    expect(saved.suggestedFilename()).toBe(`${name} Main handoff.html`);
    expect(await readFile(await saved.path(), 'utf8')).toBe(
      handoff(true, 'First version'),
    );
    await dialog
      .getByRole('button', { name: 'Close handoff document' })
      .click();

    // The menu reads the list again, so a replaced document shows at once.
    await store(false, 'Second version');
    await menu.click();
    await expect(row).toContainText('Complete');
    await page.keyboard.press('Escape');
    // An old status must not look current when the list cannot be read.
    await page.route('**/handoffs', (route) => route.abort());
    await menu.click();
    await expect(
      page.getByText('Stored handoffs could not be loaded'),
    ).toBeVisible();
    await expect(row).toBeHidden();
    await page.unroute('**/handoffs');
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'More', exact: true }).click();
    await row.click();
    await expect(dialog.getByRole('status')).toHaveText('Complete');
    await expect(
      frame.getByRole('heading', { name: 'Second version' }),
    ).toBeVisible();
    if (process.env.BLUEWING_SCREENSHOTS)
      await page.screenshot({ path: 'tmp/handoff-phone.png' });
  } finally {
    await send('connections/' + credential, 'DELETE');
    await send(`projects/${projectId}/trash`, 'POST');
  }
});
