import {
  closeProject,
  openTool,
  projectMenu,
  workspaceTab,
} from './workspace-actions';
import { expect, test, type Page } from '@playwright/test';
import type { WorkspaceViewSnapshot } from '../../src/app/wingman-types';
import type { Project, Recipe } from '../../src/core/types';
import { captureErrors, cli, mutate, startWingmanProject } from './wingman';

const assembly: Recipe = {
  id: 'review-assembly',
  name: 'Review assembly',
  category: 'Insulation',
  geometryKinds: ['path'],
  inputs: [],
  outputs: [
    {
      id: 'length',
      name: 'Length',
      materialId: 'review-material',
      unit: 'ft',
      formula: 'length',
      allowance: { wastePercent: 0 },
    },
  ],
};

async function setupReviewSource(page: Page) {
  await startWingmanProject(page, true);
  const canvas = page.getByLabel('Drawing canvas', { exact: true });
  const sheetId = await canvas.getAttribute('data-sheet-id');
  if (!sheetId) throw new Error('Expected an imported sheet');
  const geometryId = 'review-trace';
  await mutate(page, 'geometry.put', {
    id: geometryId,
    name: 'Review trace',
    sheetId,
    kind: 'path',
    points: [
      { x: 80, y: 100 },
      { x: 200, y: 150 },
    ],
  });
  return { canvas, geometryId, sheetId };
}

async function assignReviewAssembly(
  page: Page,
  geometryIds: string[],
  definition: Recipe = assembly,
) {
  await mutate(page, 'recipe.put', definition);
  await mutate(page, 'group.put', {
    id: `${definition.id}-group`,
    name: definition.name,
    geometryIds,
  });
  await mutate(page, 'assignment.put', {
    id: `${definition.id}-assignment`,
    groupId: `${definition.id}-group`,
    recipeId: definition.id,
    inputs: {},
    allowances: {},
  });
}

async function addReviewSheet(page: Page, sheetId: string) {
  const project = (await cli<Project>(page, 'project.inspect')).response.data;
  const sheet = project.sheets[sheetId];
  if (!sheet) throw new Error('Expected an imported sheet');
  const second = {
    ...sheet,
    id: 'second-review-sheet',
    name: 'Second review sheet',
  };
  delete second.calibration;
  await mutate(page, 'sheet.put', second);
  return second;
}

async function calibrateReviewSheet(page: Page, sheetId: string) {
  await mutate(page, 'sheet.calibrate', {
    id: sheetId,
    start: { x: 0, y: 0 },
    end: { x: 120, y: 0 },
    distance: { value: 10, unit: 'ft' },
  });
}

async function addReviewPath(
  page: Page,
  id: string,
  name: string,
  sheetId: string,
) {
  await mutate(page, 'geometry.put', {
    id,
    name,
    sheetId,
    kind: 'path',
    points: [
      { x: 160, y: 170 },
      { x: 250, y: 220 },
    ],
  });
}

async function openQuantities(page: Page) {
  await page.getByRole('button', { name: 'Quantities', exact: true }).click();
}

async function openReview(page: Page) {
  await openTool(page, 'Review');
  return page.getByRole('dialog', { name: 'Takeoff review' });
}

async function inspectView(page: Page) {
  return (await cli<{ main: WorkspaceViewSnapshot }>(page, 'wingman.inspect'))
    .response.data.main;
}

