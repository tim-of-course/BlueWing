import { workspaceTab } from './workspace-actions';
import { writeFile } from 'node:fs/promises';
import { expect, test, type Locator } from '@playwright/test';
import { expectNoDiagnostics, expectNoSilentHolds } from '@solidjs/diagnostics';
import { captureBrowserArtifact } from '@solidjs/diagnostics/playwright';
import type { paintTakeoff as PaintTakeoff } from '../../src/components/canvas/paint';
import { drawWall, pagePoint, startProject } from './takeoff';

async function view(canvas: Locator) {
  return canvas.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return {
      x: Number(element.getAttribute('data-camera-x')),
      y: Number(element.getAttribute('data-camera-y')),
      zoom: Number(element.getAttribute('data-camera-zoom')),
      width: bounds.width,
      height: bounds.height,
      left: bounds.left,
      top: bounds.top,
    };
  });
}

test('line geometry has a stronger glow when selected', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const path = '/src/components/canvas/paint.ts';
    const { paintTakeoff } = (await import(path)) as {
      paintTakeoff: typeof PaintTakeoff;
    };
    const canvas = document.createElement('canvas');
    canvas.width = 100;
    canvas.height = 100;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas unavailable');
    const geometry = {
      id: 'line',
      sheetId: 'sheet',
      name: 'Line',
      kind: 'path' as const,
      points: [
        { x: 10, y: 50 },
        { x: 90, y: 50 },
      ],
    };
    const sample = (selected: boolean) => {
      context.fillStyle = '#fff';
      context.fillRect(0, 0, 100, 100);
      paintTakeoff(context, [geometry], {
        colors: { line: '#3b82f6' },
        selectedIds: selected ? ['line'] : [],
      });
      return Array.from(context.getImageData(50, 57, 1, 1).data);
    };
    return { normal: sample(false), selected: sample(true) };
  });
  expect(result.selected[0]).toBeLessThan(result.normal[0] ?? 255);
});

