import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { expect, test, type Page } from '@playwright/test';
import { createProject } from '../../src/core/geometry';
import {
  projectSchemaSql,
  recordChanges,
} from '../../src/platform/storage-model';
import { studioPdf, width, height } from '../../cloud/tests/studio-plan.mjs';
import { openPanel } from './panels';
import { indexBlock, unpackIndex } from '../../src/pdf/seek-index';

async function verifyDirectory(page: Page, pdf: Uint8Array) {
  const projectId = new URL(page.url()).searchParams.get('project');
  expect(projectId).toBeTruthy();
  const base = '/api/projects/' + String(projectId);
  const bytes = await page.evaluate(async (path) => {
    const state = (await (await fetch(path)).json()) as {
      snapshot: { sheets: Record<string, { assetId: string }> };
    };
    const id = Object.values(state.snapshot.sheets)[0]?.assetId;
    const response = await fetch(path + '/assets/' + String(id) + '/directory');
    if (response.status !== 200)
      throw new Error(
        'Directory unavailable (' + String(response.status) + ')',
      );
    return Array.from(new Uint8Array(await response.arrayBuffer()));
  }, base);
  const blocks = unpackIndex(Uint8Array.from(bytes));
  expect(blocks.size).toBeGreaterThan(1);
  expect(blocks.has(0)).toBe(true);
  for (const [block, bytes] of blocks) {
    const original = pdf.subarray(block * indexBlock, (block + 1) * indexBlock);
    expect(
      Buffer.from(bytes.subarray(0, original.length)).equals(original),
    ).toBe(true);
  }
}

