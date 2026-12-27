import { closeProject, workspaceTab } from './workspace-actions';
import { expect, type Page } from '@playwright/test';
import { openPanel } from './panels';

// Choosing a tool can trade the Sheets pane for the wider Inspector.
// Wait for its ResizeObserver and paint before aiming at exact drawing points.
export async function actualSize(page: Page) {
  const canvas = page.getByLabel('Drawing canvas', { exact: true });
  await canvas.press('Control+1');
  await expect
    .poll(() =>
      canvas.evaluate((element: HTMLCanvasElement) => {
        const box = element.getBoundingClientRect();
        return (
          element.width === Math.round(box.width * devicePixelRatio) &&
          element.height === Math.round(box.height * devicePixelRatio) &&
          Math.abs(Number(element.dataset.cameraZoom) - 1) < 1e-8
        );
      }),
    )
    .toBe(true);
}

export async function pagePoint(
  page: Page,
  x: number,
  y: number,
  exact = false,
): Promise<void> {
  const canvas = page.getByLabel('Drawing canvas', { exact: true });
  const position = await canvas.evaluate(
    (element, point) => {
      const box = element.getBoundingClientRect();
      return {
        x:
          box.x +
          Number(element.getAttribute('data-camera-x')) +
          point.x * Number(element.getAttribute('data-camera-zoom')),
        y:
          box.y +
          Number(element.getAttribute('data-camera-y')) +
          point.y * Number(element.getAttribute('data-camera-zoom')),
      };
    },
    { x, y },
  );
  if (exact) {
    // Exact grid fixtures use fractional PointerEvents rather than OS-rounded
    // mouse positions. Ordinary drawing workflows retain native mouse input.
    const pointer = {
      clientX: position.x,
      clientY: position.y,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      button: 0,
      shiftKey: true,
    };
    await canvas.dispatchEvent('pointerdown', { ...pointer, buttons: 1 });
    await canvas.dispatchEvent('pointerup', { ...pointer, buttons: 0 });
  } else await page.mouse.click(position.x, position.y);
}

export async function startProject(page: Page): Promise<void> {
  await page.goto('/');
  await page
    .getByRole('button', { name: 'Create project', exact: true })
    .click();
  await page
    .getByLabel('Project name', { exact: true })
    .fill('Workflow fixture');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await openPanel(page, 'Sheets');
  const choosing = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Import PDF', exact: true }).click();
  await (await choosing).setFiles('tests/fixtures/assessment-plan.pdf');
  await expect(
    page.getByLabel('Drawing canvas', { exact: true }),
  ).toHaveAttribute('data-sheet-id', /.+/);
  await expect(
    page.getByLabel('Drawing canvas', { exact: true }),
  ).toHaveAttribute('aria-busy', 'false');
}

