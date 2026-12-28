import { expect, test, type Page } from '@playwright/test';
import type { Project } from '../../src/core/types';
import { drawWall } from './takeoff';
import { captureErrors, cli, mutate, startWingmanProject } from './wingman';
import { projectMenu, workspaceTab } from './workspace-actions';
import { camera, fits, tapPlan, touchInput } from './review-actions';

test.use({ hasTouch: true });

async function openPhone(page: Page) {
  await startWingmanProject(page, true);
  await drawWall(page);
  await page.getByRole('button', { name: 'Select (V)' }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Fit', exact: true }).tap();
  await expect(workspaceTab(page, 'plan')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(
    page.getByLabel('Drawing canvas', { exact: true }),
  ).toHaveAttribute('aria-busy', 'false');
}

test('review skips navigator rows and keeps a pending sheet rename in the editor', async ({
  page,
}) => {
  const errors = await captureErrors(page);
  await startWingmanProject(page, true);
  const row = page.locator('.sheet-row');
  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: /Rename sheet/ }).click();
  const name = page.getByLabel('Sheet name', { exact: true });
  await name.fill('A2 Floor plan');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(name).toBeVisible();
  await expect(name).toHaveValue('A2 Floor plan');
  await page.getByRole('button', { name: 'Save sheet' }).tap();
  await expect(row).toContainText('A2 Floor plan');
  await projectMenu(page).tap();
  await page.getByRole('button', { name: 'Return to review' }).tap();
  await expect(row).toHaveCount(0);
  await page.getByRole('button', { name: 'More', exact: true }).tap();
  await page.getByRole('button', { name: 'Open full editor' }).tap();
  await expect(row).toContainText('A2 Floor plan');
  expect(errors).toEqual([]);
});

test('mobile review keeps edits behind More and respects desktop panels and unfinished work', async ({
  page,
}) => {
  const errors = await captureErrors(page);
  await openPhone(page);
  const before = (await cli<Project>(page, 'project.inspect')).response;
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  await tapPlan(page, 215, 144);
  await expect(page.getByLabel('Selected takeoff item')).toContainText("24'");
  await page.keyboard.press('Delete');
  await page.keyboard.press('Control+z');
  await page.keyboard.press('l');
  await expect(button('Path (L)')).toBeHidden();
  await expect(button('Ask Wingman')).toBeVisible();
  await button('Clear selection').tap();
  const panelPreferences = () =>
    page.evaluate(() =>
      Object.keys(localStorage)
        .filter((k) => k.startsWith('bluewing.panel.'))
        .map((k) => [k, localStorage.getItem(k)]),
    );
  const original = await panelPreferences();
  for (const [width, height] of [
    [320, 568],
    [844, 390],
    [768, 1024],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await fits(page, '.workspace-header');
    await fits(page, '.review-tabs');
    await button('More').tap();
    await fits(page, '.project-menu .action-panel');
    await page.keyboard.press('Escape');
    await button('Choose sheet and takeoff').tap();
    await fits(page, '.review-sheets');
    await button('Close sheets').tap();
    await workspaceTab(page, '3d').tap();
    await fits(page, '.construction-toolbar');
    await button('Model filters').tap();
    await fits(page, '.model-options .action-panel');
    await button('Done').tap();
    await workspaceTab(page, 'wingman').tap();
    await fits(page, '.wingman-chat form');
    await workspaceTab(page, 'plan').tap();
  }
  expect(await panelPreferences()).toEqual(original);
  await button('More').tap();
  await button('Open full editor').tap();
  await expect(button('Path (L)')).toBeVisible();
  await projectMenu(page).tap();
  await button('Return to review').tap();
  await expect(workspaceTab(page, 'wingman')).toBeVisible();
  const after = (await cli<Project>(page, 'project.inspect')).response;
  expect(after.revision).toEqual(before.revision);
  expect(after.data.geometries).toEqual(before.data.geometries);

  await page.setViewportSize({ width: 1440, height: 900 });
  await button('Path (L)').click();
  await button('Fit').click();
  await tapPlan(page, 210, 205);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(button('Path (L)')).toBeVisible();
  await projectMenu(page).tap();
  await expect(button('Return to review')).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await projectMenu(page).tap();
  await button('Return to review').tap();
  await expect(workspaceTab(page, 'wingman')).toBeVisible();
  expect(errors).toEqual([]);
});

test('native touch pans through a selected path and pinches about the fingers without editing', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Multi-touch injection requires CDP.');
  await openPhone(page);
  const before = (await cli<Project>(page, 'project.inspect')).response;
  const start = await camera(page);
  const x = Math.round(start.x + 215 * start.zoom),
    y = Math.round(start.y + 144 * start.zoom);
  const touch = await touchInput(page);
  await touch('touchStart', [x, y]);
  await touch('touchMove', [x + 40, y + 20]);
  await touch('touchEnd');
  await expect
    .poll(async () => Math.round((await camera(page)).x - start.x))
    .toBe(40);
  const moved = await camera(page);
  expect(moved.y).toBeCloseTo(start.y + 20, 0);
  const anchorX = 186,
    anchorY = 320;
  await touch('touchStart', [anchorX - 45, anchorY], [anchorX + 45, anchorY]);
  await touch('touchMove', [anchorX - 90, anchorY], [anchorX + 90, anchorY]);
  await touch('touchEnd');
  const zoomed = await camera(page);
  expect(zoomed.zoom).toBeCloseTo(2 * moved.zoom, 2);
  expect((anchorX - zoomed.x) / zoomed.zoom).toBeCloseTo(
    (anchorX - moved.x) / moved.zoom,
    0,
  );
  expect((anchorY - zoomed.y) / zoomed.zoom).toBeCloseTo(
    (anchorY - moved.y) / moved.zoom,
    0,
  );
  await touch('touchStart', [x, y]);
  await touch('touchCancel');
  await page.getByRole('button', { name: 'Fit', exact: true }).tap();
  await tapPlan(page, 215, 144);
  await expect(page.getByLabel('Selected takeoff item')).toContainText("24'");
  expect((await cli<Project>(page, 'project.inspect')).response).toEqual(
    before,
  );
});