test('wheel and pinch anchor the cursor; pan and resize preserve the drawing view', async ({
  page,
  browserName,
}, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // Keep the other pinned panels in place to isolate the Sheets resize and camera adjustment.
  await page.setViewportSize({ width: 1760, height: 720 });
  await startProject(page);
  const canvas = page.getByLabel('Drawing canvas', { exact: true });
  const drawing = await canvas.evaluateHandle((element) => {
    const sources = new Set<CanvasImageSource>();
    let count = 0;
    let smoothed = true;
    const original = Object.getOwnPropertyDescriptor(
      CanvasRenderingContext2D.prototype,
      'drawImage',
    )?.value as CanvasRenderingContext2D['drawImage'];
    CanvasRenderingContext2D.prototype.drawImage = new Proxy(original, {
      apply(target, context: CanvasRenderingContext2D, args) {
        const source = args[0] as CanvasImageSource;
        // The PDF lease is an ImageBitmap. Trace previews and draft
        // snapshots are canvases with separate smoothing requirements.
        if (context.canvas === element && source instanceof ImageBitmap) {
          sources.add(source);
          count++;
          smoothed &&=
            context.imageSmoothingEnabled &&
            context.imageSmoothingQuality === 'high';
        }
        Reflect.apply(target, context, args);
      },
    });
    return {
      inspect: () => ({ count, sources: sources.size, smoothed }),
      restore: () => {
        CanvasRenderingContext2D.prototype.drawImage = original;
      },
    };
  });
  const { artifact } = await captureBrowserArtifact(
    page,
    async () => {
      const initial = await view(canvas);
      const cursor = {
        x: Math.round(initial.width * 0.6),
        y: Math.round(initial.height * 0.6),
      };
      await page.mouse.move(initial.left + cursor.x, initial.top + cursor.y);
      await page.mouse.wheel(0, -120);
      await expect
        .poll(async () => (await view(canvas)).zoom)
        .toBeGreaterThan(initial.zoom);
      const zoomed = await view(canvas);
      expect((cursor.x - zoomed.x) / zoomed.zoom).toBeCloseTo(
        (cursor.x - initial.x) / initial.zoom,
        4,
      );
      expect((cursor.y - zoomed.y) / zoomed.zoom).toBeCloseTo(
        (cursor.y - initial.y) / initial.zoom,
        4,
      );
      await canvas.dispatchEvent('wheel', {
        deltaY: -10,
        ctrlKey: true,
        clientX: initial.left + cursor.x,
        clientY: initial.top + cursor.y,
      });
      await expect
        .poll(async () => (await view(canvas)).zoom)
        .toBeGreaterThan(zoomed.zoom);
      const pinched = await view(canvas);
      expect((cursor.x - pinched.x) / pinched.zoom).toBeCloseTo(
        (cursor.x - initial.x) / initial.zoom,
        4,
      );
      expect((cursor.y - pinched.y) / pinched.zoom).toBeCloseTo(
        (cursor.y - initial.y) / initial.zoom,
        4,
      );

      await canvas.focus();
      await page.keyboard.down('Space');
      await page.mouse.down();
      await page.mouse.move(
        initial.left + cursor.x + 40,
        initial.top + cursor.y + 30,
      );
      await page.mouse.up();
      await page.keyboard.up('Space');
      await expect
        .poll(async () => (await view(canvas)).x)
        .toBeCloseTo(pinched.x + 40, 4);
      const panned = await view(canvas);
      expect(panned.y).toBeCloseTo(pinched.y + 30, 4);
      expect(panned.zoom).toBe(pinched.zoom);

      const center = {
        x: (panned.width / 2 - panned.x) / panned.zoom,
        y: (panned.height / 2 - panned.y) / panned.zoom,
      };
      await page
        .getByRole('button', { name: 'Collapse Sheets', exact: true })
        .click();
      await expect
        .poll(async () => (await view(canvas)).width)
        .toBeGreaterThan(panned.width);
      await expect
        .poll(async () => {
          const current = await view(canvas);
          return (current.width / 2 - current.x) / current.zoom;
        })
        .toBeCloseTo(center.x, 4);
      const resized = await view(canvas);
      expect(resized.zoom).toBe(panned.zoom);
      expect((resized.height / 2 - resized.y) / resized.zoom).toBeCloseTo(
        center.y,
        4,
      );
      await page
        .getByRole('button', { name: 'Pin Sheets', exact: true })
        .click();
      await expect
        .poll(async () => (await view(canvas)).width)
        .toBe(initial.width);
      await page.getByRole('button', { name: 'Fit', exact: true }).click();
      await expect
        .poll(async () => (await view(canvas)).zoom)
        .toBeCloseTo(initial.zoom, 4);

      await page.getByRole('button', { name: 'Path (L)', exact: true }).click();
      await pagePoint(page, 72, 144);
      await expect(
        page.getByText('1 point · Enter to finish', { exact: true }),
      ).toBeVisible();
      const beforePan = await view(canvas);
      const panStart = {
        x: beforePan.left + beforePan.width / 2,
        y: beforePan.top + beforePan.height / 2,
      };
      await page.mouse.move(panStart.x, panStart.y);
      if (browserName === 'webkit' && process.platform === 'darwin') {
        // macOS WebKit automation can offset middle-button coordinates outside
        // the viewport. Exercise its pointer handlers at the intended location;
        // Chromium below still verifies the native middle-button input path.
        for (const [type, dx, dy, button, buttons] of [
          ['pointerdown', 0, 0, 1, 4],
          ['pointermove', 25, 20, -1, 4],
          ['pointerup', 25, 20, 1, 0],
        ] as const)
          await canvas.dispatchEvent(type, {
            pointerId: 1,
            pointerType: 'mouse',
            clientX: panStart.x + dx,
            clientY: panStart.y + dy,
            button,
            buttons,
          });
      } else {
        await page.mouse.down({ button: 'middle' });
        await page.mouse.move(panStart.x + 25, panStart.y + 20);
        await page.mouse.up({ button: 'middle' });
      }
      await expect
        .poll(async () => (await view(canvas)).x)
        .toBeCloseTo(beforePan.x + 25, 4);
      await expect(
        page.getByText('1 point · Enter to finish', { exact: true }),
      ).toBeVisible();
      await pagePoint(page, 360, 144);
      await page.keyboard.press('Enter');
      await expect(
        page.getByRole('button', { name: 'Finish', exact: true }),
      ).toBeHidden();
      await expect(page.getByText('1 selected', { exact: true })).toBeVisible();
      const drawingView = await view(canvas);
      await page
        .getByRole('button', { name: 'Quantities', exact: true })
        .click();
      await expect(canvas).toBeHidden();
      await page.keyboard.press('Escape');
      await expect(page.getByText('1 selected', { exact: true })).toBeVisible();
      await workspaceTab(page, 'plan').click();
      await expect(canvas).toBeVisible();
      await expect
        .poll(async () => (await view(canvas)).zoom)
        .toBe(drawingView.zoom);
      await canvas.focus();
      await page.keyboard.press('Escape');
      await expect(page.getByText('0 selected', { exact: true })).toBeVisible();
      await page
        .getByRole('button', { name: 'Select (V)', exact: true })
        .click();
      const selectionView = await view(canvas);
      await page.mouse.move(
        selectionView.left + selectionView.x + 150 * selectionView.zoom,
        selectionView.top + selectionView.y + 130 * selectionView.zoom,
      );
      await page.mouse.down();
      await page.mouse.move(
        selectionView.left + selectionView.x + 200 * selectionView.zoom,
        selectionView.top + selectionView.y + 155 * selectionView.zoom,
      );
      await page.mouse.up();
      // This box crosses the path without containing either endpoint.
      await expect(page.getByText('1 selected', { exact: true })).toBeVisible();
      await page
        .getByRole('button', { name: 'Fit selection', exact: true })
        .click();
      await expect
        .poll(async () => (await view(canvas)).zoom)
        .not.toBe(selectionView.zoom);
      await expect(
        page.getByRole('button', { name: 'Finish', exact: true }),
      ).toBeHidden();
    },
    { scenario: 'canvas-navigation-and-drawing' },
  );
  const imageUse = await drawing.evaluate((observer) => {
    observer.restore();
    return observer.inspect();
  });
  expect(imageUse.count).toBeGreaterThan(5);
  expect(imageUse.sources).toBe(1);
  expect(imageUse.smoothed).toBe(true);
  const path = testInfo.outputPath('solid-diagnostics.json');
  await writeFile(path, JSON.stringify(artifact, null, 2));
  await testInfo.attach('solid-diagnostics', {
    path,
    contentType: 'application/json',
  });
  expect(artifact.attribution?.reruns.length).toBeGreaterThan(0);
  expectNoDiagnostics(artifact);
  expectNoSilentHolds(artifact);
  expect(errors).toEqual([]);
});

