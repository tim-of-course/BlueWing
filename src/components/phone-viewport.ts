// Some phone keyboards resize only the visual viewport. Keep phone controls
// within the visible area without changing desktop layout or browser zoom.
export function trackPhoneViewport(
  element: HTMLElement,
  onResize?: () => void,
) {
  const viewport = window.visualViewport;
  if (!viewport) return;
  function measure() {
    if (!viewport || Math.abs(viewport.scale - 1) > 0.01) return false;
    element.style.setProperty(
      '--review-height',
      String(viewport.height) + 'px',
    );
    element.style.setProperty(
      '--review-top',
      String(viewport.offsetTop) + 'px',
    );
    element.toggleAttribute('data-short', viewport.height < 350);
    return true;
  }
  function resize() {
    if (measure()) onResize?.();
  }
  measure();
  viewport.addEventListener('resize', resize);
  viewport.addEventListener('scroll', measure);
  return () => {
    viewport.removeEventListener('resize', resize);
    viewport.removeEventListener('scroll', measure);
    element.style.removeProperty('--review-height');
    element.style.removeProperty('--review-top');
    element.removeAttribute('data-short');
  };
}
