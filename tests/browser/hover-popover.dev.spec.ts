import { writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import {
  expectNoDiagnostics,
  expectNoSilentHolds,
  expectRerunBudget,
} from '@solidjs/diagnostics';
import { captureBrowserArtifact } from '@solidjs/diagnostics/playwright';
import { openPanel } from './panels';
import { moveTo } from './selection';
import { drawWall, pagePoint, startProject } from './takeoff';

test('Select hover shows measurements and base materials, and dismisses on interaction', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' || message.text().includes('[STRICT_'))
      errors.push(message.text());
  });
  await page.setViewportSize({ width: 1760, height: 800 });
  await startProject(page);
  await drawWall(page);
  await openPanel(page, 'Inspector');
  const select = page.getByRole('button', { name: 'Select (V)', exact: true });
  const path = page.getByRole('button', { name: 'Path (L)', exact: true });
  const popover = page.locator('.hover-popover');
  const { artifact } = await captureBrowserArtifact(
    page,
    async () => {
      await select.click();
      await moveTo(page, 180, 144);
      await expect(popover).toBeVisible();
      await expect(popover).toHaveAttribute('aria-hidden', 'true');
      await expect(popover).toHaveCSS('pointer-events', 'none');
      await expect(popover.getByText('Path 1', { exact: true })).toBeVisible();
      await expect(popover.getByText("24'", { exact: true })).toBeVisible();
      await expect(
        popover.getByText('No materials attached', { exact: true }),
      ).toBeVisible();
      await expect(popover).toContainText(
        'Add this item to a group with an assembly.',
      );
      const anchor = await popover.boundingBox();
      await moveTo(page, 200, 144);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => {
              resolve();
            }),
          ),
      );
      expect(await popover.boundingBox()).toEqual(anchor);

      await page.mouse.down();
      await expect(popover).toBeHidden();
      await page.mouse.up();
      await page.getByLabel('New group name', { exact: true }).fill('Walls');
      await page.getByRole('button', { name: 'Add', exact: true }).click();
      await page
        .getByRole('combobox', { name: 'Assembly to assign', exact: true })
        .selectOption('wall-area');
      await page
        .getByRole('button', { name: 'Assign assembly', exact: true })
        .click();
      await page.getByLabel('height', { exact: true }).fill('8');
      await page
        .getByRole('button', { name: 'Save assignment', exact: true })
        .click();
      await expect(
        page.getByRole('button', {
          name: 'Discard unsaved changes',
          exact: true,
        }),
      ).toBeHidden();
      await select.click();
      await moveTo(page, 180, 144);
      await expect(popover.locator('.object-material-heading')).toContainText(
        'Wall area',
      );
      await expect(popover.locator('.object-material-row')).toContainText(
        '192 ft²',
      );
      await expect(popover).toContainText(
        'Base qty for this item · before waste & rounding',
      );

      // Switch tools without pointer or keyboard events on the canvas.
      await path.evaluate((button: HTMLButtonElement) => {
        button.click();
      });
      await expect(popover).toBeHidden();
      await select.evaluate((button: HTMLButtonElement) => {
        button.click();
      });
      await expect(select).toHaveAttribute('aria-pressed', 'true');
      await expect(popover).toBeHidden();
      await moveTo(page, 200, 144);
      await expect(popover).toBeVisible();

      await page.keyboard.press('Escape');
      await expect(popover).toBeHidden();
      await pagePoint(page, 180, 144);
      const inspector = page.getByRole('complementary', {
        name: 'Inspector',
        exact: true,
      });
      await expect(
        inspector.getByRole('heading', { name: 'Materials', exact: true }),
      ).toBeVisible();
      await expect(inspector.locator('.object-material-row')).toContainText(
        '192 ft²',
      );

      await path.click();
      await moveTo(page, 180, 144);
      // Allow the cold dwell and a frame to elapse before checking suppression.
      await page.waitForTimeout(350);
      await expect(popover).toBeHidden();
    },
    { scenario: 'canvas-hover-materials' },
  );
  await writeFile(
    info.outputPath('solid-diagnostics.json'),
    JSON.stringify(artifact, null, 2),
  );
  expect(artifact.attribution?.reruns.length).toBeGreaterThan(0);
  expectNoDiagnostics(artifact);
  expectNoSilentHolds(artifact);
  // Three shows and their dismissals can update the summary. Pointer motion within a path cannot.
  expectRerunBudget(artifact, 8, { scope: 'canvas.hoverSummary' });
  expect(errors).toEqual([]);
});

test('hover on an unscaled path explains how to set scale', async ({
  page,
}) => {
  await startProject(page);
  await page.getByRole('button', { name: 'Path (L)', exact: true }).click();
  await pagePoint(page, 72, 144);
  await expect(
    page.getByText('Scale not set — lengths appear after Set scale (R).', {
      exact: true,
    }),
  ).toBeVisible();
  await pagePoint(page, 360, 144);
  await page.getByRole('button', { name: 'Finish', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Finish', exact: true }),
  ).toBeHidden();
  await page.getByRole('button', { name: 'Select (V)', exact: true }).click();
  await moveTo(page, 180, 144);
  await expect(page.locator('.hover-popover')).toContainText(
    'Scale not set — press R to set',
  );
});
