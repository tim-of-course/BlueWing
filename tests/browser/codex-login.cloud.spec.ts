import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

// Optional because the real Codex binary is not a Bluewing dependency.
// The app server and its file credential store use a disposable home.
if (process.env.BLUEWING_CODEX_CHECK === '1') {
  for (const relay of [false, true]) {
    test(
      'Codex OAuth reads a ' +
        (relay ? 'device' : 'hosted') +
        ' image and saves one private draft',
      async ({ page, baseURL }) => {
        const { verifyCodex } = await import('../../cloud/tests/codex.mjs');
        await verifyCodex({
          relay,
          async authorize(url, projectId) {
            const origin = new URL(String(baseURL)).origin;
            expect(new URL(url).origin).toBe(origin);
            const key = await readFile(
              origin.startsWith('https:')
                ? 'output/test-owner.txt'
                : 'output/local-owner.txt',
              'utf8',
            );
            const opened = await page.goto(url);
            expect(opened?.status()).toBe(200);
            await page.getByLabel('Access key').fill(key.trim());
            await page
              .getByRole('button', { name: 'Continue', exact: true })
              .click();
            await page
              .getByRole('combobox', { name: 'Share', exact: true })
              .selectOption(projectId);
            await page
              .getByRole('combobox', { name: 'Access', exact: true })
              .selectOption('draft');
            if (relay) await page.getByRole('checkbox').check();
            await page
              .getByRole('button', { name: 'Allow', exact: true })
              .click();
          },
        });
      },
    );
  }
}
