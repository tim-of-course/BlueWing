import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { accessKey } from './access-key';

test('an owner trashes the open project, other tabs hear of it, and it can be recovered', async ({
  page,
  baseURL,
}) => {
  const file = String(baseURL).startsWith('https:')
    ? 'output/test-owner.txt'
    : 'output/local-owner.txt';
  const name = 'Trash web ' + crypto.randomUUID().slice(0, 6);
  await page.goto('/');
  await (await accessKey(page)).fill((await readFile(file, 'utf8')).trim());
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page
    .getByRole('button', { name: 'Create project', exact: true })
    .click();
  await page.getByLabel('Project name').fill(name);
  await page.getByLabel('Project name').press('Enter');
  const title = (tab: Page) => tab.locator('.project-title');
  await expect(title(page)).toHaveText(name);
  await expect(page).toHaveURL(/project=/);
  const link = page.url();

  const other = await page.context().newPage();
  await other.goto(link);
  const sync = other.locator('.workspace-settings');
  await expect(sync).toHaveAttribute('data-sync', 'Live');

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const modal = page.getByRole('dialog', { name: 'Workspace settings' });
  await modal.getByLabel('Find a project').fill(name);
  const row = modal.locator('.cloud-row', { hasText: name });
  await row.getByRole('button', { name: 'Delete', exact: true }).click();
  await row.getByRole('button', { name: 'Move to trash' }).click();
  await modal.getByText(/^Trashed \(\d+\)$/).click();
  await expect(row).toContainText('Will be deleted on');
  await expect(row.getByRole('button', { name: 'Open' })).toHaveCount(0);
  await expect(page).not.toHaveURL(/project=/);
  const recent = page.getByLabel('Recent projects').locator('option');
  await expect(recent.filter({ hasText: name })).toHaveCount(0);
  if (process.env.BLUEWING_SCREENSHOTS)
    await page.screenshot({ path: 'tmp/trashed.png' });

  await expect(sync).toHaveAttribute('data-sync', 'Project deleted', {
    timeout: 30_000,
  });
  await expect(other.getByRole('alert')).toHaveText('Project deleted');

  await row.getByRole('button', { name: 'Recover' }).click();
  await expect(modal.getByRole('status')).toHaveText(name + ' was recovered.');
  await row.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(title(page)).toHaveText(name);
  // The other tab carries on when someone returns to it.
  await other.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(sync).toHaveAttribute('data-sync', 'Live');
});
