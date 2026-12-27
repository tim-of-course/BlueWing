import { expect, test } from '@playwright/test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
      ['cloud/cli/bluewing-cloud.mjs', ...args],
      {
        env: {
          ...process.env,
          BLUEWING_CLOUD_HOME: dir,
          BLUEWING_CONNECTION: '',
        },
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
    await page
      .getByLabel('Personal access key')
      .fill((await readFile(key, 'utf8')).trim());
    await button('Sign in').click();
    await page.getByRole('button', { name: /Start with Wingman/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Set up Wingman' });
    if (await dialog.getByRole('combobox').count())
      await dialog.getByRole('combobox').selectOption('');
    const name = 'Remote agent ' + randomUUID().slice(0, 6);
    await dialog.getByLabel('New project name').fill(name);
    await button('Create and continue').click();
    await button('Terminal AI').click();
    const download = await page.request.get('/bluewing-cloud.mjs');
    expect((await download.text()).replaceAll('\r', '')).toBe(
      (await readFile('cloud/cli/bluewing-cloud.mjs', 'utf8')).replaceAll(
        '\r',
        '',
      ),
    );
    await dialog.getByRole('checkbox').check();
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
    await button('Create setup prompt').click();
    await expect(dialog.getByText(/Retrying this setup request/)).toBeVisible();
    await dialog.getByText('View prompt').click();
    const text = await dialog
      .getByLabel('prompt', { exact: true })
      .inputValue();
    const link = /bluewing-cloud connect (\S+)/.exec(text)?.[1];
    if (!link || new URL(link).origin !== new URL(String(baseURL)).origin)
      throw new Error('Expected the local pairing link');
    expect(text).toContain(new URL('/bluewing-cloud.mjs', link).href);
    expect(text).toContain('node ./bluewing-cloud.mjs connect ' + link);
    const { code } = await run('connect', link);
    await expect(dialog.locator('output')).toHaveText(String(code));
    await fits(page, '.wingman-setup');
    await button('Allow terminal').click();
    await expect(dialog.getByText('Terminal approved')).toBeVisible();
    paired = true;
    expect(await run('status')).toMatchObject({
      access: 'propose',
      project: name,
      devicesOnly: true,
    });
    await run('hello');
    await expect(dialog.getByText('New reply in Wingman')).toBeVisible();
    await button('Open Wingman').click();
    await expect(page.getByRole('log')).toContainText(
      'Hello from your terminal AI',
    );
  } finally {
    try {
      if (paired) await run('logout');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
