import { expect, type Page } from '@playwright/test';

export async function camera(page: Page) {
  return page
    .getByLabel('Drawing canvas', { exact: true })
    .evaluate((element) => {
      const box = element.getBoundingClientRect();
      return {
        x: box.x + Number(element.getAttribute('data-camera-x')),
        y: box.y + Number(element.getAttribute('data-camera-y')),
        zoom: Number(element.getAttribute('data-camera-zoom')),
      };
    });
}

export async function tapPlan(page: Page, x: number, y: number) {
  const view = await camera(page);
  await page.touchscreen.tap(view.x + x * view.zoom, view.y + y * view.zoom);
}

export async function fits(page: Page, selector: string) {
  await expect
    .poll(
      () =>
        page.locator(selector).evaluate((element) => {
          const box = element.getBoundingClientRect();
          return (
            box.left >= -1 &&
            box.right <= window.innerWidth + 1 &&
            box.bottom <= window.innerHeight + 1 &&
            box.top >= -1 &&
            element.scrollWidth <= element.clientWidth + 1
          );
        }),
      { message: 'Check viewport fit for ' + selector },
    )
    .toBe(true);
}

// True multi-pointer events in Chromium, including capture and cancellation.
export async function touchInput(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  return (
    type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel',
    ...points: [number, number][]
  ) =>
    cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: points.map(([x, y], id) => ({ id, x, y })),
    });
}
