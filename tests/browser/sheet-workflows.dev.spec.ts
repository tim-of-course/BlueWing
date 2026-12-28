import { closeProject, projectMenu } from './workspace-actions';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { openPanel } from './panels';
import { startProject } from './takeoff';

test('browser projects stay usable when the last-project preference is unavailable', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const getItem = localStorage.getItem.bind(localStorage);
    const setItem = localStorage.setItem.bind(localStorage);
    Storage.prototype.getItem = function (key) {
      if (key === 'bluewing.lastProject')
        throw new DOMException('Preference unavailable', 'SecurityError');
      return getItem(key);
    };
    Storage.prototype.setItem = function (key, value) {
      if (key === 'bluewing.lastProject')
        throw new DOMException('Preference unavailable', 'QuotaExceededError');
      setItem(key, value);
    };
  });
  await startProject(page);
  await closeProject(page);
  await expect(
    page.getByRole('heading', { name: 'No project open', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Open project', exact: true }).click();
  await expect(page.locator('.sheet-row')).toHaveCount(1);
  await closeProject(page);
  await expect(
    page.getByRole('heading', { name: 'No project open', exact: true }),
  ).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: 'Open project', exact: true }).click();
  await expect(page.locator('.sheet-row')).toHaveCount(1);
});

test('sheet order, history, recent projects and dropped PDFs', async ({
  page,
}) => {
  await page.goto('/');
  await page
    .getByRole('button', { name: 'Create project', exact: true })
    .click();
  await page.getByLabel('Project name', { exact: true }).fill('Navigation job');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await openPanel(page, 'Sheets');
  const choosing = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Import PDF', exact: true }).click();
  await (await choosing).setFiles('tests/fixtures/sheet-name-plan.pdf');
  const canvas = page.getByLabel('Drawing canvas', { exact: true });
  await expect(page.locator('.sheet-row')).toHaveCount(2);
  const first = await canvas.getAttribute('data-sheet-id');
  if (!first) throw new Error('First sheet not displayed');
  await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
  const zoom = await canvas.getAttribute('data-camera-zoom');
  await page.keyboard.press('ArrowDown');
  await expect(canvas).not.toHaveAttribute('data-sheet-id', first);
  const second = await canvas.getAttribute('data-sheet-id');
  if (!second || !zoom) throw new Error('Sheet or zoom missing');
  await page.getByRole('button', { name: 'Previous viewed sheet' }).click();
  await expect(canvas).toHaveAttribute('data-sheet-id', first);
  await expect(canvas).toHaveAttribute('data-camera-zoom', zoom);
  await page.getByRole('button', { name: 'Next viewed sheet' }).click();
  await expect(canvas).toHaveAttribute('data-sheet-id', second);
  await page.locator('.sheet-row').first().click({ button: 'right' });
  await page
    .getByRole('menu', { name: 'Sheet actions' })
    .getByRole('menuitem')
    .first()
    .focus();
  await page.keyboard.press('ArrowDown');
  await expect(canvas).toHaveAttribute('data-sheet-id', second);
  await page.keyboard.press('Escape');
  await projectMenu(page).click();
  await page
    .getByLabel('Recent projects')
    .selectOption({ label: 'Navigation job' });
  await expect(canvas).toHaveAttribute('data-sheet-id', second);
  await expect(
    page.getByRole('button', { name: 'Previous viewed sheet' }),
  ).toBeEnabled();
  await page.keyboard.press('ArrowUp');
  await expect(canvas).toHaveAttribute('data-sheet-id', first);
  await page.getByLabel('Filter sheets and groups').fill('test');
  await page.keyboard.press('ArrowDown');
  await expect(canvas).toHaveAttribute('data-sheet-id', first);
  await page.getByLabel('Filter sheets and groups').fill('');
  const bytes = Array.from(
    await readFile('tests/fixtures/assessment-plan.pdf'),
  );
  await page.evaluate((data) => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File([new Uint8Array(data)], 'dropped.pdf', {
        type: 'application/pdf',
      }),
    );
    window.dispatchEvent(
      new DragEvent('drop', {
        dataTransfer: transfer,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, bytes);
  await expect(page.locator('.sheet-row')).toHaveCount(3);
  await closeProject(page);
  await page
    .getByLabel('Recent projects')
    .selectOption({ label: 'Navigation job' });
  await expect(page.locator('.sheet-row')).toHaveCount(3);
});

test('a missing recent project and a failed PDF batch explain what happened', async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      'bluewing.recentProjects',
      JSON.stringify([{ path: 'browser:missing', name: 'Missing job' }]),
    );
  });
  await page.goto('/');
  await page
    .getByRole('button', { name: 'Create project', exact: true })
    .click();
  await page.getByLabel('Project name', { exact: true }).fill('Current job');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await projectMenu(page).click();
  await page
    .getByLabel('Recent projects')
    .selectOption({ label: 'Missing job' });
  await expect(page.getByRole('alert')).toContainText(
    'Could not open recent project',
  );
  await expect(page.locator('.project-title')).toHaveText('Current job');
  await openPanel(page, 'Sheets');
  const choosing = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Import PDF', exact: true }).click();
  const valid = await readFile('tests/fixtures/assessment-plan.pdf');
  await (
    await choosing
  ).setFiles([
    { name: 'good.pdf', mimeType: 'application/pdf', buffer: valid },
    {
      name: 'broken.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('not a PDF'),
    },
    { name: 'later.pdf', mimeType: 'application/pdf', buffer: valid },
  ]);
  await expect(page.getByRole('alert')).toContainText(
    '1 earlier file was imported',
  );
  await expect(page.getByRole('alert')).toContainText('broken.pdf');
  await expect(page.getByRole('alert')).toContainText(
    '1 later file was not imported',
  );
  await expect(page.locator('.sheet-row')).toHaveCount(1);
});