test('wheel frames reuse trace pixels and settle at native resolution', async ({
  page,
}) => {
  await startProject(page);
  await drawWall(page);
  const canvas = page.getByLabel('Drawing canvas', { exact: true });
  const observer = await canvas.evaluateHandle(async (element) => {
    const frame = () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => {
          resolve();
        }),
      );
    await frame();
    await frame();
    const proto = CanvasRenderingContext2D.prototype;
    const stroke = Object.getOwnPropertyDescriptor(proto, 'stroke')
      ?.value as CanvasRenderingContext2D['stroke'];
    const draw = Object.getOwnPropertyDescriptor(proto, 'drawImage')
      ?.value as CanvasRenderingContext2D['drawImage'];
    let direct = 0;
    let cached = 0;
    const layers = new Set<HTMLCanvasElement>();
    proto.stroke = new Proxy(stroke, {
      apply(target, ctx: CanvasRenderingContext2D, args) {
        if (ctx.canvas === element) direct++;
        else cached++;
        Reflect.apply(target, ctx, args);
      },
    });
    proto.drawImage = new Proxy(draw, {
      apply(target, ctx: CanvasRenderingContext2D, args) {
        if (ctx.canvas === element && args[0] instanceof HTMLCanvasElement)
          layers.add(args[0]);
        Reflect.apply(target, ctx, args);
      },
    });
    const rect = element.getBoundingClientRect();
    const frames = [];
    for (let i = 0; i < 4; i++) {
      element.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: -20,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
          cancelable: true,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      await frame();
      frames.push(cached);
    }
    return {
      frames,
      layers: layers.size,
      direct: () => direct,
      restore: () => {
        proto.stroke = stroke;
        proto.drawImage = draw;
      },
    };
  });
  try {
    const { frames, layers } = await observer.evaluate((o) => ({
      frames: o.frames,
      layers: o.layers,
    }));
    expect(layers).toBe(1);
    expect(frames[0]).toBeGreaterThan(0);
    expect(new Set(frames).size).toBe(1);
    await expect
      .poll(() => observer.evaluate((o) => o.direct()))
      .toBeGreaterThan(0);
  } finally {
    await observer.evaluate((o) => {
      o.restore();
    });
  }
});

