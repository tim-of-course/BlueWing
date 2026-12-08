import { writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import {
  expectNoDiagnostics,
  expectNoSilentHolds,
  expectRerunBudget,
} from '@solidjs/diagnostics';
import { captureBrowserArtifact } from '@solidjs/diagnostics/playwright';
import { startProject } from './takeoff';
import { scaleWorkflow } from './scale';

test('setting scale requires an open sheet', async ({ page }) => {
  await page.goto('/');
  await page
    .getByRole('button', { name: 'Create project', exact: true })
    .click();
  await page.getByLabel('Project name', { exact: true }).fill('No sheets');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(
    page.getByLabel('Active takeoff', { exact: true }),
  ).toBeVisible();
  await expect(page.locator('footer')).toContainText('No sheet open');
  const scaleTool = page.getByRole('button', {
    name: 'Set scale (R)',
    exact: true,
  });
  await expect(scaleTool).toBeDisabled();
  await expect(scaleTool).toHaveAttribute(
    'title',
    'Set scale (R) — open a sheet first',
  );
});

test('printed scale comes first and two-point calibration remains available', async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await startProject(page);
  const { artifact } = await captureBrowserArtifact(
    page,
    () => scaleWorkflow(page),
    { scenario: 'sheet-scale-methods' },
  );
  await writeFile(
    testInfo.outputPath('solid-diagnostics.json'),
    JSON.stringify(artifact, null, 2),
  );
  expect(artifact.attribution?.reruns.length).toBeGreaterThan(0);
  expectNoDiagnostics(artifact);
  expectNoSilentHolds(artifact);
  // Scale changes refresh selected measurements, the navigator and saved state.
  expectRerunBudget(artifact, 260);
  expect(errors).toEqual([]);
});
