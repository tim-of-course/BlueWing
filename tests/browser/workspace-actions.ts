import { type Page } from '@playwright/test';

export const projectMenu = (page: Page) =>
  page.getByRole('button', { name: 'Project menu', exact: true });

export async function closeProject(page: Page) {
  await projectMenu(page).click();
  await page
    .getByRole('button', { name: 'Close project', exact: true })
    .click();
}

export async function openTool(
  page: Page,
  name: 'Review' | 'Construction' | 'Assemblies',
) {
  await page.getByRole('button', { name: 'Tools', exact: true }).click();
  await page.getByRole('button', { name, exact: true }).click();
}

const titles = {
  plan: 'Plan',
  '3d': '3D',
  split: 'Split',
  quantities: 'Quantities',
  wingman: 'Wingman',
};
export function workspaceTab(page: Page, name: keyof typeof titles) {
  return page
    .getByRole('navigation', { name: 'Workspace view' })
    .getByRole('button', { name: titles[name], exact: true });
}

export async function showModelFilters(page: Page) {
  const button = page.getByRole('button', {
    name: 'Model filters',
    exact: true,
  });
  if ((await button.getAttribute('aria-expanded')) !== 'true')
    await button.click();
}