test('signed-in editor, browser device, MCP, live sync and reopen share the same project', async ({
  page,
  baseURL,
  request,
  browserName,
}, info) => {
  const origin = String(baseURL);
  const path = origin.startsWith('https:')
    ? 'output/test-owner.txt'
    : 'output/local-owner.txt';
  const name = 'Web check ' + crypto.randomUUID().slice(0, 6);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  await page
    .getByLabel('Personal access key')
    .fill((await readFile(path, 'utf8')).trim());
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page
    .getByRole('button', { name: 'Create project', exact: true })
    .click();
  await page.getByLabel('Project name', { exact: true }).fill(name);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Cloud · Live' }),
  ).toBeVisible();
  await openPanel(page, 'Sheets');
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Import PDF', exact: true }).click();
  await (await chooser).setFiles('tests/fixtures/sheet-name-plan.pdf');
  const canvas = page.getByLabel('Drawing canvas', { exact: true });
  await expect(canvas).toHaveAttribute('data-sheet-id', /.+/);
  await expect(canvas).toHaveAttribute('aria-busy', 'false');
  const sheetId = await canvas.getAttribute('data-sheet-id');
  await page
    .getByRole('button', { name: 'AI Page Naming', exact: true })
    .click();
  const naming = page.getByRole('dialog', { name: 'AI Page Naming' });
  const task = naming.getByLabel('AI page naming task');
  await expect(task).toHaveValue(/project_list.*sheet_titles/s);
  await expect(task).toHaveValue(/read-only.*canEdit.*project_edit/s);
  await expect(task).toHaveValue(/canPropose.*work_start.*work_edit.*workId/s);
  await naming.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Cloud · Live' }).click();
  const modal = page.getByRole('dialog', { name: 'Cloud workspace' });
  await modal.getByRole('button', { name: 'Agents', exact: true }).click();
  await expect(modal.getByLabel('MCP endpoint')).toHaveValue(origin + '/mcp');
  await modal.getByLabel('Use this tab for my agents').check();
  const projectId = await modal.getByLabel('Project access').inputValue();
  expect(projectId).toMatch(/^[a-f0-9-]{36}$/);
  await modal.getByLabel('Key name').fill(name);
  await modal.getByLabel('Key permission').selectOption('draft');
  await modal.getByLabel('Devices and cached results only').check();
  await modal.getByRole('button', { name: 'Create key' }).click();
  let token = await modal.getByLabel(/Copy this private key/).inputValue();
  await expect(
    modal
      .locator('.cloud-row')
      .filter({ hasText: name })
      .filter({ hasText: 'Devices and cache only' }),
  ).toHaveCount(1);
  await modal.getByRole('button', { name: 'Close', exact: true }).click();
  const mcp = async (tool: string, args: Record<string, unknown>) => {
    const response = await request.post('/mcp', {
      headers: {
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer ' + token,
        'mcp-protocol-version': '2025-11-25',
      },
      data: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: tool,
          arguments:
            tool === 'library_read' || tool === 'project_list'
              ? args
              : { projectId, ...args },
        },
      },
    });
    const text = await response.text();
    const message = JSON.parse(
      text.startsWith('{')
        ? text
        : (text
            .split('\n')
            .find((l) => l.startsWith('data:'))
            ?.slice(5) ?? '{}'),
    ) as {
      result?: {
        content: { text?: string; type: string }[];
        isError?: boolean;
      };
    };
    const result = message.result?.content[0]?.text ?? '';
    if (!result || message.result?.isError)
      throw new Error('Tool ' + tool + ' failed ' + result.slice(0, 160));
    return JSON.parse(result) as Record<string, unknown>;
  };
  await expect(
    page.getByRole('button', { name: 'Cloud · Live' }),
  ).toBeVisible();
  expect((await mcp('project_list', {})).cloudJobsAllowed).toBe(false);
  await openPanel(page, 'Wingman');
  const region = {
    sheetId,
    maxDimension: 712,
    bounds: { x: 100, y: 90, width: 192, height: 144 },
  };
  const render = await mcp('sheet_render', {
    regions: [region],
    compute: 'device',
    showInWingman: true,
    caption: 'Review the floor plan',
  });
  expect(render.source).toBe('web');
  const survey = await mcp('sheet_survey', {
    regions: [{ sheetId }, { sheetId, bounds: region.bounds }],
    compute: 'device',
    columns: 2,
    maxDimension: 800,
  });
  expect(survey).toMatchObject({
    source: 'web',
    columns: 2,
    tiles: [
      { tile: 1, sheetId },
      { tile: 2, sheetId, bounds: region.bounds },
    ],
  });
  expect(
    await mcp('sheet_render', {
      regions: [{ ...region, jpegQuality: 82 }],
      compute: 'device',
    }),
  ).toMatchObject({ source: 'web', pixelToPage: render.pixelToPage });
  const fitted = await mcp('sheet_render', {
    regions: [
      { sheetId, maxDimension: 2048, maxImageBytes: 16384, jpegQuality: 95 },
    ],
    compute: 'device',
  });
  expect(fitted.source).toBe('web');
  expect(fitted.reduced).toBe(true);
  expect(fitted.imageBytes).toBeGreaterThan(0);
  expect(fitted.imageBytes).toBeLessThanOrEqual(16384);
  expect(fitted.width).toBeLessThan(2048);
  await expect(page.getByText(/Review the floor plan/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Swap to agent view' }).click();
  await page.getByRole('button', { name: 'Return to your view' }).click();
  await mcp('wingman_send', {
    operationId: crypto.randomUUID(),
    text: 'Please check this location.',
    view: {
      ...region,
      revision: render.revision,
      takeoffId: 'main',
      caption: 'Electrical detail',
    },
  });
  await page
    .getByRole('button', { name: 'Open view: Electrical detail' })
    .click();
  await page.getByRole('button', { name: 'Return to your view' }).click();
  const content = await mcp('sheet_text', { sheetId, compute: 'device' });
  expect(content.source).toBe('web');
  const titles = await mcp('sheet_titles', {
    sheetIds: [sheetId],
    compute: 'device',
  });
  expect(titles.sheets).toMatchObject([
    { source: 'web', sheetId, text: expect.stringMatching(/PLAN/) },
  ]);
  const locations = await mcp('sheet_find', {
    sheetIds: [sheetId],
    needle: 'PLAN',
    compute: 'device',
  });
  expect(locations.sheets).toMatchObject([{ source: 'web', hasText: true }]);
  const screened = await mcp('sheet_search', {
    terms: ['FlOoR', 'plan'],
    limit: 1,
    compute: 'device',
  });
  expect(screened).toMatchObject({
    next: 1,
    sources: { web: 1 },
    total: 2,
    checked: 1,
    matches: [{ sheetId }],
  });
  const last = await mcp('sheet_search', {
    terms: ['plan'],
    offset: screened.next,
    revision: screened.revision,
    compute: 'device',
  });
  expect(last).toMatchObject({ next: null, sources: { web: 1 }, checked: 1 });
  const lines = await mcp('sheet_lines', { sheetId, compute: 'device' });
  expect(lines.source).toBe('web');
  const detail = await mcp('sheet_inspect', {
    sheetId,
    compute: 'device',
    limit: 5,
  });
  expect(detail).toMatchObject({
    source: 'web',
    sheetId,
    data: { labels: { text: expect.stringMatching(/PLAN/) } },
  });
  const activeEstimate = await mcp('estimate', {
    name: 'coverage',
    compute: 'device',
  });
  expect(activeEstimate).toMatchObject({
    source: 'web',
    modelSync: 'current',
    revision: render.revision,
  });
  const { work } = await mcp('work_start', {
    operationId: crypto.randomUUID(),
    agents: [
      { agent: 'Model check', takeoffId: 'main', scope: 'Partition', sheetId },
    ],
  });
  const { workId } = (work as [{ workId: string }])[0];
  const assembly = await mcp('library_read', { assemblyId: 'steel-wall' });
  await mcp('work_edit', {
    workId,
    operationId: crypto.randomUUID(),
    expectedRevision: 0,
    commands: [
      {
        name: 'sheet.scale',
        payload: {
          id: sheetId,
          paper: { value: 0.25, unit: 'in' },
          real: { value: 1, unit: 'ft' },
        },
      },
      {
        name: 'geometry.put',
        payload: {
          id: 'wall',
          name: 'Partition',
          kind: 'path',
          sheetId,
          points: [
            { x: 20, y: 50 },
            { x: 260, y: 50 },
          ],
        },
      },
      {
        name: 'group.put',
        payload: { id: 'walls', name: 'Walls', geometryIds: ['wall'] },
      },
      {
        name: 'assembly.put',
        payload: {
          ...assembly,
          id: 'recipe',
          wallTemplate: { ...(assembly.wallTemplate as object), height: 10 },
        },
      },
      {
        name: 'assignment.put',
        payload: {
          id: 'assignment',
          groupId: 'walls',
          recipeId: 'recipe',
          inputs: {},
          allowances: {},
        },
      },
    ],
  });
  const model = await mcp('construction_render', {
    workId,
    preset: 'front',
    displayMode: 'framing',
    compute: 'device',
    width: 720,
    height: 500,
  });
  expect(model).toMatchObject({
    source: 'web',
    modelSync: 'snapshot',
    revision: 1,
    workId,
    visibleTraces: 1,
    complete: true,
  });
  const impact = await mcp('work_review', {
    workId,
    expectedRevision: 1,
    quantities: true,
    compute: 'device',
  });
  expect(impact).toMatchObject({
    source: 'web',
    revision: 1,
    liveRevision: render.revision,
    workId,
    data: {
      changed: true,
      quantityChanges: expect.arrayContaining([
        expect.objectContaining({ before: 0 }),
      ]),
    },
  });
  await page.getByRole('button', { name: 'Cloud · Live' }).click();
  await modal.getByRole('button', { name: 'Agents', exact: true }).click();
  await modal.getByText('Review agent drafts', { exact: true }).click();
  const review = modal.getByRole('button', { name: 'Review', exact: true });
  // A successful review can be a revision ahead of the browser. Keep the
  // revision-bound discard available without enabling a blind approval.
  await page.route(
    '**/api/projects/*/proposals/*',
    async (route) => {
      // Playwright's Node client cannot decode Firefox's negotiated zstd.
      const response = await route.fetch({
        headers: {
          ...(await route.request().allHeaders()),
          'accept-encoding': 'identity',
        },
      });
      const data = (await response.json()) as { liveRevision: number };
      await route.fulfill({
        response,
        json: { ...data, liveRevision: data.liveRevision + 1 },
      });
    },
    { times: 1 },
  );
  await review.click();
  await expect(modal.getByText(/Preview unavailable/)).toBeVisible();
  await expect(
    modal.getByRole('button', { name: 'Apply draft' }),
  ).toBeDisabled();
  await modal.getByRole('button', { name: 'Discard draft' }).click();
  await expect(
    modal.getByRole('button', { name: 'Confirm discard' }),
  ).toBeEnabled();
  // A transient room failure on a cold draft must not require a second
  // click. The subsequent comparison still comes from the real server.
  let interrupted = false;
  await page.route(
    '**/api/projects/*/proposals/*',
    async (route) => {
      expect(route.request().method()).toBe('GET');
      interrupted = true;
      await route.fulfill({ status: 500, json: { error: 'Try again' } });
    },
    { times: 1 },
  );
  await review.click();
  await expect(modal.getByLabel('Proposed changes')).toContainText('Partition');
  expect(interrupted).toBe(true);
  const compute = modal.getByText('Project compute today', { exact: true });
  await compute.click();
  await expect(modal.getByText(/Free slots · 1 browser/)).toBeVisible();
  await expect(
    modal.getByText(/Live project database including history/),
  ).toBeVisible();
  await modal.getByRole('button', { name: 'Refresh devices' }).click();
  await compute.click();
  const picture = modal.getByRole('img', { name: 'Draft comparison' });
  await modal.getByRole('button', { name: 'Show proposed' }).click();
  await expect(picture).toBeVisible();
  await expect
    .poll(() => picture.evaluate((el) => (el as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);
  const proposedUrl = await picture.getAttribute('src');
  await modal.getByRole('button', { name: 'Show current' }).click();
  await expect(picture).not.toHaveAttribute('src', String(proposedUrl));
  await modal.getByRole('button', { name: 'Show proposed' }).click();
  await modal.getByRole('button', { name: 'Check quantities' }).click();
  await expect(modal.getByLabel('Quantity impact')).toContainText(
    /\d+ material changes/,
  );
  if (process.env.BLUEWING_SCREENSHOTS)
    await page.screenshot({ path: 'tmp/draft-review-' + browserName + '.png' });
  await mcp('work_edit', {
    workId,
    operationId: crypto.randomUUID(),
    expectedRevision: 1,
    commands: [
      {
        name: 'geometry.put',
        payload: {
          id: 'test-count',
          sheetId,
          name: 'Late count',
          kind: 'count',
          points: [{ x: 125, y: 77 }],
        },
      },
      {
        name: 'opening.put',
        payload: {
          id: 'door',
          wallId: 'assignment/wall',
          distance: 2,
          width: 3,
          height: 7,
          sill: 0,
          jambCount: 1,
        },
      },
    ],
  });
  const apply = modal.getByRole('button', { name: 'Apply draft' });
  await apply.click();
  await expect(modal.getByRole('alert')).toContainText(/latest workspace/);
  await review.click();
  await expect(modal.getByLabel('Proposed changes')).toContainText(
    'Late count',
  );
  await expect(modal.getByLabel('Proposed changes')).toContainText(
    "Add opening · door · 3' × 7'",
  );
  await apply.click();
  await expect(
    modal.getByText('Draft applied.', { exact: true }),
  ).toBeVisible();
  const label = 'Full access ' + crypto.randomUUID().slice(0, 8);
  await modal.getByLabel('Key name').fill(label);
  await expect(
    modal.getByLabel('Devices and cached results only'),
  ).not.toBeChecked();
  await modal.getByLabel('Key permission').selectOption('edit');
  await modal.getByRole('button', { name: 'Create key' }).click();
  token = await modal.getByLabel(/Copy this private key/).inputValue();
  expect((await mcp('project_list', {})).cloudJobsAllowed).toBe(true);
  await modal.getByRole('button', { name: 'Close', exact: true }).click();
  const result = await mcp('project_edit', {
    takeoffId: 'main',
    operationId: crypto.randomUUID(),
    expectedRevision: Number(render.revision) + 1,
    commands: [
      { name: 'project.rename', payload: { name: name + ' updated' } },
    ],
  });
  expect(result.changed).toBe(true);
  await expect(page.locator('.project-title')).toHaveText(name + ' updated');
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(page.locator('.project-title')).toHaveText(name);
  await page.reload();
  await expect(canvas).toHaveAttribute('data-sheet-id', String(sheetId));
  await expect(canvas).toHaveAttribute('aria-busy', 'false');
  await page.goto('/');
  await page.getByRole('button', { name: 'Open project', exact: true }).click();
  await modal.getByLabel('Find a project').fill(name);
  await modal.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(canvas).toHaveAttribute('data-sheet-id', String(sheetId));
  await expect(canvas).toHaveAttribute('aria-busy', 'false');
  await page.getByRole('button', { name: 'Cloud · Live' }).click();
  const downloading = page.waitForEvent('download');
  await modal.getByRole('button', { name: 'Download open project' }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe(name + '.bluewing');
  const saved = await download.path();
  const database = new DatabaseSync(saved, { readOnly: true });
  try {
    expect(database.prepare('PRAGMA user_version').get()?.user_version).toBe(1);
    expect(
      database.prepare('SELECT id,name FROM project WHERE slot=1').get(),
    ).toMatchObject({ id: projectId, name });
    expect(
      database
        .prepare("SELECT count(*) AS n FROM records WHERE collection='sheets'")
        .get()?.n,
    ).toBe(2);
    const pdf = database.prepare('SELECT data FROM assets').get()?.data;
    expect(pdf).toEqual(
      new Uint8Array(await readFile('tests/fixtures/sheet-name-plan.pdf')),
    );
  } finally {
    database.close();
  }
  await modal.getByText('Recover an earlier revision', { exact: true }).click();
  await modal
    .getByLabel('Revision', { exact: true })
    .fill(String(result.revision));
  const historicDownload = page.waitForEvent('download');
  await modal.getByRole('button', { name: 'Download revision' }).click();
  const historic = new DatabaseSync(await (await historicDownload).path(), {
    readOnly: true,
  });
  try {
    expect(
      historic
        .prepare('SELECT id,name,revision FROM project WHERE slot=1')
        .get(),
    ).toMatchObject({
      id: projectId,
      name: name + ' updated',
      revision: result.revision,
    });
    expect(historic.prepare('SELECT data FROM assets').get()?.data).toEqual(
      new Uint8Array(await readFile('tests/fixtures/sheet-name-plan.pdf')),
    );
  } finally {
    historic.close();
  }
  await expect(page.locator('.project-title')).toHaveText(name);
  let recoveryFile = saved;
  if (process.env.BLUEWING_ARCHIVE_CHECK && browserName === 'chromium') {
    // Exercise both download paths in one run. Firefox imports the browser export.
    const target = info.outputPath('independent');
    await promisify(execFile)(
      'python',
      [
        'cloud/scripts/archive.py',
        'export',
        target,
        '--origin',
        origin,
        '--key-file',
        path,
        '--project',
        projectId,
      ],
      { windowsHide: true, timeout: 60000 },
    );
    const projectFiles = (await readdir(target)).filter((file) =>
      file.endsWith('.bluewing'),
    );
    expect(projectFiles).toHaveLength(1);
    recoveryFile = join(target, String(projectFiles[0]));
  }
  await modal.getByLabel('Desktop project file').setInputFiles({
    name: download.suggestedFilename(),
    mimeType: 'application/octet-stream',
    buffer: await readFile(recoveryFile),
  });
  await expect(modal.getByRole('status')).toContainText('is ready to open');
  await modal.getByLabel('Find a project').fill(name);
  await modal
    .getByRole('button', { name: 'Open', exact: true })
    .first()
    .click();
  await expect(page).not.toHaveURL(origin + '/?project=' + projectId);
  await expect(canvas).toHaveAttribute('data-sheet-id', String(sheetId));
  await expect(canvas).toHaveAttribute('aria-busy', 'false');
  await page.getByRole('button', { name: 'Cloud · Live' }).click();
  await modal.getByRole('button', { name: 'Agents', exact: true }).click();
  await expect(modal.getByLabel('Project access')).not.toHaveValue(projectId);
  const row = modal
    .locator('.cloud-row')
    .filter({ has: page.getByText(name, { exact: true }) })
    .filter({ has: page.getByRole('button', { name: 'Revoke' }) });
  await row.getByRole('button', { name: 'Revoke' }).click();
  await modal.getByRole('button', { name: 'Confirm revoke' }).click();
  await expect(row).toHaveCount(0);
  const full = modal
    .locator('.cloud-row')
    .filter({ has: page.getByText(label, { exact: true }) })
    .filter({ has: page.getByRole('button', { name: 'Revoke' }) });
  await full.getByRole('button', { name: 'Revoke' }).click();
  await full.getByRole('button', { name: 'Confirm revoke' }).click();
  await expect(full).toHaveCount(0);
  await modal.getByRole('button', { name: 'Team', exact: true }).click();
  await modal
    .locator('summary')
    .filter({ hasText: 'Cloud jobs today' })
    .click();
  const limit = modal.getByLabel('Daily limit', { exact: true });
  const initial = await limit.inputValue();
  const submit = modal.getByRole('button', { name: 'Save limit' });
  await expect(submit).toBeEnabled();
  await limit.fill('0');
  await submit.click();
  await expect(modal.getByText('Daily cloud limit saved.')).toBeVisible();
  await expect(
    modal.locator('summary').filter({ hasText: 'Cloud jobs today' }),
  ).toHaveText(/ of 0$/);
  await limit.fill(initial);
  await submit.click();
  await expect(modal.getByText('Daily cloud limit saved.')).toBeVisible();
  await expect(limit).toHaveValue(initial);
  await modal.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByLabel('Personal access key')).toBeVisible();
  expect(errors).toEqual([]);
});

test('a multi-part desktop file retains both sheets and every PDF byte', async ({
  page,
  baseURL,
}, info) => {
  const name = 'Desktop transfer ' + crypto.randomUUID().slice(0, 6);
  const project = createProject(name);
  const pdf = studioPdf(10 * 1024 * 1024);
  const original = info.outputPath('studio.bluewing');
  const db = new DatabaseSync(original);
  try {
    for (const statement of projectSchemaSql) db.exec(statement);
    for (const [id, index] of [
      ['z-first', 0],
      ['a-second', 1],
    ] as const)
      project.sheets[id] = {
        id,
        assetId: 'asset',
        name: index ? 'Reflected ceiling' : 'Partitions',
        pageIndex: index,
        width,
        height,
        calibration: { feetPerUnit: 1 / 18 },
      };
    db.prepare(
      'INSERT INTO project(slot,id,name,revision,format_version) VALUES(1,?,?,?,?)',
    ).run(project.id, name, 5, project.formatVersion);
    const row = db.prepare(
      'INSERT INTO records(collection,id,data) VALUES(?,?,?)',
    );
    for (const item of recordChanges(undefined, project))
      if (item.value !== undefined)
        row.run(item.collection, item.id, JSON.stringify(item.value));
    db.prepare('INSERT INTO assets(id,name,data) VALUES(?,?,?)').run(
      'asset',
      'Studio drawing.pdf',
      pdf,
    );
  } finally {
    db.close();
  }
  await page.goto('/');
  if (process.env.BLUEWING_SCREENSHOTS)
    await page.screenshot({ path: 'tmp/hosted-login.png' });
  await page
    .getByLabel('Personal access key')
    .fill(
      (
        await readFile(
          String(baseURL).startsWith('https:')
            ? 'output/test-owner.txt'
            : 'output/local-owner.txt',
          'utf8',
        )
      ).trim(),
    );
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Open project', exact: true }).click();
  const modal = page.getByRole('dialog', { name: 'Cloud workspace' });
  await expect(
    modal.getByRole('button', { name: 'Import .bluewing' }),
  ).toBeEnabled();
  const partials: number[] = [];
  page.on('response', (response) => {
    if (response.status() === 206 && response.url().includes('/assets/'))
      partials.push(Number(response.headers()['content-length']));
  });
  await modal.getByLabel('Desktop project file').setInputFiles(original);
  await expect(modal.getByRole('status')).toContainText('is ready to open', {
    timeout: 65_000,
  });
  await modal.getByLabel('Find a project').fill(name);
  await modal.getByRole('button', { name: 'Open', exact: true }).click();
  const canvas = page.getByLabel('Drawing canvas', { exact: true });
  await expect(canvas).toHaveAttribute('data-sheet-id', 'z-first');
  await expect(canvas).toHaveAttribute('aria-busy', 'false', {
    timeout: 40_000,
  });
  if (process.env.BLUEWING_SCREENSHOTS)
    await page.screenshot({ path: 'tmp/hosted-estimate.png' });
  await page.getByRole('button', { name: 'Cloud · Live' }).click();
  if (process.env.BLUEWING_SCREENSHOTS)
    await page.screenshot({ path: 'tmp/hosted-projects.png' });
  const previous = page.url();
  await verifyDirectory(page, pdf);
  expect(await page.evaluate(() => globalThis.crossOriginIsolated)).toBe(true);
  expect(partials.reduce((a, b) => a + b, 0)).toBeLessThan(pdf.byteLength / 2);
  await modal.getByRole('button', { name: 'Make a copy' }).click();
  await expect(modal).toBeHidden();
  await expect(page).not.toHaveURL(previous);
  await expect(page.locator('.project-title')).toHaveText('Copy of ' + name);
  await expect(canvas).toHaveAttribute('data-sheet-id', 'z-first');
  await expect(canvas).toHaveAttribute('aria-busy', 'false');
  await page.getByRole('button', { name: 'Cloud · Live' }).click();
  const download = page.waitForEvent('download', { timeout: 55_000 });
  await modal.getByRole('button', { name: 'Download open project' }).click();
  const saved = new DatabaseSync(await (await download).path(), {
    readOnly: true,
  });
  try {
    expect(saved.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe(
      'ok',
    );
    expect(saved.prepare('SELECT count(*) AS n FROM assets').get()?.n).toBe(1);
    const asset = saved.prepare('SELECT data,name FROM assets').get();
    expect(asset?.name).toBe('Studio drawing.pdf');
    expect(
      createHash('sha256')
        .update(asset?.data as Uint8Array)
        .digest('hex'),
    ).toBe(createHash('sha256').update(pdf).digest('hex'));
  } finally {
    saved.close();
  }
  await verifyDirectory(page, pdf);
  const copied = page.url();
  await modal.getByText('Recover an earlier revision', { exact: true }).click();
  await modal.getByLabel('Revision', { exact: true }).fill('0');
  await modal
    .getByRole('button', { name: 'Open as copy', exact: true })
    .click();
  await expect(modal).toBeHidden();
  await expect(page).not.toHaveURL(copied);
  await expect(canvas).toHaveAttribute('aria-busy', 'false');
  await page.getByRole('button', { name: 'Cloud · Live' }).click();
  await modal.getByRole('button', { name: 'Agents', exact: true }).click();
  if (process.env.BLUEWING_SCREENSHOTS)
    await page.screenshot({ path: 'tmp/hosted-agents.png' });
  await modal.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByLabel('Personal access key')).toBeVisible();
});

test('the web uploader indexes only original bytes and reuses them across imports', async ({
  page,
  baseURL,
}) => {
  const path = String(baseURL).startsWith('https:')
    ? 'output/test-owner.txt'
    : 'output/local-owner.txt';
  await page.goto('/');
  await page
    .getByLabel('Personal access key')
    .fill((await readFile(path, 'utf8')).trim());
  await page.getByRole('button', { name: 'Sign in' }).click();
  const pdf = Buffer.concat([
    studioPdf(9 * 1024 * 1024),
    Buffer.from('\n% ' + crypto.randomUUID() + '\n'),
  ]);
  const uploads: string[] = [];
  page.on('request', (request) => {
    if (
      request.method() === 'PUT' &&
      /\/assets\/[^/]+\/\d+$/.test(new URL(request.url()).pathname)
    )
      uploads.push(request.url());
  });
  for (const attempt of [1, 2]) {
    if (attempt === 2) await page.goto('/');
    await page
      .getByRole('button', { name: 'Create project', exact: true })
      .click();
    await page
      .getByLabel('Project name', { exact: true })
      .fill('Plan directory ' + crypto.randomUUID().slice(0, 6));
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(
      page.getByRole('button', { name: 'Cloud · Live' }),
    ).toBeVisible();
    await openPanel(page, 'Sheets');
    const choose = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Import PDF', exact: true }).click();
    await (
      await choose
    ).setFiles({
      name: 'Indexed floor plan ' + String(attempt) + '.pdf',
      mimeType: 'application/pdf',
      buffer: pdf,
    });
    const canvas = page.getByLabel('Drawing canvas', { exact: true });
    await expect(canvas).toHaveAttribute('data-sheet-id', /\S+/, {
      timeout: 40000,
    });
    await expect(canvas).toHaveAttribute('aria-busy', 'false', {
      timeout: 40000,
    });
    await verifyDirectory(page, pdf);
    expect(uploads).toHaveLength(2);
  }
  await page.getByRole('button', { name: 'Cloud · Live' }).click();
  await page.getByRole('button', { name: 'Sign out' }).click();
});

test('a lost save reply retries the same operation and catches the following edit', async ({
  page,
  baseURL,
}) => {
  const path = String(baseURL).startsWith('https:')
    ? 'output/test-owner.txt'
    : 'output/local-owner.txt';
  const name = 'Lost reply ' + crypto.randomUUID().slice(0, 6);
  const updated = name + ' revised';
  await page.goto('/');
  await page
    .getByLabel('Personal access key')
    .fill((await readFile(path, 'utf8')).trim());
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page
    .getByRole('button', { name: 'Create project', exact: true })
    .click();
  await page.getByLabel('Project name', { exact: true }).fill(name);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const live = page.getByRole('button', { name: 'Cloud · Live' });
  await expect(live).toBeVisible();
  const projectId = new URL(page.url()).searchParams.get('project');
  expect(projectId).toBeTruthy();
  const base = '/api/projects/' + String(projectId);
  const operations: string[] = [];
  const revisions: number[] = [];
  let replayed = false;
  await page.route('**' + base + '/edit', async (route) => {
    const req = route.request();
    const op = req.postDataJSON() as { operationId: string };
    operations.push(op.operationId);
    const headers = {
      ...(await req.allHeaders()),
      'accept-encoding': 'identity',
    };
    const response = await route.fetch({ headers });
    expect(response.status()).toBe(200);
    const reply = (await response.json()) as {
      revision: number;
      replayed?: boolean;
      sync: { revision: number };
    };
    revisions.push(reply.revision);
    if (operations.length === 1) {
      // Commit a second edit before the first writer learns its save succeeded.
      const second = await route.fetch({
        headers,
        postData: {
          operationId: crypto.randomUUID(),
          expectedRevision: reply.revision,
          name: 'project.rename',
          payload: { name: updated },
        },
      });
      expect(second.status()).toBe(200);
      await route.abort('failed');
      return;
    }
    replayed = reply.replayed === true && reply.sync.revision === 2;
    await route.fulfill({ response });
  });
  await openPanel(page, 'Sheets');
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Import PDF', exact: true }).click();
  await (await chooser).setFiles('tests/fixtures/sheet-name-plan.pdf');
  await expect.poll(() => operations.length).toBe(2);
  await expect(page.locator('.project-title')).toHaveText(updated);
  const canvas = page.getByLabel('Drawing canvas', { exact: true });
  await expect(canvas).toHaveAttribute('data-sheet-id', /.+/);
  await expect(canvas).toHaveAttribute('aria-busy', 'false');
  expect(operations[0]).toBeTruthy();
  expect(operations[0]).toBe(operations[1]);
  expect(revisions).toEqual([1, 1]);
  expect(replayed).toBe(true);
  const state = await page.evaluate(
    async (path) =>
      (await (await fetch(path)).json()) as {
        revision: number;
        snapshot: {
          sheets: Record<string, { pageIndex: number; assetId: string }>;
          name: string;
        };
      },
    base,
  );
  expect(state.revision).toBe(2);
  const sheets = Object.values(state.snapshot.sheets);
  expect(sheets.map((s) => s.pageIndex).sort()).toEqual([0, 1]);
  expect(new Set(sheets.map((s) => s.assetId)).size).toBe(1);
  expect(state.snapshot.name).toBe(updated);
  await live.click();
  await page.getByRole('button', { name: 'Sign out' }).click();
});

test('team storage shows stopped transfers and only discards after confirmation', async ({
  page,
  baseURL,
}) => {
  const path = String(baseURL).startsWith('https:')
    ? 'output/test-owner.txt'
    : 'output/local-owner.txt';
  const id = crypto.randomUUID();
  const name = 'Interrupted ' + id.slice(0, 8);
  await page.goto('/');
  await page
    .getByLabel('Personal access key')
    .fill((await readFile(path, 'utf8')).trim());
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(
    page.getByRole('button', { name: 'Create project', exact: true }),
  ).toBeVisible();
  await page.evaluate(
    async ({ id, name }) => {
      const post = async (path: string, body: unknown) => {
        const response = await fetch('/api/' + path, {
          method: 'POST',
          headers: {
            'x-bluewing-api': '1',
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        });
        if (!response.ok) throw new Error(await response.text());
      };
      await post('imports/' + id, { begin: true, name });
      await post(
        'projects/' + id + '/assets/' + crypto.randomUUID() + '/start',
        { name: 'Interrupted.pdf', bytes: 4096 },
      );
    },
    { id, name },
  );
  const cloud = page.getByRole('button', { name: /^Cloud( · Live)?$/ });
  await cloud.click();
  const modal = page.getByRole('dialog', { name: 'Cloud workspace' });
  await modal.getByRole('button', { name: 'Team', exact: true }).click();
  await modal.locator('summary').filter({ hasText: 'Storage details' }).click();
  const row = modal.locator('.cloud-row').filter({ hasText: name });
  await expect(row).toContainText('4 KiB');
  await row.getByRole('button', { name: 'Discard import' }).click();
  const exists = () =>
    page.evaluate(async (id) => {
      const info = (await (await fetch('/api/storage')).json()) as {
        unfinished: { id: string }[];
      };
      return info.unfinished.some((item) => item.id === id);
    }, id);
  expect(await exists()).toBe(true);
  await row.getByRole('button', { name: 'Confirm discard' }).click();
  await expect(row).toHaveCount(0);
  await expect(modal.getByText(/Original PDFs/)).toBeVisible();
  expect(await exists()).toBe(false);
  await modal.getByRole('button', { name: 'Sign out' }).click();
});

test('a silent project socket reconnects and catches up without reopening the editor', async ({
  page,
  baseURL,
}) => {
  const path = String(baseURL).startsWith('https:')
    ? 'output/test-owner.txt'
    : 'output/local-owner.txt';
  const name = 'Reconnect ' + crypto.randomUUID().slice(0, 6);
  let connects = 0,
    dropped = 0,
    received = 0;
  await page.clock.install();
  await page.routeWebSocket(/\/api\/projects\/[^/]+\/live\?/, (socket) => {
    const first = ++connects === 1;
    const remote = socket.connectToServer();
    remote.onMessage((data) => {
      if (first) {
        if (data === 'pong') dropped++;
        return;
      }
      if (data === 'pong') received++;
      socket.send(data);
    });
  });
  await page.goto('/');
  await page
    .getByLabel('Personal access key')
    .fill((await readFile(path, 'utf8')).trim());
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page
    .getByRole('button', { name: 'Create project', exact: true })
    .click();
  await page.getByLabel('Project name', { exact: true }).fill(name);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const live = page.getByRole('button', { name: 'Cloud · Live' });
  await expect(live).toBeVisible();
  await expect(page.locator('.project-title')).toHaveText(name);
  await page.clock.fastForward(25_100);
  await expect.poll(() => dropped).toBe(1);
  const id = new URL(page.url()).searchParams.get('project');
  const updated = name + ' restored';
  const saved = await page.evaluate(
    async ({ id, updated }) =>
      (
        await fetch('/api/projects/' + String(id) + '/edit', {
          method: 'POST',
          headers: {
            'x-bluewing-api': '1',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            expectedRevision: 0,
            operationId: crypto.randomUUID(),
            name: 'project.rename',
            payload: { name: updated },
          }),
        })
      ).status,
    { id, updated },
  );
  expect(saved).toBe(200);
  await expect(page.locator('.project-title')).toHaveText(name);
  await page.clock.fastForward(25_100);
  await expect.poll(() => connects).toBe(2);
  await expect(live).toBeVisible();
  await expect(page.locator('.project-title')).toHaveText(updated);
  for (let n = 1; n <= 2; n++) {
    await page.clock.fastForward(25_100);
    await expect.poll(() => received).toBe(n);
  }
  expect(connects).toBe(2);
  await live.click();
  await page.getByRole('button', { name: 'Sign out' }).click();
});

test('socket handshakes alone do not reset failed sync backoff', async ({
  page,
  baseURL,
}) => {
  const key = String(baseURL).startsWith('https:')
    ? 'output/test-owner.txt'
    : 'output/local-owner.txt';
  const name = 'Sync backoff ' + crypto.randomUUID().slice(0, 6);
  const reads: number[] = [];
  await page.clock.install();
  await page.route(/\/api\/projects\/[a-f0-9-]+\?after=\d+$/, async (route) => {
    reads.push(Date.now());
    if (reads.length <= 3) {
      const limited = reads.length === 3;
      await route.fulfill({
        status: limited ? 429 : 503,
        headers: limited ? { 'retry-after': '60' } : {},
        json: { error: 'Synthetic sync failure' },
      });
    } else await route.continue();
  });
  await page.goto('/');
  await page
    .getByLabel('Personal access key')
    .fill((await readFile(key, 'utf8')).trim());
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page
    .getByRole('button', { name: 'Create project', exact: true })
    .click();
  await page.getByLabel('Project name', { exact: true }).fill(name);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => reads.length).toBe(3);
  await expect(
    page.getByRole('button', { name: 'Reconnecting' }),
  ).toBeVisible();
  expect((reads[1] ?? 0) - (reads[0] ?? 0)).toBeGreaterThanOrEqual(700);
  expect((reads[2] ?? 0) - (reads[1] ?? 0)).toBeGreaterThanOrEqual(1400);
  await page.clock.fastForward(50_000);
  expect(reads).toHaveLength(3);
  await page.clock.fastForward(10_200);
  await expect.poll(() => reads.length).toBe(4);
  const live = page.getByRole('button', { name: 'Cloud · Live' });
  await expect(live).toBeVisible();
  await live.click();
  await page.getByRole('button', { name: 'Sign out' }).click();
});

test('projects open before a slow or failed chat and never show another conversation', async ({
  page,
  baseURL,
}) => {
  const key = String(baseURL).startsWith('https:')
    ? 'output/test-owner.txt'
    : 'output/local-owner.txt';
  await page.goto('/');
  await page
    .getByLabel('Personal access key')
    .fill((await readFile(key, 'utf8')).trim());
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(
    page.getByRole('button', { name: 'Create project', exact: true }),
  ).toBeVisible();
  const tag = crypto.randomUUID().slice(0, 6);
  const [first, second] = await page.evaluate(async (tag) => {
    const post = async (path: string, body: unknown) => {
      const response = await fetch('/api/projects' + path, {
        method: 'POST',
        headers: { 'x-bluewing-api': '1', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(await response.text());
    };
    const projects = ['Alpha ', 'Beta '].map((name) => ({
      id: crypto.randomUUID(),
      name: name + tag,
    }));
    for (const { id, name } of projects) {
      await post('', { id, name });
      await post('/' + id + '/messages', {
        id: 1,
        operationId: crypto.randomUUID(),
        text: 'Question for ' + name,
      });
    }
    await post('/' + String(projects[0]?.id) + '/pause', { paused: true });
    return projects;
  }, tag);
  if (!first || !second) throw new Error('Expected two projects');
  const chat = (id: string) => new RegExp('/api/projects/' + id + '/messages$');
  const live = page.getByRole('button', { name: 'Cloud · Live' });
  const title = page.locator('.project-title');
  const log = page.getByRole('log', { name: 'Messages' });
  const composer = page.getByLabel('Message', { exact: true });
  const switchTo = async (name: string) => {
    await live.click();
    await page
      .locator('.cloud-list .cloud-row')
      .filter({ hasText: name })
      .getByRole('button', { name: 'Open', exact: true })
      .click();
    await expect(title).toHaveText(name);
  };

  // Hold Alpha's chat. The project and its live connection still open.
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    chat(first.id),
    async (route) => {
      const response = await route.fetch();
      await held;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await page.goto('/?project=' + first.id);
  await expect(title).toHaveText(first.name);
  await expect(live).toBeVisible();
  await openPanel(page, 'Wingman');
  await expect(log).toHaveText('Loading messages…');
  await expect(page.getByRole('button', { name: 'Pause AI' })).toBeDisabled();

  // Alpha answers, paused, only after Beta is open.
  await switchTo(second.name);
  await expect(log).toContainText('Question for ' + second.name);
  const late = page.waitForResponse(chat(first.id));
  release();
  await (await late).finished();
  await composer.fill('Follow up');
  await composer.press('Enter');
  await expect(log).toContainText('Follow up');
  await expect(composer).toHaveValue('');
  await expect(log).not.toContainText(first.name);
  await expect(page.getByRole('button', { name: 'Pause AI' })).toBeEnabled();

  // A failed chat keeps the project open and explains itself in the panel.
  await page.route(
    chat(first.id),
    (route) => route.fulfill({ status: 503, json: { error: 'Chat offline' } }),
    { times: 1 },
  );
  await switchTo(first.name);
  await openPanel(page, 'Wingman');
  const problem = page.getByRole('alert').filter({
    hasText: 'Could not load Wingman conversation: Chat offline',
  });
  await expect(problem).toBeVisible();
  await expect(live).toBeVisible();
  await composer.fill('Keep this');
  await composer.press('Enter');
  await expect(problem).toBeVisible();
  await expect(composer).toHaveValue('Keep this');
  await composer.fill('');

  // A normal load restores the pause and the saved message.
  await page.reload();
  await expect(title).toHaveText(first.name);
  await openPanel(page, 'Wingman');
  await expect(log).toContainText('Question for ' + first.name);
  await expect(page.getByRole('button', { name: 'Resume AI' })).toBeEnabled();
  await live.click();
  await page.getByRole('button', { name: 'Sign out' }).click();
});