test('many small PDFs import in order through a few workers, up to a damaged file', async ({
  page,
}) => {
  const workers: string[] = [];
  page.on('worker', (worker) => {
    if (worker.url().includes('render-worker')) workers.push(worker.url());
  });
  // Drawing a page makes its worker unfit for reuse, so only the opened sheet
  // may draw here. Page preparation waits for pointer or key input, which these
  // click events avoid, and the folded Sheets panel requests no thumbnails.
  const press = (name: string) =>
    page.getByRole('button', { name, exact: true }).dispatchEvent('click');
  await page.goto('/');
  await press('Create project');
  await page.getByLabel('Project name', { exact: true }).fill('Many files');
  await press('Save');
  const choosing = page.waitForEvent('filechooser');
  await press('Import PDF plans');
  const valid = await readFile('tests/fixtures/assessment-plan.pdf');
  const names = Array.from(
    { length: 12 },
    (_, index) => `A${String(101 + index)}`,
  );
  const pdf = (name: string, buffer: Buffer) => ({
    name: `${name}.pdf`,
    mimeType: 'application/pdf',
    buffer,
  });
  await (
    await choosing
  ).setFiles([
    ...names.map((name) => pdf(name, valid)),
    pdf('broken', Buffer.from('not a PDF')),
    pdf('later', valid),
  ]);
  await expect(page.getByRole('alert')).toContainText(
    '12 earlier files were imported. Could not import broken.pdf',
  );
  const rows = page.locator('.sheet-row');
  await expect(rows).toHaveCount(names.length);
  for (const [index, name] of names.entries())
    await expect(rows.nth(index)).toHaveAttribute(
      'aria-label',
      new RegExp(` · ${name}\\b`),
    );
  await expect(rows.first()).toHaveAttribute('aria-current', 'page');
  await expect(
    page.getByRole('button', { name: /^Pin Sheets\b/ }),
  ).toBeVisible();
  // The first two files, and a third if the opened sheet is still drawing.
  // Every later file, including the damaged one, reuses an idle worker.
  expect(workers.length).toBeLessThanOrEqual(3);
  // Each file is still its own undo step.
  await page.getByRole('button', { name: /^Undo/ }).first().click();
  await expect(rows).toHaveCount(names.length - 1);
});

test('recent projects and header fit with long project names', async ({
  page,
}) => {
  await page.setViewportSize({ width: 760, height: 800 });
  await page.addInitScript(() => {
    localStorage.setItem(
      'bluewing.recentProjects',
      JSON.stringify([
        {
          path: 'C:\\' + 'long-directory\\'.repeat(20) + 'job.bluewing',
          name: 'A very long project name '.repeat(10),
        },
      ]),
    );
  });
  await page.goto('/');
  const recent = page.getByLabel('Recent projects');
  await expect(recent).toBeVisible();
  await page
    .getByRole('button', { name: 'Create project', exact: true })
    .click();
  await page
    .getByLabel('Project name', { exact: true })
    .fill('A long project name '.repeat(12));
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await projectMenu(page).click();
  await expect(recent).toBeInViewport();
  expect(
    await recent.evaluate((element) => element.getBoundingClientRect().width),
  ).toBeLessThanOrEqual(240);
  const header = page.locator('.workspace-header');
  expect(
    await header.evaluate(
      (element) => element.scrollWidth <= element.clientWidth,
    ),
  ).toBe(true);
  await expect(page.getByRole('button', { name: 'Updates' })).toBeInViewport();
});
