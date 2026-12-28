import type { Page } from '@playwright/test';

/** The access key field, opened first where email sign-in is also set up. */
export async function accessKey(page: Page) {
  const field = page.getByLabel('Personal access key');
  await field.waitFor({ state: 'attached' });
  if (!(await field.isVisible()))
    await page.getByText('Use a personal access key').click();
  return field;
}
