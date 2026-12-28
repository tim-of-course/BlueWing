import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { accessKey } from './access-key';
import { withReviewProject } from '../../cloud/tests/review-project.mjs';
import { workspaceTab } from './workspace-actions';
import { camera, fits, tapPlan, touchInput } from './review-actions';

test.use({ hasTouch: true, deviceScaleFactor: 2 });

test('review a shared plan and model, ask Wingman and open the MCP reply without editing the estimate', async ({
  page,
  baseURL,
  browserName,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const capture = async (name: string) => {
    if (process.env.BLUEWING_SCREENSHOTS !== '1' || browserName !== 'chromium')
      return;
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({
      path: 'tmp/review-' + name + '.png',
      animations: 'disabled',
      scale: 'css',
    });
  };
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  await withReviewProject(async ({ projectId, reply }) => {
    const path = String(baseURL).startsWith('https:')
      ? 'output/test-owner.txt'
      : 'output/local-owner.txt';
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/?project=' + projectId);
    await (await accessKey(page)).fill((await readFile(path, 'utf8')).trim());
    await button('Sign in').tap();
    const canvas = page.getByLabel('Drawing canvas', { exact: true });
    const picker = button('Choose sheet and takeoff');
    await expect(canvas).toHaveAttribute('data-sheet-id', 'partitions');
    await expect(canvas).toHaveAttribute('aria-busy', 'false');
    await expect(workspaceTab(page, 'plan')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(button('Select (V)')).toBeHidden();
    await fits(page, '.workspace-header');
    await capture('plan');
    await expect(page.locator('.sync-warning')).toHaveCount(0);
    await button('More').tap();
    await button('Project settings').tap();
    const settings = page.getByRole('dialog', { name: 'Workspace settings' });
    await expect(settings.getByLabel('Find a project')).toBeVisible();
    await settings.getByRole('button', { name: 'Close', exact: true }).tap();
    await button('Settings').tap();
    const cloud = page.getByRole('dialog', { name: 'Workspace settings' });
    await fits(page, '.cloud-menu');
    await expect(cloud.getByLabel('Find a project')).toBeInViewport();
    await expect(button('Download open project')).toBeHidden();
    await cloud.getByText('Project files and history').tap();
    await expect(button('Download open project')).toBeVisible();
    await cloud.getByRole('button', { name: 'Close', exact: true }).tap();
    await button('More').tap();
    await button('Quantities').tap();
    await expect(page.locator('.quantities')).toBeVisible();
    const totals = page.getByRole('table', { name: 'Material totals' });
    await expect(totals).toContainText('120 sticks');
    await fits(page, '.quantities');
    await expect(button('Export JSON')).toBeHidden();
    await capture('totals');
    await page.getByText('Export', { exact: true }).tap();
    await expect(button('Export JSON')).toBeVisible();
    await totals.getByRole('button', { name: 'Show on plan' }).first().tap();
    await expect(workspaceTab(page, 'plan')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await button('Fit').tap();
    // Observe actual sources submitted to this canvas on a high-DPI device.
    // The test exercises real PDFium rendering and never substitutes pixels.
    const paints = await canvas.evaluateHandle((element) => {
      const ctx = (element as HTMLCanvasElement).getContext('2d');
      if (!ctx) throw new Error('Missing drawing context');
      const sizes = { overview: 0, detail: 0 };
      // eslint-disable-next-line @typescript-eslint/unbound-method
      ctx.drawImage = new Proxy(ctx.drawImage, {
        apply(draw, context: unknown, args: Parameters<typeof ctx.drawImage>) {
          const [source] = args;
          if (source instanceof ImageBitmap)
            sizes.overview = Math.max(
              sizes.overview,
              source.width,
              source.height,
            );
          if (source instanceof HTMLCanvasElement)
            sizes.detail = Math.max(sizes.detail, source.width, source.height);
          Reflect.apply(draw, context, args);
        },
      });
      return sizes;
    });
    await picker.tap();
    const sheets = page.getByRole('dialog', { name: 'Sheets and takeoffs' });
    await expect(sheets).toBeVisible();
    await fits(page, '.review-sheets');
    await capture('sheets');
    await sheets.getByRole('searchbox').fill('ceiling');
    await expect(
      sheets.getByRole('button', { name: /Partition plan/ }),
    ).toHaveCount(0);
    await sheets.getByRole('button', { name: /Reflected ceiling plan/ }).tap();
    await expect(canvas).toHaveAttribute('data-sheet-id', 'ceiling');
    await picker.tap();
    await sheets.getByRole('button', { name: /Partition plan/ }).tap();
    await expect(canvas).toHaveAttribute('data-sheet-id', 'partitions');
    await expect(canvas).toHaveAttribute('aria-busy', 'false');

    // Center of the boardroom's west wall in the studio fixture.
    await tapPlan(page, 894, 552);
    const details = page.getByLabel('Selected takeoff item', { exact: true });
    await expect(details).toContainText('Partition 1');
    await expect(details).toContainText('3-5/8″ 20EQ steel stud');
    await expect(details).toContainText('5/8″ drywall');
    await capture('item');
    await button('Fit selection').tap();
    // Zoom past the overview's sampling density even on a 1x viewport.
    await page.mouse.move(195, 320);
    await page.mouse.wheel(0, -320);
    await expect.poll(async () => (await camera(page)).zoom).toBeGreaterThan(1);
    await expect
      .poll(async () => (await paints.jsonValue()).detail)
      .toBeGreaterThan(0);
    const actual = await paints.jsonValue();
    expect(actual.overview).toBe(2048);
    expect(actual.detail).toBeLessThanOrEqual(2048);
    if (process.env.BLUEWING_SCREENSHOTS === '1')
      console.log('Phone source dimensions', actual);
    await button('Fit selection').tap();
    await capture('detail');
    await button('Ask Wingman').tap();
    const editor = page.getByRole('dialog', { name: 'Mark up view' });
    await expect(editor.getByRole('button', { name: 'Done' })).toBeEnabled();
    await fits(page, '.view-editor[open]');
    const ink = await editor.getByLabel('View markup surface').boundingBox();
    if (!ink) throw new Error('Missing view markup canvas');
    const tail: [number, number] = [
      ink.x + ink.width * 0.23,
      ink.y + ink.height * 0.23,
    ];
    const tip: [number, number] = [
      ink.x + ink.width * 0.495,
      ink.y + ink.height * 0.31,
    ];
    if (browserName === 'chromium') {
      const touch = await touchInput(page);
      await touch('touchStart', tail);
      // Slow down near the tip so the gesture ends as a stroke, not a fling.
      for (let i = 1; i <= 12; i++) {
        const fraction = 1 - (1 - i / 12) ** 2;
        await touch('touchMove', [
          tail[0] + fraction * (tip[0] - tail[0]),
          tail[1] + fraction * (tip[1] - tail[1]),
        ]);
      }
      await touch('touchEnd');
    } else {
      await page.mouse.move(...tail);
      await page.mouse.down();
      await page.mouse.move(...tip);
      await page.mouse.up();
    }
    await capture('markup');
    await editor.getByRole('button', { name: 'Done' }).tap();
    await expect(workspaceTab(page, 'wingman')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const question = 'Can you check the length and height of this partition?';
    const input = page.getByLabel('Message', { exact: true });
    await input.fill(question);
    await workspaceTab(page, '3d').tap();
    const viewer = page.getByRole('region', { name: '3D construction viewer' });
    await expect(viewer).toContainText(/[1-9][\d,]* objects shown/);
    await expect(viewer.locator('canvas').first()).toBeVisible();
    await expect(viewer.locator('.construction-empty')).toHaveCount(0);
    await fits(page, '.construction-toolbar');
    await capture('model');
    await workspaceTab(page, 'wingman').tap();
    await expect(input).toHaveValue(question);
    await button('Send').tap();
    await expect(page.getByRole('log')).toContainText(question);
    await workspaceTab(page, 'plan').tap();
    const saved = await camera(page);
    await reply(question);
    await expect(workspaceTab(page, 'wingman')).toContainText('1');
    await expect(workspaceTab(page, 'wingman')).toHaveAccessibleDescription(
      '1 unread reply',
    );
    await workspaceTab(page, 'wingman').tap();
    const link = button('Open view: Boardroom · West partition');
    await expect(link).toBeVisible();
    await expect(link.getByRole('img')).toBeVisible();
    await expect(link.getByRole('status')).toHaveCount(0);
    await capture('chat');
    await link.tap();
    await expect(workspaceTab(page, 'plan')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect
      .poll(async () => (await camera(page)).zoom)
      .not.toBe(saved.zoom);
    await capture('reply');
    await button('Return to your view').tap();
    await expect
      .poll(async () => (await camera(page)).zoom)
      .toBeCloseTo(saved.zoom, 6);
    const restored = await camera(page);
    expect(restored.x).toBeCloseTo(saved.x, 6);
    expect(restored.y).toBeCloseTo(saved.y, 6);

    await workspaceTab(page, '3d').tap();
    await expect(viewer.locator('.construction-empty')).toHaveCount(0);
    // Tap the face of the middle wall in the isometric studio fixture.
    await viewer
      .locator('canvas')
      .first()
      .tap({ position: { x: 190, y: 278 } });
    const member = page.getByLabel('Selected construction item', {
      exact: true,
    });
    await expect(member).toContainText('W1');
    await capture('member');
    await member.getByRole('button', { name: 'Ask Wingman' }).tap();
    await expect(editor.getByRole('button', { name: 'Done' })).toBeEnabled();
    await editor.getByRole('button', { name: 'Cancel' }).tap();
    await expect(workspaceTab(page, '3d')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await member.getByRole('button', { name: 'Show on plan' }).tap();
    await expect(details).toContainText('W1');
    await expect(workspaceTab(page, 'plan')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await workspaceTab(page, '3d').tap();
    await expect(member).toBeVisible();
    if (browserName === 'chromium') {
      await button('Close item details').tap();
      const touch = await touchInput(page);
      const model = viewer.locator('canvas').first();
      const frame = await model.boundingBox();
      if (!frame) throw new Error('Missing 3D canvas');
      const x = frame.x + 190,
        y = frame.y + 278;
      // Keep one finger on the original member while zooming with the other.
      const before = await model.screenshot({ scale: 'css' });
      await touch('touchStart', [x, y], [x + 65, y]);
      await touch('touchMove', [x, y], [x + 124, y]);
      await touch('touchEnd');
      await expect(member).toBeHidden();
      await expect
        .poll(async () =>
          before.equals(await model.screenshot({ scale: 'css' })),
        )
        .toBe(false);
      await touch('touchStart', [x, y]);
      await touch('touchMove', [x - 60, y + 35]);
      await touch('touchEnd');
      await expect(viewer.getByLabel('View', { exact: true })).toHaveValue('');
      await expect(member).toBeHidden();
    }
    await viewer.getByLabel('View', { exact: true }).selectOption('front');
    await workspaceTab(page, 'plan').tap();
    await workspaceTab(page, '3d').tap();
    await expect(viewer.getByLabel('View', { exact: true })).toHaveValue(
      'front',
    );
    await workspaceTab(page, 'plan').tap();

    await page.setViewportSize({ width: 1520, height: 910 });
    await expect(workspaceTab(page, 'split')).toBeVisible();
    await button('Fit').click();
    await fits(page, '.workspace-header');
    await expect
      .poll(async () => (await paints.jsonValue()).overview)
      .toBe(7200);
    await paints.dispose();
    await expect(
      page.locator('.wingman-message-view .wingman-preview'),
    ).toHaveCount(2);
    await expect(
      page.locator('.wingman-message-view [role=status]'),
    ).toHaveCount(0);
    await capture('desktop');
    await button('Project menu').click();
    await page
      .locator('.project-menu')
      .getByText('Project settings', { exact: true })
      .click();
    await expect(cloud).toBeVisible();
    await cloud.getByRole('button', { name: 'Close', exact: true }).click();
    await button('Settings').click();
    await cloud.getByRole('button', { name: 'Close', exact: true }).focus();
    await page.keyboard.press('q');
    await cloud.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(workspaceTab(page, 'plan')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await button('Find a sheet').click();
    const search = page.getByRole('searchbox', { name: 'Search sheets' });
    await expect(search).toBeFocused();
    await search.fill('A201');
    await expect(
      page
        .getByRole('dialog', { name: 'Find a sheet' })
        .getByRole('button', { name: /Reflected ceiling plan/ }),
    ).toHaveCount(1);
    await capture('find');
    await search.press('Escape');
    await expect(search).toBeHidden();
    await button('Tools').click();
    await expect(button('Assemblies')).toBeVisible();
    await capture('tools');
    await page.keyboard.press('Escape');
    await workspaceTab(page, 'split').click();
    await expect(viewer).toContainText(/[1-9][\d,]* objects shown/);
    await expect(viewer.locator('.construction-empty')).toHaveCount(0);
    await button('Fit').click();
    await capture('split');
    expect(errors).toEqual([]);
  });
});
