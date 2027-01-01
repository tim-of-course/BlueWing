import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { accessKey } from './access-key';

test('an owner imports a skill and a connected agent reads and edits it', async ({
  page,
  baseURL,
  request,
}) => {
  const origin = String(baseURL);
  const name = 'check-' + crypto.randomUUID().slice(0, 8);
  const key = (
    await readFile(
      origin.startsWith('https:')
        ? 'output/test-owner.txt'
        : 'output/local-owner.txt',
      'utf8',
    )
  ).trim();
  await page.goto('/');
  await (await accessKey(page)).fill(key);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Workspace settings' });
  await settings.getByRole('button', { name: 'Skills', exact: true }).click();
  await expect(
    settings.getByRole('button', { name: 'Import SKILL.md' }),
  ).toBeEnabled();
  await settings.getByLabel('Skill file').setInputFiles({
    name: 'SKILL.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from(
      `---\nname: ${name}\ndescription: Browser check\n---\n\nUse 5% waste.\n`,
    ),
  });
  await expect(settings.getByLabel('Name', { exact: true })).toHaveValue(name);
  await settings.getByRole('button', { name: 'Save skill' }).click();
  await settings.getByRole('button', { name: 'Edit', exact: true }).click();
  const text = settings.getByLabel('Instructions');
  await expect(text).toHaveValue('Use 5% waste.');
  await text.fill('Use 10% waste.');
  await settings.getByRole('button', { name: 'Save skill' }).click();
  await expect(settings.getByText('Use 10% waste.')).toBeVisible();

  const { token, credential } = await page.evaluate(async () => {
    const response = await fetch('/api/connections', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bluewing-api': '1' },
      body: JSON.stringify({ label: 'Skill check', writable: true }),
    });
    return (await response.json()) as { token: string; credential: string };
  });
  const call = async (tool: string, args: object) => {
    const response = await request.post('/mcp', {
      headers: {
        authorization: 'Bearer ' + token,
        accept: 'application/json, text/event-stream',
      },
      data: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: tool, arguments: args },
      },
    });
    const raw = await response.text();
    const message = JSON.parse(
      raw.startsWith('{') ? raw : (/^data: (.*)$/m.exec(raw)?.[1] ?? '{}'),
    ) as { result: { content: { text: string }[] } };
    return JSON.parse(message.result.content[0]?.text ?? '{}') as {
      guide?: string;
      content?: string;
      revision?: number;
      skills?: { name: string }[];
    };
  };
  const read = (args: object) => call('skill_read', args);
  try {
    const index = await read({});
    expect(index.guide).toContain('# Working in Bluewing');
    expect(index.skills?.map((s) => s.name)).toContain(name);
    const saved = await read({ name });
    expect(saved.content).toBe('Use 10% waste.');
    await call('skill_edit', {
      name,
      revision: saved.revision,
      replace: [{ find: '10%', with: '12%' }],
    });
    // The open copy is now out of date, so it cannot overwrite the agent.
    await settings.getByRole('button', { name: 'Edit', exact: true }).click();
    await settings.getByLabel('Instructions').fill('Use 1% waste.');
    await settings.getByRole('button', { name: 'Save skill' }).click();
    await expect(settings.getByText(/This skill changed/)).toBeVisible();
    await settings.getByRole('button', { name: 'Cancel', exact: true }).click();
    await settings.getByRole('button', { name: 'All skills' }).click();
    await settings.getByRole('button', { name: 'Open ' + name }).click();
    await expect(settings.getByText('Use 12% waste.')).toBeVisible();
  } finally {
    await page.evaluate(async (id) => {
      await fetch('/api/connections/' + id, {
        method: 'DELETE',
        headers: { 'x-bluewing-api': '1' },
      });
    }, credential);
    await settings.getByRole('button', { name: 'Delete ' + name }).click();
    await settings
      .getByRole('button', { name: 'Confirm delete ' + name })
      .click();
  }
  await expect(
    settings.getByRole('button', { name: 'Open ' + name }),
  ).toBeHidden();
});