test('reviewing a different takeoff clears the prior selection without changing either takeoff', async ({
  page,
}) => {
  await openPhone(page);
  await mutate(page, 'takeoff.create', {
    id: 'phase2',
    name: 'East addition',
    kind: 'phase',
  });
  const before = (await cli<Project>(page, 'project.inspect')).response;
  await tapPlan(page, 215, 144);
  await expect(page.getByLabel('Selected takeoff item')).toBeVisible();
  const current = page.getByRole('button', {
    name: 'Choose sheet and takeoff',
  });
  await current.tap();
  const dialog = page.getByRole('dialog', { name: 'Sheets and takeoffs' });
  await dialog.getByLabel('Active takeoff').selectOption('phase2');
  await dialog.getByRole('button', { name: 'Close sheets' }).tap();
  await expect(current).toContainText('East addition');
  await expect(page.getByLabel('Selected takeoff item')).toBeHidden();
  await tapPlan(page, 215, 144);
  await expect(page.getByLabel('Selected takeoff item')).toBeHidden();
  await current.tap();
  await dialog.getByLabel('Active takeoff').selectOption('main');
  await dialog.getByRole('button', { name: 'Close sheets' }).tap();
  await tapPlan(page, 215, 144);
  await expect(page.getByLabel('Selected takeoff item')).toContainText("24'");
  expect((await cli<Project>(page, 'project.inspect')).response).toEqual(
    before,
  );
});

test('reopening a project on a phone starts on its plan even after leaving in 3D', async ({
  page,
}) => {
  const errors = await captureErrors(page);
  await openPhone(page);
  await workspaceTab(page, '3d').tap();
  await expect(workspaceTab(page, '3d')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.getByRole('button', { name: 'More', exact: true }).tap();
  await page.getByRole('button', { name: 'Close project', exact: true }).tap();
  const recent = page.getByLabel('Recent projects');
  await expect(recent).toBeVisible();
  await fits(page, '.empty-workspace');
  await recent.selectOption({ label: 'Wingman fixture' });
  await expect(workspaceTab(page, 'plan')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(
    page.getByLabel('Drawing canvas', { exact: true }),
  ).toHaveAttribute('data-sheet-id', /.+/);
  expect(errors).toEqual([]);
});

test('the sheet search and Wingman composer fit above an on-screen keyboard', async ({
  page,
}) => {
  await openPhone(page);
  const keyboard = async (height: number, offsetTop: number) => {
    await page.evaluate(
      ([h, top]) => {
        // Emulate a keyboard that reduces only the visible part of the page.
        const vv = window.visualViewport;
        if (!vv) throw new Error('No visual viewport');
        Object.defineProperties(vv, {
          height: { configurable: true, value: h },
          offsetTop: { configurable: true, value: top },
        });
        vv.dispatchEvent(new Event('resize'));
      },
      [height, offsetTop],
    );
  };
  const visibleAboveKeys = async (
    selector: string,
    height: number,
    offsetTop: number,
  ) => {
    await expect
      .poll(
        () =>
          page.locator(selector).evaluate(
            (element, bounds) => {
              const rect = element.getBoundingClientRect();
              return (
                rect.top >= bounds.offsetTop - 1 &&
                rect.bottom <= bounds.height + bounds.offsetTop + 1 &&
                rect.height > 24
              );
            },
            { height, offsetTop },
          ),
        { message: 'Keyboard covers ' + selector },
      )
      .toBe(true);
  };
  await page.getByRole('button', { name: 'Choose sheet and takeoff' }).tap();
  await page.getByRole('searchbox').focus();
  await keyboard(218, 45);
  await visibleAboveKeys('.review-search input', 218, 45);
  await visibleAboveKeys('.review-sheet-list button:first-child', 218, 45);
  await page.locator('.review-sheet-list button').first().tap();
  await expect(page.locator('.review-sheets')).toBeHidden();
  await keyboard(844, 0);
  await workspaceTab(page, 'wingman').tap();
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('What does this wall need?');
  for (const [height, offset] of [
    [434, 0],
    [300, 45],
    [186, 30],
  ] as const) {
    await keyboard(height, offset);
    await visibleAboveKeys('.wingman-chat textarea', height, offset);
    await visibleAboveKeys('.wingman-send', height, offset);
  }
  await keyboard(844, 0);
  await expect(input).toHaveValue('What does this wall need?');
  await workspaceTab(page, 'plan').tap();
  await fits(page, '.workspace-header');
});
