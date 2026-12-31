import { expect, test } from '@playwright/test';
import { accessKey } from './access-key';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fits } from './review-actions';

test('an estimator approves a separate terminal and receives a real test greeting', async ({
  page,
  baseURL,
}) => {
  const dir = await mkdtemp(join(tmpdir(), 'wingman-'));
  const run = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [join(dir, 'bluewing-cloud.mjs'), ...args],
      {
        env: {
          ...process.env,
          BLUEWING_CLOUD_HOME: dir,
          BLUEWING_CONNECTION: '',
        },
        timeout: 45000,
        windowsHide: true,
      },
    );
    return JSON.parse(stdout) as Record<string, unknown>;
  };
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  let paired = false;
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    const key = String(baseURL).startsWith('https:')
      ? 'output/test-owner.txt'
      : 'output/local-owner.txt';
    await (await accessKey(page)).fill((await readFile(key, 'utf8')).trim());
    await button('Sign in').click();
    await page.getByRole('button', { name: /Start with Wingman/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Set up Wingman' });
    if (await dialog.getByRole('combobox').count())
      await dialog.getByRole('combobox').selectOption('');
    const name = 'Remote agent ' + randomUUID().slice(0, 6);
    await dialog.getByLabel('New project name').fill(name);
    await button('Create and continue').click();
    const download = await page.request.get('/bluewing-cloud.mjs');
    expect((await download.text()).replaceAll('\r', '')).toBe(
      (await readFile('cloud/cli/bluewing-cloud.mjs', 'utf8')).replaceAll(
        '\r',
        '',
      ),
    );
    await writeFile(join(dir, 'bluewing-cloud.mjs'), await download.body());
    await page.route(
      '**/api/pairings/*',
      async (route) => {
        await route.fulfill({
          status: 503,
          json: { error: 'Transient outage' },
        });
      },
      { times: 1 },
    );
    await button('Terminal AI').click();
    await expect(dialog.getByText(/Retrying this setup request/)).toBeVisible();
    await dialog.getByText('View prompt').click();
    const text = await dialog
      .getByLabel('prompt', { exact: true })
      .inputValue();
    await dialog.getByRole('button', { name: 'My AI chat' }).click();
    await expect(dialog.getByLabel('prompt', { exact: true })).toHaveValue(
      /--wait --chat/,
    );
    await dialog
      .getByRole('button', { name: 'In Wingman', exact: true })
      .click();
    await expect(dialog.getByLabel('prompt', { exact: true })).toHaveValue(
      text,
    );
    const link = /node \.\/bluewing-cloud\.mjs connect (\S+) --wait/.exec(
      text,
    )?.[1];
    if (!link || new URL(link).origin !== new URL(String(baseURL)).origin)
      throw new Error('Expected the local pairing link');
    expect(text).toContain(new URL('/bluewing-cloud.mjs', link).href);
    expect(text).toContain('node ./bluewing-cloud.mjs connect ' + link);
    await button('Open Wingman').click();
    const connecting = run('connect', link, '--wait');
    void connecting.catch(() => undefined);
    await page
      .getByRole('log')
      .getByRole('button', { name: 'Connect AI app' })
      .click();
    await button('Terminal AI').click();
    await expect(dialog.getByText(/Its setup code/)).toBeVisible();
    const live = dialog.getByLabel(
      'Allow live edits, new projects and uploads',
    );
    await expect(live).toBeChecked();
    if (test.info().project.name === 'firefox') await live.uncheck();
    await dialog.getByText('Connection options').click();
    await dialog.getByLabel('Devices and cached results only').check();
    await fits(page, '.wingman-setup');
    // Simulate a lost response after the approval was committed.
    await page.route('**/api/pairings/*', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.abort();
    });
    await button('Allow terminal').click();
    paired = true;
    expect(await connecting).toMatchObject({
      approved: true,
      project: name,
      greeting: true,
    });
    expect(await run('status')).toMatchObject({
      access: test.info().project.name === 'firefox' ? 'propose' : 'edit',
      project: name,
      devicesOnly: true,
    });
    await expect(dialog.getByText('New reply in Wingman')).toBeVisible();
    await button('Open Wingman').click();
    await expect(page.getByRole('log')).toContainText(
      'Hello from your terminal AI',
    );
    const waiting = run('listen', '--after', '1', '--seconds', '20');
    const status = page.locator('.wingman');
    await expect(status).toHaveAttribute('data-listening', 'true');
    await expect(page.locator('.wingman-status')).toHaveCount(0);
    await expect(page.locator('.wingman-route')).toHaveCount(0);
    await button('My AI chat').click();
    expect(await waiting).toMatchObject({ chatOnly: true });
    await expect(button('My AI chat')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByLabel('Message', { exact: true })).toBeHidden();
    await button('In Wingman').click();
    await expect(status).toHaveAttribute('data-listening', 'false');
    await expect(button('Copy resume prompt')).toBeVisible();
  } finally {
    try {
      if (paired) await run('logout');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
