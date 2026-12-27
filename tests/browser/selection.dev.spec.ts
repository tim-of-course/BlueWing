import { writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { expectNoDiagnostics, expectNoSilentHolds } from '@solidjs/diagnostics';
import { captureBrowserArtifact } from '@solidjs/diagnostics/playwright';
import { pagePoint, startProject } from './takeoff';
import { moveTo, selectionWorkflow } from './selection';

test('paint selection, subtraction, reticle and collapsed toolbar stay usable', async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // Exercise the Sheets and Inspector controls together with the default pinned chat.
  await page.setViewportSize({ width: 1760, height: 720 });
  await startProject(page);
  const { artifact } = await captureBrowserArtifact(
    page,
    () => selectionWorkflow(page),
    { scenario: 'paint-selection-and-toolbar' },
  );
  await writeFile(
    testInfo.outputPath('solid-diagnostics.json'),
    JSON.stringify(artifact, null, 2),
  );
  expectNoDiagnostics(artifact);
  expectNoSilentHolds(artifact);
  expect(errors).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('canvas-reticle.png') });
});

test('a body drag moves the whole selection and preserves overlapping group totals', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1760, height: 800 });
  await startProject(page);
  const canvas = page.getByLabel('Drawing canvas', { exact: true });
  const selected = page.locator('.workspace-toolbar .muted');
  await canvas.press('Control+1');
  await page.getByRole('button', { name: 'Path (L)', exact: true }).click();
  for (const y of [100, 160, 220, 280]) {
    await pagePoint(page, 72, y);
    await pagePoint(page, 360, y);
    const finish = page.getByRole('button', { name: 'Finish', exact: true });
    await finish.click();
    await expect(finish).toBeHidden();
  }
  await page.getByRole('button', { name: 'Select (V)', exact: true }).click();
  async function drag(from: number, to: number) {
    await moveTo(page, 180, from);
    await page.mouse.down();
    await moveTo(page, 180, to);
    await page.mouse.up();
  }
  for (const [name, from, to, count] of [
    ['Upper', 80, 180, 2],
    ['Lower', 140, 300, 3],
  ] as const) {
    await drag(from, to);
    await expect(selected).toHaveText(`${String(count)} selected`);
    const input = page.getByLabel('New group name', { exact: true });
    await input.fill(name);
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(input).toHaveValue('');
  }
  await drag(80, 300);
  await expect(selected).toHaveText('4 selected');
  await drag(160, 190);
  await expect(page.getByText('2 of 4 selected items')).toBeVisible();
  await expect(page.getByText('3 of 4 selected items')).toBeVisible();
  await page.keyboard.down('Alt');
  await drag(115, 265);
  await page.keyboard.up('Alt');
  await expect(selected).toHaveText('1 selected');
  await expect(page.getByLabel('Item name', { exact: true })).toHaveValue(
    'Path 4',
  );
  await pagePoint(page, 180, 310);
  await expect(selected).toHaveText('1 selected');
});
