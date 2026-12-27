import { createEffect, onCleanup } from 'solid-js';
import type { WorkspaceController } from '../../app/contracts';
import type { Sheet } from '../../core/types';
import { detailRequest, type ReviewFrame } from '../../pdf/image-resolution';
import type { ViewBounds } from '../../app/wingman-types';

/** Keep the last sharp region aligned during a gesture. Only request a new
 * crop after settling. A failed or canceled refinement never blanks the page. */
export function createReviewDetail(
  frame: () => (ReviewFrame & { sheet: Sheet }) | null,
  render: WorkspaceController['renderRegion'],
  repaint: () => void,
) {
  let detail:
    | {
        sheet: Sheet;
        image: HTMLCanvasElement;
        bounds: ViewBounds;
      }
    | undefined;
  function release() {
    if (!detail) return;
    detail.image.width = detail.image.height = 0;
    detail = undefined;
  }
  onCleanup(release);
  createEffect(
    frame,
    (current) => {
      const request = current && detailRequest(current);
      if (!current || !request || detail?.sheet !== current.sheet) release();
      if (!current || !request) return;
      const abort = new AbortController();
      const { bounds, dimension } = request;
      const timer = setTimeout(() => {
        void render(current.sheet, bounds, dimension, abort.signal)
          .then((image) => {
            if (abort.signal.aborted) {
              image.width = image.height = 0;
              return;
            }
            release();
            detail = { sheet: current.sheet, image, bounds };
            repaint();
          })
          .catch(() => {
            /* The full overview stays visible. */
          });
      }, 140);
      return () => {
        clearTimeout(timer);
        abort.abort();
      };
    },
    { name: 'canvas.reviewDetail' },
  );
  return (context: CanvasRenderingContext2D, sheet: Sheet) => {
    if (detail?.sheet !== sheet) return;
    const { x, y, width, height } = detail.bounds;
    context.drawImage(detail.image, x, y, width, height);
  };
}
