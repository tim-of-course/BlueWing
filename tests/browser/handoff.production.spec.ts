import { expect, test } from '@playwright/test';
import { handoffWorkflow } from './handoff';

test('built app views standalone handoff HTML offline with isolated scripts', async ({
  page,
  browserName,
}) => {
  await page.goto('/');
  // Playwright WebKit's offline switch also rejects File.text() on local
  // files, even a two-byte in-memory Blob. Block HTTP(S) at the context
  // boundary instead, and check that opening the file needs no requests.
  const requests: string[] = [];
  if (browserName === 'webkit') {
    await page.context().route(/^https?:\/\//, async (route) => {
      requests.push(route.request().url());
      await route.abort('internetdisconnected');
    });
  } else await page.context().setOffline(true);
  await handoffWorkflow(page);
  expect(requests).toEqual([]);
  await expect(
    page.getByRole('heading', { name: 'No project open' }),
  ).toBeVisible();
});
