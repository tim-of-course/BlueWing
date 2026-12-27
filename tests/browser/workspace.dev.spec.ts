import type { Project } from '../../src/core/types';
import { startWingmanProject, cli, mutate } from './wingman';
import { projectMenu, workspaceTab } from './workspace-actions';
import { openPanel } from './panels';
import { writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import {
  expectNoDiagnostics,
  expectNoSilentHolds,
  expectRerunBudget,
} from '@solidjs/diagnostics';
import { captureBrowserArtifact } from '@solidjs/diagnostics/playwright';

test('sheet navigation responds without reactive diagnostics', async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'warning' || message.type() === 'error') {
      errors.push(message.text());
    }
  });
  // Keep the other two panes pinned. A project is open here, so the sheet
  // toggle also resizes a live viewport. Do not toggle Wingman at the same time.
  await page.setViewportSize({ width: 1760, height: 800 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Create project' }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await openPanel(page, 'Sheets');
  const sheets = page.locator(
    '.workspace-panel[data-side=left] > .workspace-panel-control',
  );
  const navigator = page.getByRole('complementary', { name: 'Sheets' });
  await expect(navigator).toBeVisible();

  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            resolve();
          }),
        );
      }),
  );
  const { artifact } = await captureBrowserArtifact(
    page,
    async () => {
      await sheets.click();
      await expect(sheets).toHaveAttribute('aria-expanded', 'false');
      await expect(navigator).toBeHidden();
      await sheets.press('Enter');
      await expect(sheets).toHaveAttribute('aria-expanded', 'true');
      await expect(navigator).toBeVisible();
    },
    { scenario: 'toggle-sheet-navigator' },
  );

  const artifactPath = testInfo.outputPath('solid-diagnostics.json');
  await writeFile(artifactPath, JSON.stringify(artifact, null, 2));
  await testInfo.attach('solid-diagnostics', {
    path: artifactPath,
    contentType: 'application/json',
  });
  // Nonempty attribution proves the browser is recording the app's runtime.
  expect(artifact.attribution?.reruns.length).toBeGreaterThan(0);
  expectNoDiagnostics(artifact);
  expectNoSilentHolds(artifact);
  // Two panel toggles update width, visibility, inert state, control labels and persisted preference.
  expectRerunBudget(artifact, 24, { scope: /^(?!canvas\.)/ });
  // The new landing screen has no panels. The test now also covers the
  // open project's two viewport resizes (camera, fit, plan and paint).
  expectRerunBudget(artifact, 10, { scope: /^canvas\./ });
  expect(errors).toEqual([]);
});

test('header menus and sheet search work from the keyboard with the tree folded', async ({
  page,
}) => {
  await startWingmanProject(page, true);
  const canvas = page.getByLabel('Drawing canvas', { exact: true });
  const first = Object.values(
    (await cli<Project>(page, 'project.inspect')).response.data.sheets,
  )[0];
  if (!first) throw new Error('Missing fixture sheet');
  await mutate(page, 'sheet.put', { ...first, name: 'A1.01 · Partitions' });
  await mutate(page, 'sheet.put', {
    ...first,
    id: 'second',
    name: 'A-202 · Interiors',
    order: 1,
  });
  await page
    .getByRole('button', { name: 'Collapse Sheets', exact: true })
    .click();
  await canvas.focus();
  await workspaceTab(page, 'split').click();
  await canvas.press('Control+k');
  const picker = page.getByRole('dialog', { name: 'Find a sheet' });
  const search = picker.getByRole('searchbox');
  await expect(search).toBeFocused();
  await search.fill('a202');
  await expect(picker.getByRole('button', { name: /Interiors/ })).toBeVisible();
  await search.press('Enter');
  await expect(picker).toBeHidden();
  await expect(canvas).toHaveAttribute('data-sheet-id', 'second');
  await expect(canvas).toBeFocused();
  await expect(workspaceTab(page, 'split')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  const jump = page.getByRole('button', { name: 'Find a sheet', exact: true });
  await jump.click();
  await search.fill('a101');
  await search.press('ArrowDown');
  await expect(
    picker.getByRole('button', { name: /Partitions/ }),
  ).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(picker).toBeHidden();
  await expect(jump).toBeFocused();
  await expect(canvas).toHaveAttribute('data-sheet-id', 'second');
  await jump.click();
  await search.fill('A101');
  await search.press('Escape');
  await expect(picker).toBeHidden();
  await expect(jump).toBeFocused();
  await projectMenu(page).press('Enter');
  await expect(
    page.getByRole('button', { name: 'Rename project' }),
  ).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(
    page.getByRole('button', { name: 'Open project', exact: true }),
  ).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(
    page.getByRole('button', { name: 'Record performance', exact: true }),
  ).toBeFocused();
  await page.keyboard.press('q');
  await expect(workspaceTab(page, 'split')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(canvas).toHaveAttribute('data-sheet-id', 'second');
  await page.keyboard.press('Escape');
  await expect(projectMenu(page)).toBeFocused();
  await page.getByRole('button', { name: 'Tools', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Assemblies', exact: true }),
  ).toBeVisible();
  await workspaceTab(page, 'plan').click();
  await expect(
    page.getByRole('button', { name: 'Assemblies', exact: true }),
  ).toBeHidden();
});
