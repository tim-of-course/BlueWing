import { expect, test } from '@playwright/test';
import { accessKey } from './access-key';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

// Opt-in only. This exercises a signed-in AI host and consumes model usage.
test('a real Codex client answers a new Wingman question using only the copied prompt', async ({
  page,
  baseURL,
}) => {
  test.skip(
    process.env.BLUEWING_TEST_CODEX !== '1' ||
      test.info().project.name !== 'chromium',
    'Requires explicit Codex host test and Chromium clipboard access',
  );
  test.setTimeout(330000);
  const started = Date.now();
  const report = (msg: string) => {
    console.log(String(Math.round((Date.now() - started) / 1000)) + 's ' + msg);
  };
  const dir = await mkdtemp(join(tmpdir(), 'wingman-'));
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  let paired = false;
  let link = '';
  const external = process.env.BLUEWING_TEST_CHAT === '1';
  const slow = process.env.BLUEWING_SLOW_APPROVAL === '1';
  const proof =
    'output/conversation-' +
    (String(baseURL).startsWith('https:') ? 'pilot' : 'local') +
    (slow ? '-delayed' : '');
  let pending: Promise<number | null> | undefined;
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    const key = String(baseURL).startsWith('https:')
      ? 'output/test-owner.txt'
      : 'output/local-owner.txt';
    await (await accessKey(page)).fill((await readFile(key, 'utf8')).trim());
    await button('Sign in').click();
    await page.getByRole('button', { name: /Start with Wingman/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Set up Wingman' });
    if (await dialog.getByRole('combobox').count())
      await dialog.getByRole('combobox').selectOption('');
    const name = 'Remote agent ' + randomUUID().slice(0, 6);
    await dialog.getByLabel('New project name').fill(name);
    await button('Create and continue').click();
    await button('Terminal AI').click();
    if (external) {
      await dialog.getByRole('button', { name: 'My AI chat' }).click();
      await expect(dialog.getByLabel('prompt', { exact: true })).toHaveValue(
        /--wait --chat/,
      );
    }
    await page
      .context()
      .grantPermissions(['clipboard-read', 'clipboard-write']);
    await button('Copy prompt').click();
    await expect(button('Prompt copied')).toBeVisible();
    const text = await page.evaluate(() => navigator.clipboard.readText());
    link = text.match(/https?:[^\s]+\/pair\/[a-f0-9-]+/)?.[0] ?? '';
    if (
      !link ||
      new URL(link).origin !== new URL(String(baseURL)).origin ||
      !text.includes('--wait')
    )
      throw Error('Incorrect prompt');
    report('Copied setup prompt from mobile UI, project ' + name);
    await button('Open Wingman').click();
    const child = spawn(
      process.platform === 'win32' ? 'codex.exe' : 'codex',
      [
        'exec',
        '--ignore-user-config',
        '--skip-git-repo-check',
        '--ephemeral',
        '--approve-for-me',
        '-',
      ],
      {
        cwd: dir,
        windowsHide: true,
        env: {
          ...process.env,
          BLUEWING_CLOUD_HOME: join(dir, 'profiles'),
          BLUEWING_CONNECTION: '',
        },
        timeout: 240000,
      },
    );
    let response = '';
    child.stdout.on('data', (chunk: Buffer) => {
      response += chunk.toString();
    });
    child.stderr.resume();
    child.stdin.end(text);
    pending = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => {
        resolve(code);
      });
    });
    report('Sent exact clipboard text to Codex in an empty directory');
    await page
      .getByRole('log')
      .getByRole('button', { name: 'Connect AI app' })
      .click();
    await button('Terminal AI').click();
    const ended = pending.then(() => {
      throw Error('AI stopped before pairing.');
    });
    await Promise.race([
      button('Allow terminal').waitFor({ timeout: 150000 }),
      ended,
    ]);
    report('Terminal requested permission');
    // Simulate switching devices and approving after the AI host's short command timeout.
    await page.waitForTimeout(slow ? 75000 : 4000);
    await button('Allow terminal').click();
    paired = true;
    report('Clicked Allow terminal');
    if (external) {
      await expect(dialog.getByText('Terminal connected')).toBeVisible();
      expect(await pending).toBe(0);
      if (!response.includes(name))
        throw new Error('No project confirmation in the regular chat');
      await button('Open Wingman').click();
      await expect(button('My AI chat')).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await expect(page.locator('.wingman-message-agent')).toHaveCount(0);
      report('Confirmed project name in the AI chat with no Wingman greeting');
      return;
    }
    await Promise.race([
      dialog.getByText('New reply in Wingman').waitFor({ timeout: 60000 }),
      ended,
    ]);
    await button('Open Wingman').click();
    const log = page.getByRole('log');
    await expect(log).toContainText('Hello from your terminal AI');
    report('Greeting visible in Wingman');
    const nonce = randomUUID().slice(0, 6);
    const query =
      'What project are we in? Reply here with the project name and the code ' +
      nonce +
      '.';
    await page.getByLabel('Message', { exact: true }).fill(query);
    await button('Send').click();
    report('Sent via Wingman only: ' + query);
    const answer = log.locator('.wingman-message-agent').last();
    await expect(answer).toContainText(name, { timeout: 120000 });
    await expect(answer).toContainText(nonce);
    report('Confirmed project name and new code in Wingman response');
    const listening = page.locator('.wingman');
    await expect(listening).toHaveAttribute('data-listening', 'true', {
      timeout: 45000,
    });
    report('Listening again after first reply');
    // Wait through one server renewal to distinguish a durable conversation from a single read.
    await page.waitForTimeout(31000);
    await expect(listening).toHaveAttribute('data-listening', 'true');
    const followup = randomUUID().slice(0, 6);
    await page
      .getByLabel('Message', { exact: true })
      .fill(
        'Reply in Wingman with the original code and this second code ' +
          followup +
          '.',
      );
    await button('Send').click();
    await expect(answer).toContainText(followup, { timeout: 75000 });
    await expect(answer).toContainText(nonce);
    await expect(listening).toHaveAttribute('data-listening', 'true', {
      timeout: 30000,
    });
    report(
      'Received second answer with both codes and verified listening continued',
    );
    await page.screenshot({ path: proof + '-followup.png' });
    await expect(page.locator('.wingman-status')).toHaveCount(0);
    await expect(page.locator('.wingman-route')).toHaveCount(0);
    await button('My AI chat').click();
    await expect(button('My AI chat')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByLabel('Message', { exact: true })).toBeHidden();
    await log.screenshot({ path: proof + '.png' });
    await writeFile(proof + '.txt', await log.innerText());
    expect(await pending).toBe(0);
  } finally {
    try {
      if (link) {
        const key = link.split('/').at(-1) ?? '';
        await page.evaluate(
          async ({ key, paired }) => {
            const resp = await fetch(
              '/api/' + (paired ? 'connections/' : 'pairings/') + key,
              { method: 'DELETE', headers: { 'x-bluewing-api': '1' } },
            );
            if (!resp.ok) throw Error('Could not retire QA access');
          },
          { key, paired },
        );
        report('Removed temporary QA access');
      }
    } finally {
      if (pending) await pending.catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }
});
