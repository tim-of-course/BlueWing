import { writeFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { captureBrowserArtifact } from '@solidjs/diagnostics/playwright';
import { expectNoDiagnostics, expectNoSilentHolds } from '@solidjs/diagnostics';
import type { CalculationSnapshot } from '../../src/core/calculation-state';
import type { Project } from '../../src/core/types';
import { captureErrors, cli, mutate, startWingmanProject } from './wingman';
import { moveTo } from './selection';
import { drawWall, pagePoint } from './takeoff';

declare global {
  interface Window {
    wingmanCalculation(): CalculationSnapshot;
    wingmanWatchModelBuilds(): Promise<{
      builds(): { viewer: number; preview: number };
      dispose(): void;
    }>;
    wingmanCli(
      name: string,
      request: unknown,
    ): Promise<{ exitCode: number; response: unknown }>;
  }
}

async function setup(page: Page) {
  const errors = await captureErrors(page);
  // Inspect the navigator, drawing and live Wingman preview throughout the same calculation.
  await page.setViewportSize({ width: 1760, height: 720 });
  await startWingmanProject(page, true);
  await drawWall(page);
  const project = (await cli<Project>(page, 'project.inspect')).response.data;
  const geometry = Object.values(project.geometries)[0];
  const sheet = Object.values(project.sheets)[0];
  if (!geometry || !sheet) throw new Error('Missing trace');
  await mutate(page, 'level.put', { id: 'floor', name: 'Floor', elevation: 0 });
  await mutate(page, 'wall.put', {
    id: 'reuse-wall',
    geometryId: geometry.id,
    levelId: 'floor',
    baseElevation: 0,
    height: 3,
    studSpacing: 0.4,
    stud: { materialId: 'stud', width: 0.04, depth: 0.09 },
    track: { materialId: 'track', width: 0.09, depth: 0.03 },
    finishes: [],
  });
  // Count formula parses to catch extra calculation work by UI or CLI readers.
  await mutate(page, 'batch', {
    commands: [
      {
        name: 'group.put',
        payload: {
          id: 'probe-group',
          name: 'Measured run',
          geometryIds: [geometry.id],
        },
      },
      {
        name: 'recipe.put',
        payload: {
          id: 'probe-recipe',
          name: 'Measured length',
          geometryKinds: ['path'],
          inputs: [
            { name: 'probeFactor', type: 'number', unit: 'scalar', default: 2 },
          ],
          outputs: [
            {
              id: 'length',
              name: 'Measured length',
              materialId: 'run',
              unit: 'ft',
              formula: 'length * probeFactor',
              allowance: { wastePercent: 0 },
            },
          ],
        },
      },
      {
        name: 'assignment.put',
        payload: {
          id: 'probe-use',
          groupId: 'probe-group',
          recipeId: 'probe-recipe',
          inputs: {},
          allowances: {},
        },
      },
    ],
  });
  await page
    .getByRole('button', { name: 'Collapse Wingman', exact: true })
    .click();
  await expect(
    page.getByRole('complementary', { name: 'Wingman' }),
  ).toBeHidden();
  return { errors, geometry, sheet };
}

function watchCalculations(page: Page) {
  return page.evaluateHandle(() => {
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const original = String.prototype.slice;
    let parses = 0;
    String.prototype.slice = function (start, end) {
      if (start === 0 && this.valueOf() === 'length * probeFactor') parses++;
      return original.call(this, start, end);
    };
    return {
      count: () => parses,
      dispose: () => {
        String.prototype.slice = original;
      },
    };
  });
}

test('idle plan edits wait for the first visible reader or export', async ({
  page,
}) => {
  const { errors, geometry } = await setup(page);
  const select = page.getByRole('button', { name: 'Select (V)', exact: true });
  await select.click();
  await pagePoint(page, 180, 210);
  await expect(page.getByText('0 selected', { exact: true })).toBeVisible();
  const parsing = await watchCalculations(page);
  const resize = async (feet: number) => {
    await mutate(page, 'geometry.put', {
      ...geometry,
      points: [
        { x: 72, y: 144 },
        { x: 72 + feet * 12, y: 144 },
      ],
    });
  };
  const coldEdits = async (feet: number, expected: number) => {
    await resize(feet - 1);
    await resize(feet);
    expect(await parsing.evaluate((probe) => probe.count())).toBe(expected);
  };
  await coldEdits(18, 0);
  await moveTo(page, 180, 144);
  await expect(
    page.locator('.hover-popover .object-material-row'),
  ).toContainText(["36'"]);
  await moveTo(page, 180, 210);
  await expect(page.locator('.hover-popover')).toBeHidden();
  await coldEdits(19, 1);
  await pagePoint(page, 180, 144);
  await moveTo(page, 180, 210);
  await expect(page.locator('.object-material-row')).toContainText(["38'"]);
  await pagePoint(page, 180, 210);
  await coldEdits(20, 2);
  await page.getByRole('button', { name: 'Quantities', exact: true }).click();
  await expect(
    page.getByRole('table', { name: 'Material totals' }),
  ).toContainText("40'");
  await page.getByRole('button', { name: 'Drawing', exact: true }).click();
  await coldEdits(21, 3);
  const report = await cli<string>(page, 'quantities.export', {
    format: 'json',
  });
  expect(JSON.parse(report.response.data)).toMatchObject({
    outputs: expect.arrayContaining([
      expect.objectContaining({ materialId: 'run', baseAmount: 42 }),
    ]),
  });
  await coldEdits(24, 4);
  await page.getByLabel('Workspace view', { exact: true }).selectOption('3d');
  await expect(
    page.getByRole('region', { name: '3D construction viewer' }),
  ).toBeVisible();
  await expect.poll(() => parsing.evaluate((probe) => probe.count())).toBe(5);
  const pieces = await page.evaluate(
    () => window.wingmanCalculation().model.pieces.length,
  );
  expect(pieces).toBeGreaterThan(0);
  await expect(page.locator('.construction-status')).toContainText(
    `${String(pieces)} objects shown`,
  );
  await expect(page.getByLabel('Drawing canvas', { exact: true })).toBeHidden();
  await resize(23);
  expect(await parsing.evaluate((probe) => probe.count())).toBe(6);
  await expect(page.locator('.construction-status')).not.toContainText(
    `${String(pieces)} objects shown`,
  );
  await page.getByLabel('Workspace view', { exact: true }).selectOption('plan');
  await coldEdits(18, 6);
  await parsing.evaluate((probe) => {
    probe.dispose();
  });
  expect(errors).toEqual([]);
});

test('UI, CLI reports and camera renders share one calculation and metadata retains 3D models', async ({
  page,
}, info) => {
  const { errors, geometry, sheet } = await setup(page);

  const accepted = await page.evaluateHandle(() => window.wingmanCalculation());
  const parsing = await watchCalculations(page);
  const { artifact } = await captureBrowserArtifact(
    page,
    async () => {
      for (const [name, payload] of [
        ['quantities.inspect', {}],
        ['pieces.export', { format: 'csv' }],
        [
          'construction.render',
          {
            path: 'iso.png',
            view: 'isometric',
            levelId: 'floor',
            width: 320,
            height: 240,
          },
        ],
        [
          'construction.render',
          {
            path: 'front.png',
            view: 'front',
            levelId: 'floor',
            width: 320,
            height: 240,
          },
        ],
      ] as const)
        expect((await cli(page, name, payload)).exitCode).toBe(0);
      expect(await parsing.evaluate((probe) => probe.count())).toBe(0);
      await parsing.evaluate((probe) => {
        probe.dispose();
      });
      const rendering = await page.evaluateHandle(() =>
        window.wingmanWatchModelBuilds(),
      );
      await page
        .getByLabel('Workspace view', { exact: true })
        .selectOption('split');
      const viewer = page.getByRole('region', {
        name: '3D construction viewer',
      });
      await viewer
        .getByRole('combobox', { name: 'Level', exact: true })
        .selectOption('floor');
      await expect(viewer.getByRole('status')).toBeHidden();
      await expect
        .poll(() => rendering.evaluate((probe) => probe.builds().viewer))
        .toBeGreaterThan(0);
      expect(await rendering.evaluate((probe) => probe.builds().preview)).toBe(
        0,
      );
      expect((await cli(page, 'wingman.flash')).exitCode).toBe(0);
      await expect(page.locator('.wingman-preview canvas')).toBeVisible();
      await expect(
        page.getByText('Loading 3D preview…', { exact: true }),
      ).toBeHidden();
      await expect
        .poll(() => rendering.evaluate((probe) => probe.builds().preview))
        .toBeGreaterThan(0);
      const modelBuilds = await rendering.evaluate((probe) => probe.builds());
      const project = (await cli<Project>(page, 'project.inspect')).response
        .data;
      const group = Object.values(project.groups).find(
        (item) => item.id !== 'probe-group',
      );
      if (!group) throw new Error('Missing wall group');
      await mutate(page, 'batch', {
        commands: [
          { name: 'project.rename', payload: { name: 'Reviewed project' } },
          {
            name: 'sheet.put',
            payload: { ...sheet, name: 'Renamed plan', order: 5 },
          },
          {
            name: 'group.put',
            payload: { ...group, name: 'Reviewed framing', color: '#aabbcc' },
          },
          {
            name: 'geometry.put',
            payload: { ...geometry, name: 'North partition' },
          },
          {
            name: 'review.mark',
            payload: {
              id: 'review',
              target: { kind: 'wall', id: 'reuse-wall' },
              status: 'reviewed',
              note: 'Checked',
            },
          },
        ],
      });
      await expect(
        page.getByRole('button', { name: 'Renamed plan', exact: true }),
      ).toBeVisible();
      expect(
        await accepted.evaluate(
          (before) => before === window.wingmanCalculation(),
        ),
      ).toBe(true);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() =>
              requestAnimationFrame(() => {
                resolve();
              }),
            ),
          ),
      );
      expect(await rendering.evaluate((probe) => probe.builds())).toEqual(
        modelBuilds,
      );
      const exported = await cli<string>(page, 'pieces.export', {
        format: 'csv',
      });
      expect(exported.response.data).toContain('Renamed plan');
      expect(exported.response.data).toContain('North partition');
      const before = await accepted.evaluate(
        (value) =>
          value.model.pieces.find((piece) => piece.role === 'stud')?.cutLength,
      );
      await mutate(page, 'sheet.put', {
        ...sheet,
        name: 'Renamed plan',
        calibration: {
          feetPerUnit: (sheet.calibration?.feetPerUnit ?? 1) * 2,
        },
      });
      expect(
        await accepted.evaluate(
          (value) => value === window.wingmanCalculation(),
        ),
      ).toBe(false);
      // Height stays authored, while horizontal layout and total length change.
      expect(
        await page.evaluate(
          () =>
            window
              .wingmanCalculation()
              .model.pieces.find((piece) => piece.role === 'stud')?.cutLength,
        ),
      ).toBe(before);
      for (const role of ['viewer', 'preview'] as const) {
        await expect
          .poll(() =>
            rendering.evaluate((probe, key) => probe.builds()[key], role),
          )
          .toBeGreaterThan(modelBuilds[role]);
      }
      await rendering.evaluate((probe) => {
        probe.dispose();
      });
      await page
        .getByRole('button', { name: 'Quantities', exact: true })
        .click();
      await expect(
        page.getByRole('table', { name: 'Material totals' }),
      ).toContainText('run');
    },
    { scenario: 'shared-calculation-and-model-identity' },
  );
  const path = info.outputPath('solid-diagnostics.json');
  await writeFile(path, JSON.stringify(artifact, null, 2));
  await info.attach('solid-diagnostics', {
    path,
    contentType: 'application/json',
  });
  expect(artifact.attribution?.reruns.length).toBeGreaterThan(0);
  expectNoDiagnostics(artifact);
  expectNoSilentHolds(artifact);
  expect(errors).toEqual([]);
});