for (const start of [
  'plan',
  '3d',
  'split',
  'quantities',
  'filtered',
] as const) {
  test(`Review reveals and selects its source from ${start}`, async ({
    page,
  }) => {
    const errors = await captureErrors(page);
    const { canvas, geometryId } = await setupReviewSource(page);
    if (start === '3d' || start === 'split')
      await workspaceTab(page, start).click();
    if (start === 'quantities') {
      await workspaceTab(page, 'split').click();
      await page
        .getByRole('button', { name: 'Quantities', exact: true })
        .click();
      await expect(canvas).toBeHidden();
    }
    const hideGroup = page.getByRole('button', {
      name: /^Hide Review scope on /,
    });
    if (start === 'filtered') {
      await mutate(page, 'group.put', {
        id: 'review-scope',
        name: 'Review scope',
        geometryIds: [geometryId],
      });
      await mutate(page, 'recipe.put', assembly);
      await mutate(page, 'assignment.put', {
        id: 'review-assignment',
        groupId: 'review-scope',
        recipeId: assembly.id,
        inputs: {},
        allowances: {},
      });
      const filter = page.locator('details.category-filter').first();
      await filter.locator('summary').click();
      await filter.getByLabel('All', { exact: true }).uncheck();
      await filter.getByLabel('Uncategorized', { exact: true }).check();
      await filter.locator('summary').click();
      expect((await inspectView(page)).plan?.visibleGeometryIds).toEqual([]);
      await hideGroup.click();
      await expect(
        page.getByRole('button', { name: /^Show Review scope on / }),
      ).toBeVisible();
      const before = await inspectView(page);
      expect(before.plan?.categories).toEqual([null]);
      expect(before.plan?.visibleGeometryIds).toEqual([]);
    }
    expect((await inspectView(page)).context.selection).toEqual([]);
    const review = await openReview(page);
    await review.getByRole('button', { name: 'Path · Review trace' }).click();
    await review.getByRole('button', { name: 'Show on plan' }).click();
    await expect(review).toBeHidden();
    await expect(canvas).toBeVisible();
    await expect(
      workspaceTab(page, start === 'split' ? 'split' : 'plan'),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect
      .poll(async () => (await inspectView(page)).context.selection)
      .toEqual([geometryId]);
    const after = await inspectView(page);
    expect(after.plan?.visibleGeometryIds).toEqual([geometryId]);
    if (start === 'filtered') {
      await expect(hideGroup).toBeVisible();
      expect(after.plan?.categories).toBeUndefined();
    }
    expect(errors).toEqual([]);
  });
}

test('Review hides Show on plan for an assembly without source geometry', async ({
  page,
}) => {
  await setupReviewSource(page);
  await mutate(page, 'recipe.put', assembly);
  await mutate(page, 'review.mark', {
    id: 'review-mark',
    target: { kind: 'assembly', id: assembly.id },
    status: 'question',
    note: '',
  });
  const review = await openReview(page);
  await review
    .getByRole('button', { name: 'Assembly · Review assembly' })
    .click();
  await expect(
    review.getByRole('heading', { name: 'Assembly · Review assembly' }),
  ).toBeVisible();
  await expect(
    review.getByRole('button', { name: 'Show on plan' }),
  ).toHaveCount(0);
});

test('Quantities source returns from 3D to its selected item on the plan', async ({
  page,
}) => {
  const { canvas, geometryId, sheetId } = await setupReviewSource(page);
  await calibrateReviewSheet(page, sheetId);
  await assignReviewAssembly(page, [geometryId]);
  await workspaceTab(page, '3d').click();
  await expect(canvas).toBeHidden();
  await openQuantities(page);
  const attention = page.getByRole('group', { name: 'Needs attention' });
  await expect(
    attention.getByText('All drawn items are covered and calculated.'),
  ).toBeVisible();
  await attention
    .getByRole('button', { name: '1 not reviewed', exact: true })
    .click();
  const review = page.getByRole('dialog', { name: 'Takeoff review' });
  await review
    .getByRole('button', { name: 'Path · Review trace', exact: true })
    .click();
  await review
    .getByRole('button', { name: 'Mark reviewed', exact: true })
    .click();
  await expect(review.getByText('Everything is reviewed.')).toBeVisible();
  await review.getByRole('button', { name: 'Close', exact: true }).click();
  const coverage = page.getByRole('group', { name: 'Quantity coverage' });
  await expect(
    coverage.getByText('All drawn items are covered and calculated.'),
  ).toBeVisible();
  await expect(coverage.getByRole('button')).toHaveCount(0);
  const detail = page.locator('details.quantity-output').filter({
    has: page
      .locator('summary')
      .filter({ hasText: 'Review assembly / Length' }),
  });
  await expect(
    detail.getByRole('button', { name: 'Show on plan', exact: true }),
  ).toHaveAttribute('title', 'Show Length on plan');
  await detail
    .locator('summary')
    .getByText('Review assembly / Length', { exact: true })
    .click();
  const source = detail
    .getByRole('table', { name: 'Drawing contributions' })
    .getByRole('button', { name: 'Review trace', exact: true });
  await expect(source).toHaveAttribute('title', 'Show on plan');
  await source.click();
  await expect(workspaceTab(page, 'plan')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(canvas).toBeVisible();
  await expect
    .poll(async () => (await inspectView(page)).context.selection)
    .toEqual([geometryId]);
});

test('Quantities attention counts filter totals and reopen the selected Review item', async ({
  page,
}) => {
  const { canvas, sheetId } = await setupReviewSource(page);
  const unscaled = await addReviewSheet(page, sheetId);
  await calibrateReviewSheet(page, sheetId);
  await addReviewPath(page, 'unscaled-trace', 'Unscaled trace', unscaled.id);
  await addReviewPath(
    page,
    'missing-input-trace',
    'Missing input trace',
    sheetId,
  );
  await addReviewPath(page, 'complete-trace', 'Complete trace', sheetId);
  await assignReviewAssembly(page, ['unscaled-trace']);
  await assignReviewAssembly(page, ['missing-input-trace'], {
    ...assembly,
    id: 'area-assembly',
    name: 'Wall area assembly',
    inputs: [{ name: 'height', type: 'number', unit: 'ft' }],
    outputs: [
      {
        id: 'area',
        name: 'Wall area',
        materialId: 'review-wall-area',
        unit: 'ft2',
        formula: 'length * height',
        allowance: { wastePercent: 0 },
      },
    ],
  });
  await assignReviewAssembly(page, ['complete-trace'], {
    ...assembly,
    id: 'complete-assembly',
    name: 'Complete assembly',
    outputs: assembly.outputs.map((output) => ({
      ...output,
      name: 'Complete length',
      materialId: 'review-complete',
    })),
  });
  await mutate(page, 'review.mark', {
    id: 'height-question',
    target: { kind: 'geometry', id: 'missing-input-trace' },
    status: 'question',
    note: 'Check height',
  });
  await mutate(page, 'review.mark', {
    id: 'complete-flag',
    target: { kind: 'geometry', id: 'complete-trace' },
    status: 'needs-review',
    note: '',
  });
  await openQuantities(page);
  const attention = page.getByRole('group', { name: 'Needs attention' });
  const uncovered = attention.getByRole('button', {
    name: '1 drawn item is not in any quantity',
    exact: true,
  });
  await uncovered.click();
  await expect(
    page.getByRole('button', { name: 'Review trace', exact: true }),
  ).toBeVisible();
  await uncovered.click();
  await expect(
    page.getByRole('button', { name: 'Review trace', exact: true }),
  ).toBeHidden();
  const missing = attention.getByRole('button', {
    name: '1 missing input',
    exact: true,
  });
  await expect(missing).toHaveAttribute('title', 'Show only incomplete lines');
  const noScale = attention.getByRole('button', {
    name: '1 sheet without scale',
    exact: true,
  });
  const totals = page.getByRole('table', {
    name: 'Material totals',
    exact: true,
  });
  await expect(totals).toContainText('Complete length');
  await missing.click();
  await expect(totals).not.toContainText('Complete length');
  await expect(totals).toContainText(
    `Incomplete · Scale not set on ${unscaled.name}`,
  );
  await expect(totals).toContainText(
    "Incomplete · Missing input (set on group's assembly)",
  );
  await expect(
    page.getByText('Totals are incomplete. 2 lines need attention.'),
  ).toBeVisible();
  await noScale.click();
  await expect(totals).toContainText('Complete length');
  await expect(
    attention.getByRole('button', { name: '2 not reviewed', exact: true }),
  ).toBeVisible();
  await expect(
    attention.getByRole('button', {
      name: '1 flagged for review',
      exact: true,
    }),
  ).toBeVisible();
  await attention
    .getByRole('button', { name: '1 needs clarification', exact: true })
    .click();
  const review = page.getByRole('dialog', { name: 'Takeoff review' });
  const questionFilter = review.getByRole('button', {
    name: 'Needs clarification 1',
  });
  await expect(questionFilter).toHaveAttribute('aria-pressed', 'true');
  await expect(review.locator('.review-row')).toHaveCount(1);
  await questionFilter.click();
  await expect(review.locator('.review-row').first()).toContainText(
    'Needs clarification',
  );
  await expect(review.locator('.review-row').nth(1)).toContainText(
    'Flagged for review',
  );
  await expect(review.locator('.review-row')).toHaveCount(4);
  await questionFilter.click();
  await review
    .getByRole('button', { name: 'Path · Missing input trace' })
    .click();
  await review
    .getByRole('button', { name: 'Show on plan', exact: true })
    .click();
  await expect(canvas).toBeVisible();
  await expect
    .poll(async () => (await inspectView(page)).context.selection)
    .toEqual(['missing-input-trace']);
  await openReview(page);
  await expect(questionFilter).toHaveAttribute('aria-pressed', 'true');
  await expect(
    review.getByRole('heading', { name: 'Path · Missing input trace' }),
  ).toBeVisible();
  await expect(review.getByLabel('Review note')).toHaveValue('Check height');
});

test('Material totals Show on plan selects and frames the sources on the busiest sheet', async ({
  page,
}) => {
  const { canvas, geometryId, sheetId } = await setupReviewSource(page);
  const second = await addReviewSheet(page, sheetId);
  await calibrateReviewSheet(page, sheetId);
  await calibrateReviewSheet(page, second.id);
  await addReviewPath(
    page,
    'second-local-trace',
    'Second local trace',
    sheetId,
  );
  await addReviewPath(
    page,
    'other-sheet-trace',
    'Other sheet trace',
    second.id,
  );
  await assignReviewAssembly(page, [
    geometryId,
    'second-local-trace',
    'other-sheet-trace',
  ]);
  await page.getByRole('button', { name: second.name, exact: true }).click();
  await expect(canvas).toHaveAttribute('data-sheet-id', second.id);
  await openQuantities(page);
  const showLine = page
    .getByRole('table', { name: 'Material totals', exact: true })
    .getByRole('row', { name: /Length/ })
    .getByRole('button', { name: 'Show on plan', exact: true });
  await expect(showLine).toHaveAttribute('title', 'Show Length on plan');
  await showLine.click();
  await expect(canvas).toBeVisible();
  await expect(canvas).toHaveAttribute('data-sheet-id', sheetId);
  await expect
    .poll(async () => [...(await inspectView(page)).context.selection].sort())
    .toEqual([geometryId, 'second-local-trace'].sort());
  await expect(
    page.getByText(/Showing 2 of 3 sources on .+ · 1 on another sheet/, {
      exact: false,
    }),
  ).toBeVisible();
  await expect
    .poll(() =>
      canvas.evaluate((element) => {
        const x = Number(element.getAttribute('data-camera-x'));
        const y = Number(element.getAttribute('data-camera-y'));
        const zoom = Number(element.getAttribute('data-camera-zoom'));
        // The union of (80, 100)–(200, 150) and (160, 170)–(250, 220) centers at (165, 160).
        return Math.hypot(
          x + 165 * zoom - element.clientWidth / 2,
          y + 160 * zoom - element.clientHeight / 2,
        );
      }),
    )
    .toBeLessThan(2);
});

test('navigator keeps unrelated totals and focus through edits and record replacement', async ({
  page,
}) => {
  const errors = await captureErrors(page);
  const { sheetId, geometryId } = await setupReviewSource(page);
  await calibrateReviewSheet(page, sheetId);
  await addReviewPath(page, 'fixed', 'Fixed', sheetId);
  await mutate(page, 'group.put', {
    id: 'fixed-group',
    name: 'Fixed',
    geometryIds: ['fixed'],
  });
  const group = { id: 'moving', name: 'Moving', geometryIds: [geometryId] };
  await mutate(page, 'group.put', group);
  const fixed = page.locator('.group-row').filter({ hasText: 'Fixed' });
  const moving = page.locator('.group-row').filter({ hasText: 'Moving' });
  const total = moving.locator('small');
  await expect(total).toHaveAttribute('title', `Length: 10' 10"`);
  await fixed.focus();
  const nodes = await fixed.evaluateHandle((button) => [
    button,
    ...button.querySelectorAll('*'),
  ]);
  const path = {
    id: geometryId,
    name: 'Edited',
    sheetId,
    kind: 'path',
    points: [
      { x: 0, y: 0 },
      { x: 120, y: 0 },
    ],
  };
  await mutate(page, 'geometry.put', path);
  await expect(total).toHaveText("10'");
  await expect(fixed).toBeFocused();
  expect(
    await nodes.evaluate(
      (items) => items.filter((item) => !item.isConnected).length,
    ),
  ).toBe(0);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(total).toHaveText(`10' 10"`);
  await page.getByRole('button', { name: 'Redo', exact: true }).click();
  await expect(total).toHaveText("10'");
  expect(
    await nodes.evaluate((items) => items.every((item) => item.isConnected)),
  ).toBe(true);
  await mutate(page, 'geometry.put', { ...path, kind: 'count' });
  await expect(total).toHaveAttribute('title', 'Count: 2 ea');
  await mutate(page, 'group.put', {
    ...group,
    geometryIds: [geometryId, 'fixed'],
  });
  await expect(moving).toHaveAttribute(
    'title',
    'Moving · Counts, Paths · 0 assemblies',
  );
  await expect(total).toHaveText([`8' 6 15/16"`, '2 ea']);
  await mutate(page, 'geometry.delete', { id: geometryId });
  await expect(moving).toHaveAttribute(
    'aria-label',
    'Moving, 1 drawing objects',
  );
  await mutate(page, 'group.put', {
    ...group,
    name: 'Renamed',
    color: '#123456',
    geometryIds: ['fixed'],
  });
  await expect(
    page.locator('.group-row').filter({ hasText: 'Renamed' }),
  ).toHaveAttribute('title', 'Renamed · Paths · 0 assemblies');
  await mutate(page, 'takeoff.create', {
    id: 'phase',
    name: 'Phase',
    kind: 'phase',
  });
  const takeoff = page.getByLabel('Active takeoff');
  await takeoff.selectOption('phase');
  await expect(page.locator('.group-row')).toHaveCount(0);
  await takeoff.selectOption('main');
  await expect(page.locator('.group-row')).toHaveCount(2);
  expect(errors).toEqual([]);
});

test('navigator updates empty assembly kinds and sheet-local scale and membership', async ({
  page,
}) => {
  const { sheetId, geometryId } = await setupReviewSource(page);
  const second = await addReviewSheet(page, sheetId);
  await assignReviewAssembly(page, []);
  const row = page.locator('.group-row').filter({ hasText: assembly.name });
  await expect(row).toHaveAttribute(
    'title',
    'Review assembly · Paths · 1 assembly',
  );
  await mutate(page, 'recipe.put', {
    ...assembly,
    geometryKinds: ['count'],
    outputs: assembly.outputs.map((output) => ({
      ...output,
      unit: 'ea',
      formula: 'count',
    })),
  });
  await expect(row).toHaveAttribute(
    'title',
    'Review assembly · Counts · 1 assembly',
  );
  await mutate(page, 'assignment.delete', { id: assembly.id + '-assignment' });
  await expect(row).toHaveAttribute(
    'title',
    'Review assembly · No items yet · 0 assemblies',
  );
  await addReviewPath(page, 'other', 'Other', second.id);
  await mutate(page, 'group.members', {
    id: assembly.id + '-group',
    geometryIds: [geometryId, 'other'],
  });
  await expect(row).toHaveCount(2);
  const totals = row.locator('small');
  await expect(totals).toHaveText(['— ft', '— ft']);
  await calibrateReviewSheet(page, sheetId);
  await expect(totals).toHaveText([`10' 10"`, '— ft']);
  await expect(totals.last()).toHaveAttribute(
    'title',
    "Length needs a scale. Set this sheet's scale.",
  );
  await closeProject(page);
  await page
    .getByRole('button', { name: 'Create project', exact: true })
    .click();
  await page.getByLabel('Project name', { exact: true }).fill('Other project');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(projectMenu(page)).toHaveAttribute('title', 'Other project');
  await expect(page.locator('.group-row')).toHaveCount(0);
});
