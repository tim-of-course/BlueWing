import { expect, test, type Page } from '@playwright/test';
import type { Directory, Skill } from '../../src/cloud/protocol';
import { fits } from './review-actions';

const email = 'long.address.for.an.estimator@commercial-construction.example';
const project = 'North Building — Second Floor ' + 'A'.repeat(55);
const skill: Skill = {
  name: 'company-estimating',
  description: 'Use the company scope and waste rules for every new estimate.',
  content:
    '# Scale\n\nCheck the **sheet scale** first.\n\n- Walls\n  - Framing\n\n| Item | Waste |\n| --- | --- |\n| Board | 5% |\n\n<img src=x onerror=alert(1)> [bad](javascript:alert(1))',
  revision: 2,
  updated: 1785283823,
};

// Keep these layout cases independent of the pilot's sign-in configuration
// and never change a real member, even when running against hosted assets.
async function settings(page: Page, role: 'owner' | 'viewer') {
  const user = { id: '1', name: 'Alex', role };
  const account: Directory = {
    user: { ...user, orgId: 'team', orgName: 'Lakeview Construction' },
    members: [user, { id: '2', name: 'Sam', email, role: 'editor' }],
    projects: [
      { id: 'project', name: project, revision: 5, updated: 1785283823 },
    ],
    trashed:
      role === 'owner'
        ? [{ id: 'old', name: project, deletes: 1786493423 }]
        : [],
    allowance: { limit: 1000, used: 12, revision: 1 },
    storage: { bytes: 1024, limit: 2 ** 30 },
    emailSignIn: true,
    connections: [],
  };
  await page.route('**/api/account', (route) =>
    route.fulfill({ json: account }),
  );
  await page.route('**/api/skills', (route) =>
    route.fulfill({ json: [skill] }),
  );
  await page.route('**/api/skills/*', (route) =>
    route.fulfill({ json: skill }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Workspace settings' });
  const button = (name: string) =>
    dialog.getByRole('button', { name, exact: true });
  const check = async (section: string) => {
    await expect(button(section)).toHaveAttribute('aria-current', 'true');
    await fits(page, '.cloud-menu');
    const panel = dialog.getByRole('region', { name: section });
    await expect(panel).toBeVisible();
    expect(
      await panel.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1);
    for (const name of ['Projects', 'Agents', 'Skills', 'Team', 'Close'])
      await expect(button(name)).toBeInViewport({ ratio: 1 });
  };
  return { dialog, button, check };
}

test.describe('phone settings', () => {
  test.use({ viewport: { width: 320, height: 568 }, hasTouch: true });

  test('opening an editor reveals the form and keeps save errors in view', async ({
    page,
  }) => {
    const { dialog, button } = await settings(page, 'owner');
    await button('Team').tap();
    await button('Edit email').tap();
    await expect(button('Save email')).toBeInViewport({ ratio: 1 });
    await button('Cancel').tap();

    const others = Array.from({ length: 6 }, (_, i) => ({
      ...skill,
      name: 'scope-' + String(i),
    }));
    await page.route('**/api/skills', (route) =>
      route.fulfill({ json: [...others, skill] }),
    );
    await button('Skills').tap();
    const open = button('Open ' + skill.name);
    await open.tap();
    await button('Edit').tap();
    await expect(
      dialog.getByRole('heading', { name: 'Edit ' + skill.name }),
    ).toBeInViewport({ ratio: 1 });
    await page.route('**/api/skills/*', (route) =>
      route.fulfill({ status: 409, json: { error: 'This skill changed.' } }),
    );
    await button('Save skill').tap();
    const error = dialog.getByRole('alert');
    await expect(error).toHaveText('This skill changed.');
    await expect(error).toBeInViewport({ ratio: 1 });
    await button('Cancel').tap();
    await button('All skills').tap();
    await expect(open).toBeInViewport({ ratio: 1 });
  });

  test('sections fit, new sections start at the top and a key stays reachable in landscape', async ({
    page,
  }) => {
    const { dialog, button, check } = await settings(page, 'owner');
    await dialog.getByText('Project files and history').tap();
    await expect(button('Import .bluewing')).toBeVisible();
    await dialog.getByText('Trashed (1)').tap();
    await expect(button('Recover')).toBeVisible();
    await button('Delete').tap();
    await expect(button('Move to trash')).toBeVisible();
    await check('Projects');

    await button('Agents').tap();
    await dialog.getByText('Create a connection key').tap();
    await expect(dialog.getByLabel('Key permission')).toHaveValue('edit');
    await dialog.getByLabel('Key permission').selectOption('draft');
    await expect(dialog.getByLabel('Helper project')).toHaveCount(0);
    await dialog.getByLabel('Team helper').check();
    await dialog.getByLabel('Helper project').selectOption('project');
    await button('Create key').scrollIntoViewIfNeeded();
    await expect(button('Create key')).toBeInViewport({ ratio: 1 });
    await check('Agents');

    await button('Skills').tap();
    await expect(button('New skill')).toBeInViewport();
    await button('Open company-estimating').tap();
    await check('Skills');
    await button('Edit').tap();
    await expect(dialog.getByLabel('Instructions')).toHaveValue(skill.content);
    await check('Skills');
    await button('Cancel').tap();
    await button('Team').tap();
    await expect(dialog.getByText(email)).toBeVisible();
    await button('Add member').tap();
    await expect(dialog.getByLabel('Member email')).toHaveAccessibleDescription(
      /personal access key/,
    );
    for (const name of ['Member name', 'Member email', 'Role'])
      expect(
        await dialog.getByLabel(name).evaluate((el) => el.clientWidth),
        name + ' should have a full row on narrow phones',
      ).toBeGreaterThan(200);
    await button('Cancel').tap();
    await button('Add email').tap();
    const address = dialog.getByLabel('Sign-in email for Alex');
    await address.focus();
    // Some mobile keyboards leave the layout viewport unchanged.
    await page.evaluate(() => {
      const viewport = window.visualViewport;
      if (!viewport) throw new Error('No visual viewport');
      Object.defineProperties(viewport, {
        height: { configurable: true, value: 218 },
        offsetTop: { configurable: true, value: 45 },
      });
      viewport.dispatchEvent(new Event('resize'));
    });
    const bounds = await address.boundingBox();
    expect(bounds?.y).toBeGreaterThanOrEqual(44);
    expect(bounds && bounds.y + bounds.height).toBeLessThanOrEqual(264);
    await page.evaluate(() => {
      const viewport = window.visualViewport;
      if (!viewport) return;
      Reflect.deleteProperty(viewport, 'height');
      Reflect.deleteProperty(viewport, 'offsetTop');
      viewport.dispatchEvent(new Event('resize'));
    });
    await button('Cancel').tap();
    await dialog
      .locator('summary')
      .filter({ hasText: 'Cloud jobs today' })
      .tap();
    await check('Team');

    const key = 'example-'.repeat(7);
    await page.route('**/api/members', (route) =>
      route.fulfill({ json: { key } }),
    );
    await button('Add member').tap();
    await dialog.getByLabel('Member name').fill('Jamie');
    await button('Add member').tap();
    const shown = dialog.getByLabel(/Copy this private key/);
    await expect(shown).toHaveValue(key);
    await expect(shown).toBeInViewport();
    expect(
      await shown.evaluate((el) => el.scrollHeight - el.clientHeight),
    ).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width: 667, height: 320 });
    await check('Team');
    await button('Hide').tap();
    await expect(shown).toBeHidden();
    await button('Close').tap();
    await expect(dialog).toBeHidden();
  });
});