export async function drawWall(page: Page): Promise<void> {
  await page
    .getByRole('button', { name: 'Set scale (R)', exact: true })
    .click();
  await page.getByRole('button', { name: 'Custom ratio', exact: true }).click();
  await page.getByLabel('Real distance', { exact: true }).fill('6');
  await page.getByRole('button', { name: 'Apply scale', exact: true }).click();
  await expect(
    page.getByRole('dialog', { name: 'Set sheet scale' }),
  ).toBeHidden();
  // Use one CSS pixel per page unit so WebKit's pointer rounding cannot
  // alter the independent printed-scale fixture measurements.
  await page.getByRole('button', { name: 'Path (L)', exact: true }).click();
  await actualSize(page);
  await pagePoint(page, 72, 144);
  await pagePoint(page, 360, 144);
  await page.getByRole('button', { name: 'Finish', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Finish', exact: true }),
  ).toBeHidden();
}

export async function calculateAndReopen(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Select (V)', exact: true }).click();
  await pagePoint(page, 180, 210);
  await expect(page.getByText('0 selected', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Quantities', exact: true }).click();
  const advisory = page.getByText('1 drawn item is not in any quantity', {
    exact: true,
  });
  const source = page
    .locator('.quantities')
    .getByRole('button', { name: 'Path 1', exact: true });
  await expect(source).toBeHidden();
  await advisory.click();
  await expect(page.getByText('No group (1)', { exact: true })).toBeVisible();
  await source.click();
  await expect(
    page.getByLabel('Drawing canvas', { exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel('Item name', { exact: true })).toHaveValue(
    'Path 1',
  );
  await page.getByLabel('New group name', { exact: true }).fill('Walls');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page
    .getByRole('combobox', { name: 'Assembly to assign', exact: true })
    .selectOption('wall-area');
  await page
    .getByRole('button', { name: 'Assign assembly', exact: true })
    .click();
  await page.getByLabel('height', { exact: true }).fill('8');
  await page.getByLabel('layers (scalar)', { exact: true }).fill('2');
  await page.getByLabel('layers (scalar)', { exact: true }).press('Tab');
  await page
    .getByRole('button', { name: 'Save assignment', exact: true })
    .click();
  await page.getByRole('button', { name: 'Quantities', exact: true }).click();
  await expect(advisory).toBeHidden();
  await expect(
    page.getByRole('table', { name: 'Material totals' }),
  ).toContainText('384 ft²');
  await page.getByLabel('Waste (%)', { exact: true }).fill('10');
  await page.getByLabel('Waste (%)', { exact: true }).press('Tab');
  await page
    .getByLabel('Quantity per package (ft²) (optional)', { exact: true })
    .fill('32');
  await page
    .getByLabel('Quantity per package (ft²) (optional)', { exact: true })
    .press('Tab');
  await page
    .getByRole('button', { name: 'Save assignment', exact: true })
    .click();
  await expect(
    page.getByRole('table', { name: 'Material totals' }),
  ).toContainText('448 ft²');
  await page
    .locator('details.quantity-output > summary')
    .filter({ hasText: 'Wall area' })
    .click();
  await expect(page.getByText('14', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(
    page.getByRole('table', { name: 'Material totals' }),
  ).toContainText('384 ft²');
  await page.getByRole('button', { name: 'Redo', exact: true }).click();
  await expect(
    page.getByRole('table', { name: 'Material totals' }),
  ).toContainText('448 ft²');
  const packageSize = page.getByLabel('Quantity per package (ft²) (optional)', {
    exact: true,
  });
  await packageSize.fill('');
  await packageSize.press('Tab');
  await page
    .getByRole('button', { name: 'Save assignment', exact: true })
    .click();
  await expect(
    page.getByRole('table', { name: 'Material totals' }),
  ).toContainText('422.4 ft²');
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(packageSize).toHaveValue('32');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export CSV', exact: true }).click();
  // WebKit replaces spaces with underscores in suggested download names.
  expect((await download).suggestedFilename()).toMatch(
    /^Workflow[ _]fixture-main\.csv$/,
  );
  await closeProject(page);
  await expect(
    page.getByRole('heading', { name: 'No project open', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Open project', exact: true }).click();
  await expect(
    page.getByRole('table', { name: 'Material totals' }),
  ).toContainText('448 ft²');
  await expect(
    page.getByRole('button', { name: 'Undo', exact: true }),
  ).toBeDisabled();

  await workspaceTab(page, 'plan').click();
  await page.getByRole('button', { name: 'Area (F)', exact: true }).click();
  for (const [x, y] of [
    [72, 144],
    [360, 144],
    [360, 324],
    [72, 324],
  ] as const)
    await pagePoint(page, x, y);
  await page.getByRole('button', { name: 'Finish', exact: true }).click();
  await page.getByLabel('New group name', { exact: true }).fill('Floor');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page
    .getByRole('combobox', { name: 'Assembly to assign', exact: true })
    .selectOption('floor-area');
  await openPanel(page, 'Sheets', 'peek');
  await expect(
    page.getByRole('button', { name: 'Floor, 1 drawing objects', exact: true }),
  ).toContainText('ft²');
  await page
    .getByRole('button', { name: 'Assign assembly', exact: true })
    .click();
  // The fixture hovered Sheets to inspect Floor. Wait until that peek has closed
  // before returning to page coordinates that lie under the panel.
  await expect(
    page.locator('.workspace-panel[data-side="left"][data-peeking="true"]'),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Quantities', exact: true }).click();
  const floorQuantity = page
    .getByRole('table', { name: 'Material totals' })
    .getByRole('row')
    .filter({ hasText: 'floor-finish' })
    .getByRole('cell')
    .nth(1);
  await expect(floorQuantity).toContainText('ft²');
  // WebKit rounds mouse locations to CSS pixels at fit zoom. Exact page-coordinate
  // arithmetic is checked by the core and native CLI fixtures; this checks drawing.
  expect(
    Math.abs(
      Number.parseFloat((await floorQuantity.innerText()).replaceAll(',', '')) -
        360,
    ),
  ).toBeLessThan(2);
  await workspaceTab(page, 'plan').click();
  const drawingGroup = page.getByLabel('Add new items to', { exact: true });
  const drawIntoFloor = page.getByRole('button', {
    name: 'Draw into Floor',
    exact: true,
  });
  const stopAdding = page.getByRole('button', {
    name: 'Stop adding to group',
    exact: true,
  });
  // Floor is both the inspected group and the drawing target here.
  await expect(drawingGroup).not.toHaveValue('');
  await expect(page.getByText('New items will join Floor.')).toBeVisible();
  await expect(drawIntoFloor).toHaveCount(0);
  await stopAdding.click();
  await expect(drawingGroup).toHaveValue('');
  await expect(
    page.getByText("New items won't have materials until added to a group."),
  ).toBeVisible();
  // Stopping keeps Floor inspected, so it can be made the target again.
  await drawIntoFloor.click();
  await expect(drawingGroup).not.toHaveValue('');
  await stopAdding.click();
  await expect(drawingGroup).toHaveValue('');
  await expect(drawIntoFloor).toBeVisible();
  await page.getByRole('button', { name: 'Count (C)', exact: true }).click();
  for (const [x, y] of [
    [100, 200],
    [180, 200],
    [270, 200],
  ] as const)
    await pagePoint(page, x, y);
  await page.getByRole('button', { name: 'Finish', exact: true }).click();
  await page.getByLabel('New group name', { exact: true }).fill('Fixtures');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page
    .getByRole('combobox', { name: 'Assembly to assign', exact: true })
    .selectOption('count');
  await openPanel(page, 'Sheets', 'peek');
  await expect(
    page.getByRole('button', {
      name: 'Fixtures, 1 drawing objects',
      exact: true,
    }),
  ).toContainText('3 ea');
  await page
    .getByRole('button', { name: 'Assign assembly', exact: true })
    .click();
  await page.getByRole('button', { name: 'Quantities', exact: true }).click();
  await expect(
    page.getByRole('table', { name: 'Material totals' }),
  ).toContainText('3 ea');
}
