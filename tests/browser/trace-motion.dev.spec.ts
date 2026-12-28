import { expect, test, type Page } from '@playwright/test';

interface Sequences {
  failures: string[];
  ran: Record<string, number>;
  compared: number;
  dragging: number;
  unreleased: number;
  copies: number;
  peak: number;
}
interface Harness {
  traceSequences(
    count: number,
    seed: number,
    steps: number,
    moving: boolean,
  ): Promise<Sequences>;
  traceSwitches(
    count: number,
    switches: number,
  ): Promise<{ created: number; copies: number; peak: number; left: number }>;
  traceDrags(
    count: number,
    drags: number,
  ): Promise<{
    worst: number;
    tried: number;
    copies: number;
    created: number;
  }>;
}

// About 4 points an item: 60 is an ordinary sheet and 500 a crowded one.
const ordinary = 60;
const crowded = 500;
const limit = 32 * 1024 * 1024;

async function open(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/tests/browser/trace-motion-harness.html');
  await expect(page.locator('body')).toHaveAttribute('data-ready', 'true');
  return errors;
}

for (const seed of [1, 6])
  test(`a crowded sheet settles to a complete draw after any sequence (${String(seed)})`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const errors = await open(page);
    const result = await page.evaluate(
      ([count, seed]) =>
        (window as unknown as Harness).traceSequences(count, seed, 60, false),
      [crowded, seed] as const,
    );
    expect(result.failures).toEqual([]);
    expect(result.compared).toBe(120);
    expect(result.dragging).toBeGreaterThan(0);
    expect(result.copies).toBeGreaterThan(50);
    expect(result.unreleased).toBe(0);
    expect(errors).toEqual([]);
  });

test('an ordinary sheet is completely drawn in every moving frame', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const errors = await open(page);
  const result = await page.evaluate(
    (count) =>
      (window as unknown as Harness).traceSequences(count, 3, 150, true),
    ordinary,
  );
  expect(result.failures).toEqual([]);
  expect(result.dragging).toBeGreaterThan(0);
  expect(result.copies).toBe(0);
  expect(errors).toEqual([]);
});

test('moving images stay bounded and are released across sheet switches', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await open(page);
  const result = await page.evaluate(
    (count) => (window as unknown as Harness).traceSwitches(count, 300),
    crowded,
  );
  expect(result.created).toBeGreaterThan(100);
  expect(result.peak).toBeGreaterThan(limit * 0.9);
  expect(result.peak).toBeLessThanOrEqual(limit);
  expect(result.left).toBe(0);
});

test('a dragged corner keeps its place among the other items', async ({
  page,
}) => {
  await open(page);
  const result = await page.evaluate(
    (count) => (window as unknown as Harness).traceDrags(count, 20),
    crowded,
  );
  expect(result.tried).toBe(20);
  // Later frames of a drag reuse the images its first frame drew.
  expect(result.created).toBeGreaterThan(0);
  expect(result.copies).toBeGreaterThan(result.created * 2);
  // Rounding while blending two transparent images, never a covered item.
  expect(result.worst).toBeLessThanOrEqual(8);
});