test('owners can link a sign-in email or add a member by email without issuing a key', async ({
  page,
}) => {
  const { dialog, button } = await settings(page, 'owner');
  const changes: unknown[] = [];
  await page.route('**/api/members**', async (route) => {
    changes.push(route.request().postDataJSON());
    await route.fulfill({ json: { key: null } });
  });
  await button('Team').click();
  await button('Add email').click();
  await dialog.getByLabel('Sign-in email for Alex').fill('alex@example.com');
  await button('Save email').click();
  await expect(dialog.getByRole('status')).toHaveText('Sign-in email saved.');
  await button('Add member').click();
  await dialog.getByLabel('Member name').fill('Pat');
  await dialog.getByLabel('Member email').fill('pat@example.com');
  await dialog.getByRole('combobox', { name: 'Role' }).selectOption('editor');
  await button('Add member').click();
  await expect(dialog.getByRole('status')).toContainText(
    'sign in with that email',
  );
  await expect(dialog.getByLabel(/Copy this private key/)).toBeHidden();
  expect(changes).toEqual([
    { email: 'alex@example.com' },
    { name: 'Pat', email: 'pat@example.com', role: 'editor' },
  ]);
});

test('viewers can read skills and team details without owner controls', async ({
  page,
}) => {
  // Closing must not depend on an exit animation.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { dialog, button, check } = await settings(page, 'viewer');
  await button('Skills').click();
  await expect(button('New skill')).toBeHidden();
  await button('Open company-estimating').click();
  await expect(dialog.getByText('Check the sheet scale first.')).toBeVisible();
  await expect(button('Edit')).toBeHidden();
  await expect(button('Delete company-estimating')).toBeHidden();
  await check('Skills');
  await button('All skills').click();
  await button('Team').click();
  await expect(dialog.getByText(email)).toBeVisible();
  await expect(button('Add member')).toBeHidden();
  await expect(button('Edit email')).toBeHidden();
  await check('Team');
  await button('Close').click();
  await expect(dialog).toBeHidden();
});

test('skills read as formatted Markdown and edits can be previewed', async ({
  page,
}) => {
  const { dialog, button } = await settings(page, 'owner');
  let saved: unknown;
  await button('Skills').click();
  await button('Open company-estimating').click();
  await expect(dialog.getByRole('heading', { name: 'Scale' })).toBeVisible();
  await expect(dialog.locator('.markdown strong')).toHaveText('sheet scale');
  await expect(dialog.locator('.markdown li li')).toHaveText('Framing');
  await expect(dialog.getByRole('cell', { name: 'Board' })).toBeVisible();
  // Markup and unsafe links in a skill stay inert.
  await expect(dialog.getByText('<img src=x')).toBeVisible();
  await expect(dialog.locator('.markdown :is(img, a)')).toHaveCount(0);

  await button('Edit').click();
  await dialog.getByLabel('Instructions').fill('## Waste\n\nUse *5%*.');
  await button('Preview').click();
  await expect(dialog.getByRole('heading', { name: 'Waste' })).toBeVisible();
  await button('Preview').click();
  await expect(dialog.getByLabel('Instructions')).toHaveValue(
    '## Waste\n\nUse *5%*.',
  );
  await page.route('**/api/skills/*', (route) => {
    saved = route.request().postDataJSON();
    return route.fulfill({
      json: { ...skill, content: '## Waste\n\nUse *5%*.', revision: 3 },
    });
  });
  await button('Save skill').click();
  await expect(button('Edit')).toBeVisible();
  await expect(dialog.locator('.markdown em')).toHaveText('5%');
  expect(saved).toEqual({
    description: skill.description,
    content: '## Waste\n\nUse *5%*.',
    revision: 2,
  });
});
