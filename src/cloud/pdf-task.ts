import type { ComputeTask, ModelUpdate, SheetTask } from './jobs';

// The caller scopes this descriptor to a single immutable source PDF.
// A rename or a new scale changes the accompanying metadata, never the
// underlying page. Keep every transform, probe, crop and encoder setting.
export function cacheable(task: ComputeTask | ModelUpdate['task']) {
  return (
    task.kind === 'lines' ||
    task.kind === 'text' ||
    (task.kind === 'image' && task.mode === 'plan' && !task.overlay)
  );
}
function sourcePage({
  pageIndex,
  width,
  height,
  rotation,
  pdfToPage,
}: SheetTask['sheet']) {
  return { pageIndex, width, height, rotation, pdfToPage };
}
export function renderIdentity(task: ComputeTask) {
  if (task.kind === 'calculate' || !cacheable(task)) return task;
  return {
    ...task,
    sheet: sourcePage(task.sheet),
    ...(task.survey
      ? {
          survey: {
            ...task.survey,
            tiles: task.survey.tiles.map((t) => ({
              ...t,
              sheet: sourcePage(t.sheet),
            })),
          },
        }
      : {}),
  };
}