test('returning to a sheet restores its camera', async ({ page }) => {
  await startProject(page);
  const canvas = page.getByLabel('Drawing canvas', { exact: true });
  const firstId = await canvas.getAttribute('data-sheet-id');
  if (!firstId) throw new Error('Imported sheet was not selected');
  const initial = await view(canvas);
  await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await expect
    .poll(async () => (await view(canvas)).zoom)
    .toBeGreaterThan(initial.zoom);
  const firstView = await view(canvas);
  const choosing = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Import PDF', exact: true }).click();
  await (await choosing).setFiles('tests/fixtures/assessment-plan.pdf');
  await expect(canvas).not.toHaveAttribute('data-sheet-id', firstId);
  await expect(
    page.getByLabel('Drawing canvas', { exact: true }),
  ).toHaveAttribute('aria-busy', 'false');
  await page.locator('.sheet-row').first().click();
  await expect(canvas).toHaveAttribute('data-sheet-id', firstId);
  await expect.poll(async () => (await view(canvas)).zoom).toBe(firstView.zoom);
  const restored = await view(canvas);
  expect(restored.x).toBeCloseTo(firstView.x, 4);
  expect(restored.y).toBeCloseTo(firstView.y, 4);
});

test('drawing pointer bursts repaint once without resizing the PDF canvas', async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await startProject(page);
  await page.getByRole('button', { name: 'Path (L)', exact: true }).click();
  const canvas = page.getByLabel('Drawing canvas', { exact: true });
  const pointerBurst = () =>
    canvas.evaluate(async (element) => {
      const target = element as HTMLCanvasElement;
      const context = target.getContext('2d');
      if (!context) throw new Error('Missing canvas context');
      const frame = () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => {
            resolve();
          }),
        );
      await frame();
      await frame();
      let paints = 0;
      let resizes = 0;
      const draw = context.drawImage.bind(context);
      const descriptor = Object.getOwnPropertyDescriptor(context, 'drawImage');
      Object.defineProperty(context, 'drawImage', {
        configurable: true,
        value: (...args: unknown[]) => {
          paints++;
          Reflect.apply(draw, context, args);
        },
      });
      const observer = new MutationObserver((records) => {
        resizes += records.length;
      });
      observer.observe(target, {
        attributes: true,
        attributeFilter: ['width', 'height'],
      });
      try {
        const bounds = target.getBoundingClientRect();
        // Yield between events so Solid processes each hover update, while the
        // browser has one frame to draw their final state. No timing threshold.
        for (let index = 0; index < 20; index++) {
          target.dispatchEvent(
            new PointerEvent('pointermove', {
              bubbles: true,
              clientX: bounds.left + bounds.width / 2 + index,
              clientY: bounds.top + bounds.height / 2 + index / 2,
            }),
          );
          await Promise.resolve();
        }
        await frame();
        resizes += observer.takeRecords().length;
        return { paints, resizes };
      } finally {
        observer.disconnect();
        if (descriptor) Object.defineProperty(context, 'drawImage', descriptor);
        else Reflect.deleteProperty(context, 'drawImage');
      }
    });
  const { artifact } = await captureBrowserArtifact(
    page,
    async () => {
      expect(await pointerBurst()).toEqual({ paints: 0, resizes: 0 });
      await expect(page.locator('.crosshair-horizontal')).toBeVisible();
      await pagePoint(page, 72, 144);
      await expect(
        page.getByText('1 point · Enter to finish', { exact: true }),
      ).toBeVisible();
      expect(await pointerBurst()).toEqual({ paints: 1, resizes: 0 });
      await expect(page.locator('.crosshair-horizontal')).toBeVisible();
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await page
        .getByRole('button', { name: 'Quantities', exact: true })
        .click();
      await expect(canvas).toBeHidden();
      expect(await pointerBurst()).toEqual({ paints: 0, resizes: 0 });
      await workspaceTab(page, 'plan').click();
      await expect(canvas).toBeVisible();
      await expect(
        page.getByLabel('Drawing canvas', { exact: true }),
      ).toHaveAttribute('aria-busy', 'false');
    },
    { scenario: 'canvas-scheduled-paint' },
  );
  await writeFile(
    testInfo.outputPath('solid-diagnostics.json'),
    JSON.stringify(artifact, null, 2),
  );
  expectNoDiagnostics(artifact);
  expectNoSilentHolds(artifact);
  expect(errors).toEqual([]);
});
