import { parseLength, lengthHint } from '../../core/length';
import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from 'solid-js';
import type { DrawingTool, WorkspaceController } from '../../app/contracts';
import type { Observation } from '../../app/application';
import type {
  Geometry,
  LengthUnit,
  Point,
  Project,
  Sheet,
} from '../../core/types';
import { deductionGeometryIds } from '../../core/takeoffs';
import {
  categoryColor,
  geometryCategories,
  geometryMatchesCategories,
  matchesCategories,
} from '../../core/categories';
import {
  distance,
  hitTestGeometry,
  hitTestGeometrySweep,
  pathLength,
  polygonArea,
} from '../../core/geometry';
import {
  buildObjectSummary,
  indexOutputsByGeometry,
  type ObjectReviewStatus,
} from '../../core/object-summary';
import { inspectReview } from '../../core/review';
import HoverPopover, { ObjectOverview } from './HoverPopover';
import Icon from '../WorkspaceIcon';
import { quantityLabel } from '../quantity-label';
import type { AnnotationKind } from '../../core/annotations';
import { createAnnotationEditor } from './annotation-editor';
import type { WingmanVisual } from '../../app/wingman-types';
import { paintAnnotation, paintViewAnnotations } from './annotations';
import { drawTraces, nearTrace, TraceLayer } from './trace-layer';
import { paintTakeoff } from './paint';
import type { PlanView, ViewportPort } from '../../app/wingman-types';
import { paintPlanPresentation } from '../WingmanPreview';
import { registerCanvasCapture } from '../../platform/canvas-capture';
import {
  displayDimension,
  PAGE_PREVIEW_DIMENSION,
} from '../../pdf/image-resolution';
import { createReviewDetail } from './review-detail';
import type { RasterLease } from '../../pdf/raster';
import type { FinishPerformanceSpan } from '../../performance/recorder';

/** Canvas-local CSS pixels = camera offset + page coordinates * zoom. */
interface Camera {
  x: number;
  y: number;
  zoom: number;
}
interface SheetView {
  camera: Camera;
  width: number;
  height: number;
}
interface SheetImage {
  sheet: Sheet;
  lease: RasterLease;
  full: boolean;
  finishDisplay?: FinishPerformanceSpan;
}

function cameraForView(
  current: Sheet | undefined,
  size: { width: number; height: number },
  saved?: SheetView,
  reviewing?: boolean,
): Camera {
  if (saved)
    return {
      ...saved.camera,
      x: saved.camera.x + (size.width - saved.width) / 2,
      y: saved.camera.y + (size.height - saved.height) / 2,
    };
  if (!current) return { x: 0, y: 0, zoom: 1 };
  const zoom = Math.max(
    0.02,
    Math.min(
      (size.width - (reviewing ? 24 : 64)) / current.width,
      (size.height - (reviewing ? 24 : 64)) / current.height,
    ),
  );
  return {
    x: (size.width - current.width * zoom) / 2,
    y: (size.height - current.height * zoom) / 2,
    zoom,
  };
}
interface Draft {
  kind: Exclude<DrawingTool, 'select' | 'annotations'>;
  points: Point[];
  sheetId: string;
  expected: Observation;
}
interface HoverTarget {
  id: string;
  context: string;
  anchor: Point;
}
type Edit =
  | { kind: 'point'; geometry: Geometry; expected: Observation }
  | {
      kind: 'move';
      ids: string[];
      dx: number;
      dy: number;
      expected: Observation;
    };
type Gesture =
  | { kind: 'pan'; start: Point; camera: Camera }
  | {
      kind: 'select';
      start: Point;
      previous: string[];
      subtract: boolean;
    }
  | {
      kind: 'point';
      start: Point;
      geometry: Geometry;
      index: number;
      expected: Observation;
    }
  | {
      kind: 'move';
      start: Point;
      ids: string[];
      expected: Observation;
    };

/** Rectangle selection intersects independent objects, without topology promotion. */
function intersectsSelection(
  geometry: Geometry,
  start: Point,
  end: Point,
): boolean {
  const left = Math.min(start.x, end.x);
  const right = Math.max(start.x, end.x);
  const top = Math.min(start.y, end.y);
  const bottom = Math.max(start.y, end.y);
  if (
    geometry.points.some(
      (point) =>
        point.x >= left &&
        point.x <= right &&
        point.y >= top &&
        point.y <= bottom,
    )
  )
    return true;
  if (geometry.kind === 'count') return false;
  if (
    geometry.kind === 'area' &&
    hitTestGeometry(geometry, { x: left, y: top }, 0)
  )
    return true;
  for (
    let index = 0;
    index < geometry.points.length - (geometry.kind === 'path' ? 1 : 0);
    index++
  ) {
    const a = geometry.points[index];
    const b = geometry.points[(index + 1) % geometry.points.length];
    if (!a || !b) continue;
    let enter = 0;
    let exit = 1;
    for (const [origin, delta, min, max] of [
      [a.x, b.x - a.x, left, right],
      [a.y, b.y - a.y, top, bottom],
    ] as const) {
      if (delta === 0) {
        if (origin < min || origin > max) exit = -1;
      } else {
        const first = (min - origin) / delta;
        const last = (max - origin) / delta;
        enter = Math.max(enter, Math.min(first, last));
        exit = Math.min(exit, Math.max(first, last));
      }
    }
    if (enter <= exit) return true;
  }
  return false;
}

export default function DrawingCanvas(props: {
  controller: WorkspaceController;
  tool: DrawingTool;
  annotationChoice?: AnnotationKind | 'edit';
  onAnnotationCreated?: () => void;
  onError: (message: string) => void;
  onDraftChange?: (dirty: boolean) => void;
  /** Captures snapped page coordinates before any selection or drawing edit. */
  onPickPoint?: (point: Point) => void;
  interactionDisabled?: boolean;
  reviewing?: boolean;
  onAsk?(): void;
  presentationActive?: boolean;
  messageView?: WingmanVisual | null;
  active?: boolean;
  onViewport?: (port: ViewportPort<PlanView>) => void;
}) {
  let canvas: HTMLCanvasElement | undefined;
  let container: HTMLDivElement | undefined;
  let gesture: Gesture | null = null;
  let savingNow = false;
  let spaceDown = false;
  let brushPrevious: Point | null = null;
  let brushSelection: Set<string> | null = null;
  const [brushMode, setBrushMode] = createSignal<'add' | 'subtract' | null>(
    null,
    { name: 'canvas.brushSelectionMode' },
  );
  const [panCursor, setPanCursor] = createSignal<'grab' | 'grabbing' | null>(
    null,
  );
  const [sheetViews, setSheetViews] = createSignal(
    new Map<string, SheetView>(),
    { name: 'canvas.sheetViews' },
  );
  let lastDrawingClick: { time: number; point: Point } | null = null;
  const [viewport, setViewport] = createSignal(
    { width: 1, height: 1, dpr: 1 },
    { name: 'canvas.viewport' },
  );
  // Leases belong to the imperative painter, which reads them at draw time.
  let heldImage: SheetImage | null = null;
  let paintedImage: RasterLease | undefined;
  let paintFrame = 0;
  function replaceImage(next: SheetImage | null) {
    const previous = heldImage;
    heldImage = next;
    previous?.lease.release();
    schedulePaint();
  }
  const [draft, setDraft] = createSignal<Draft | null>(null, {
    name: 'canvas.draft',
  });
  const [edit, setEdit] = createSignal<Edit | null>(null, {
    name: 'canvas.editPreview',
  });
  const [hover, setHover] = createSignal<Point | null>(null);
  const [hoverTarget, setHoverTarget] = createSignal<HoverTarget | null>(null, {
    name: 'canvas.hoveredId',
  });
  // While the plan is hidden, its memos read only `active`, so project edits skip them.
  const objectIndex = createMemo(
    () =>
      indexOutputsByGeometry(
        props.active === false ? null : props.controller.quantities(),
      ),
    { lazy: true, name: 'canvas.objectIndex' },
  );
  let reviewCache:
    | {
        project: Project;
        marks: Map<string, ObjectReviewStatus>;
        slow: boolean;
      }
    | undefined;
  function objectReview(project: Project) {
    if (reviewCache?.project !== project) {
      const marks = new Map<string, ObjectReviewStatus>();
      const storedMarks = Object.values(project.review?.marks ?? {});
      let slow = reviewCache?.project.id === project.id && reviewCache.slow;
      if (storedMarks.length && !slow) {
        const started = performance.now();
        const inspected = inspectReview(project);
        slow = performance.now() - started > 16;
        for (const mark of inspected.marks) {
          if (mark.effectiveStatus === 'missing') continue;
          marks.set(
            `${mark.target.kind}:${mark.target.id}`,
            slow ? mark.status : mark.effectiveStatus,
          );
        }
      } else {
        for (const mark of storedMarks) {
          if (
            mark.target.kind === 'geometry' &&
            !project.geometries[mark.target.id]
          )
            continue;
          marks.set(`${mark.target.kind}:${mark.target.id}`, mark.status);
        }
      }
      reviewCache = { project, marks, slow };
    }
    return reviewCache.marks;
  }
  const [cursor, setCursor] = createSignal<{
    point: Point;
    sheetId: string;
  } | null>(null, {
    name: 'canvas.cursor',
  });
  const [snapped, setSnapped] = createSignal(false);
  const [selectionBox, setSelectionBox] = createSignal<{
    start: Point;
    end: Point;
  } | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [failure, setFailure] = createSignal('');
  const [length, setLength] = createSignal('');
  const [unit, setUnit] = createSignal<LengthUnit>('ft');
  const sheet = createMemo(
    () => {
      const id = props.controller.activeSheetId();
      return id ? props.controller.project()?.sheets[id] : undefined;
    },
    { name: 'canvas.activeSheet' },
  );
  const draftMeasurement = createMemo(
    () => {
      const current = draft();
      if (!current || (current.kind !== 'path' && current.kind !== 'area'))
        return;
      const scale = sheet()?.calibration?.feetPerUnit;
      if (scale === undefined)
        return current.kind === 'area'
          ? 'Scale not set — measurements appear after Set scale (R).'
          : 'Scale not set — lengths appear after Set scale (R).';
      if (current.points.length < (current.kind === 'path' ? 2 : 3)) return;
      const path = current.kind === 'path';
      const value = path
        ? pathLength(current.points) * scale
        : polygonArea(current.points) * scale ** 2;
      if (Number.isFinite(value))
        return quantityLabel(value, path ? 'ft' : 'ft2');
    },
    { name: 'canvas.draftMeasurement' },
  );
  const draftPointLabel = () => {
    const current = draft();
    const count = current?.points.length ?? 0;
    const unit = current?.kind === 'count' ? 'marker' : 'point';
    return `${String(count)} ${unit}${count === 1 ? '' : 's'}`;
  };
  const editLabel = () => {
    const current = edit();
    if (current?.kind === 'point') return 'Moving point…';
    const count = current?.ids.length ?? 0;
    return `Moving ${String(count)} ${count === 1 ? 'item' : 'items'}…`;
  };
  const [presentation, setPresentation] = createSignal<PlanView | null>(null);
  const activePresentation = createMemo(() =>
    props.presentationActive && presentation()?.sheetId === sheet()?.id
      ? presentation()
      : null,
  );
  function sheetGeometries() {
    const project = props.controller.project();
    const tags =
      project && activePresentation() ? geometryCategories(project) : {};
    return Object.values(project?.geometries ?? {}).filter(
      (item) =>
        item.sheetId === sheet()?.id &&
        (activePresentation()
          ? (!activePresentation()?.visibleGeometryIds ||
              activePresentation()?.visibleGeometryIds?.includes(item.id)) &&
            geometryMatchesCategories(
              tags[item.id] ?? [],
              props.controller.categoryFilter(),
            )
          : props.controller.visibleGeometryIds().has(item.id)),
    );
  }
  const geometries = createMemo(
    (): Geometry[] => (props.active === false ? [] : sheetGeometries()),
    {
      name: 'canvas.geometries',
      equals: (previous, next) =>
        previous.length === next.length &&
        previous.every((item, index) => item === next[index]),
    },
  );
  const selectedIds = createMemo(() => new Set(props.controller.selection()), {
    name: 'canvas.selectedIds',
  });
  const geometryColors = createMemo(
    () => {
      if (props.active === false) return {};
      const project = props.controller.project();
      if (!project) return {};
      const categories = activePresentation()
        ? geometryCategories(project)
        : props.controller.visibleCategoryTags();
      const filter = props.controller.categoryFilter();
      return Object.fromEntries(
        Object.keys(project.geometries).map((id) => [
          id,
          (categories[id] ?? [])
            .filter((name) => matchesCategories(name, filter))
            .map((name) => categoryColor(project, name)),
        ]),
      );
    },
    {
      name: 'canvas.geometryColors',
      equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    },
  );
  const renderSheet = createMemo(() => sheet(), {
    name: 'canvas.renderSheet',
    equals: (previous, next) =>
      previous?.id === next?.id &&
      previous?.assetId === next?.assetId &&
      previous?.pageIndex === next?.pageIndex &&
      previous?.width === next?.width &&
      previous?.height === next?.height &&
      previous?.rotation === next?.rotation,
  });
  const pdfRequest = createMemo(
    () => {
      const current = props.active === false ? undefined : renderSheet();
      return current
        ? { current, controller: props.controller, reviewing: props.reviewing }
        : null;
    },
    { name: 'canvas.pdfRequest' },
  );
  const [pdfResult, setPdfResult] = createSignal<{
    request: NonNullable<ReturnType<typeof pdfRequest>>;
    error: string;
    fade: boolean;
  } | null>(null, { name: 'canvas.pdfResult' });
  const renderResult = createMemo(() => {
    const result = pdfResult();
    return result?.request === pdfRequest() ? result : undefined;
  });
  const loading = createMemo(() => !!pdfRequest() && !renderResult());
  const renderError = () => renderResult()?.error ?? '';
  const fadeImage = () => renderResult()?.fade ?? false;
  const crosshair = createMemo(
    () => {
      const current = cursor();
      return current?.sheetId === sheet()?.id &&
        !props.reviewing &&
        !panCursor() &&
        !props.interactionDisabled
        ? current?.point
        : undefined;
    },
    { name: 'canvas.crosshair' },
  );
  const annotationEditor = createAnnotationEditor({
    controller: () => props.controller,
    sheet,
    context: () => canvas?.getContext('2d'),
    choice: () => props.annotationChoice ?? 'edit',
    pixel: () => 1 / camera().zoom,
    created: () => props.onAnnotationCreated?.(),
    error: (message) => {
      props.onError(message);
    },
  });
  const editingAnnotations = () =>
    props.tool === 'annotations' && props.controller.annotationsVisible();
  const annotationContext = createMemo(() =>
    JSON.stringify([
      editingAnnotations(),
      sheet()?.id,
      props.controller.project()?.id,
    ]),
  );
  createEffect(
    annotationContext,
    () => {
      annotationEditor.cancel();
      annotationEditor.select(null);
    },
    { name: 'canvas.annotationContext' },
  );
  const dirty = () =>
    draft() !== null ||
    edit() !== null ||
    !!annotationEditor.preview() ||
    !!annotationEditor.textEdit();
  const hoverBlocked = () =>
    props.tool !== 'select' ||
    props.active === false ||
    !!props.interactionDisabled ||
    !!props.onPickPoint ||
    !!draft() ||
    !!edit() ||
    !!selectionBox() ||
    !!brushMode() ||
    !!panCursor() ||
    saving() ||
    !!annotationEditor.textEdit();
  const overlayOpen = () =>
    Array.from(
      document.querySelectorAll('[role="dialog"],dialog[open],[role="menu"]'),
    ).some(
      (overlay) =>
        overlay.getClientRects().length > 0 &&
        getComputedStyle(overlay).visibility === 'visible',
    );
  let hoverFrame = 0;
  let hoverSuppressed = true;
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let hoverOverlay: MutationObserver | undefined;
  let latestHover: { local: Point; page: Point } | undefined;
  let lastHoverTest: Point | undefined;
  let candidateId: string | null = null;
  let shownId: string | null = null;
  let warmUntil = 0;
  let avoidPopover: ((point: Point) => void) | null = null;

  function resetPopover() {
    clearTimeout(hoverTimer);
    if (hoverFrame) cancelAnimationFrame(hoverFrame);
    hoverFrame = 0;
    latestHover = undefined;
    lastHoverTest = undefined;
    candidateId = null;
    warmUntil = 0;
    shownId = null;
    hoverOverlay?.disconnect();
  }

  function hidePopover() {
    const wasShowing = shownId !== null;
    resetPopover();
    if (wasShowing) setHoverTarget(null);
  }

  function schedulePopover(local: Point, page: Point) {
    latestHover = { local, page };
    if (hoverFrame) return;
    hoverFrame = requestAnimationFrame(() => {
      hoverFrame = 0;
      const pointer = latestHover;
      if (
        !pointer ||
        (lastHoverTest && distance(pointer.local, lastHoverTest) < 2)
      )
        return;
      lastHoverTest = pointer.local;
      const id = hitAt(pointer.page)?.id ?? null;
      if (id === shownId) avoidPopover?.(pointer.local);
      if (id === candidateId) return;
      candidateId = id;
      clearTimeout(hoverTimer);
      if (id === shownId) return;
      const context = hoverContext();
      hoverTimer = setTimeout(
        () => {
          if (
            context !== hoverContext() ||
            hoverBlocked() ||
            gesture ||
            brushSelection ||
            spaceDown ||
            savingNow ||
            overlayOpen()
          ) {
            hidePopover();
            return;
          }
          if (!id) {
            shownId = null;
            warmUntil = performance.now() + 600;
            hoverOverlay?.disconnect();
            setHoverTarget(null);
            return;
          }
          if (
            !latestHover ||
            !geometries().some((geometry) => geometry.id === id)
          ) {
            hidePopover();
            return;
          }
          shownId = id;
          setHoverTarget({ id, context, anchor: latestHover.local });
          if (!hoverOverlay) {
            hoverOverlay = new MutationObserver(() => {
              if (overlayOpen()) hidePopover();
            });
          }
          hoverOverlay.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['hidden', 'open', 'role'],
          });
        },
        id ? (shownId || performance.now() < warmUntil ? 90 : 280) : 150,
      );
    });
  }
  const hoverContext = createMemo(
    () =>
      JSON.stringify([
        props.controller.project()?.id,
        props.controller.project()?.takeoffId,
        sheet()?.id,
      ]),
    { name: 'canvas.hoverContext' },
  );
  const visibleHover = createMemo<{
    target: HoverTarget;
    visible: boolean;
  } | null>(
    (previous) => {
      const target = hoverTarget();
      if (!target) return null;
      // A hidden card needs a fresh dwell even if its previous context returns.
      if (previous?.target === target && !previous.visible) return previous;
      const visible =
        !hoverBlocked() &&
        target.context === hoverContext() &&
        geometries().some((geometry) => geometry.id === target.id);
      return previous?.target === target && previous.visible === visible
        ? previous
        : { target, visible };
    },
    { name: 'canvas.visibleHover' },
  );
  const visibleHoverTarget = () => {
    const hover = visibleHover();
    return hover?.visible ? hover.target : null;
  };
  const reviewSummary = createMemo(
    () => {
      if (!props.reviewing || props.active === false) return;
      const [id] = props.controller.selection();
      const project = props.controller.project();
      if (!id || !project || project.geometries[id]?.sheetId !== sheet()?.id)
        return;
      return buildObjectSummary(
        project,
        objectIndex(),
        id,
        objectReview(project),
      );
    },
    { name: 'canvas.reviewSelection' },
  );
  const hoverSummary = createMemo(
    () => {
      const target = visibleHoverTarget();
      if (!target) return null;
      const project = props.controller.project();
      if (!project) return null;
      const summary = buildObjectSummary(
        project,
        objectIndex(),
        target.id,
        objectReview(project),
      );
      return summary ? { summary, anchor: target.anchor } : null;
    },
    { name: 'canvas.hoverSummary' },
  );
  createEffect(
    hoverContext,
    () => {
      resetPopover();
      const projectId = untrack(() => props.controller.project()?.id);
      if (reviewCache?.project.id !== projectId) reviewCache = undefined;
    },
    { name: 'canvas.dismissHoverOnContextChange' },
  );
  createEffect(
    () => ({ blocked: hoverBlocked(), visible: geometries() }),
    ({ blocked, visible }) => {
      hoverSuppressed = blocked;
      if (
        blocked ||
        (shownId && !visible.some((geometry) => geometry.id === shownId))
      ) {
        resetPopover();
      } else if (
        candidateId &&
        !visible.some((geometry) => geometry.id === candidateId)
      ) {
        clearTimeout(hoverTimer);
        candidateId = shownId;
        lastHoverTest = undefined;
      }
    },
    { name: 'canvas.dismissUnavailableHover' },
  );
  onCleanup(() => {
    clearTimeout(hoverTimer);
    if (hoverFrame) cancelAnimationFrame(hoverFrame);
    hoverOverlay?.disconnect();
  });
  const viewKey = createMemo(
    () => {
      const current = renderSheet();
      return JSON.stringify([
        props.controller.project()?.id,
        current?.id,
        current?.width,
        current?.height,
        current?.rotation,
      ]);
    },
    { name: 'canvas.viewKey' },
  );
  // Camera is derived in the same flush as sheet/viewport changes, never relayed by an effect.
  const camera = createMemo(
    () =>
      cameraForView(
        renderSheet(),
        viewport(),
        sheetViews().get(viewKey()),
        props.reviewing,
      ),
    {
      name: 'canvas.camera',
      equals: (a, b) => a.x === b.x && a.y === b.y && a.zoom === b.zoom,
    },
  );
  function setCamera(next: Camera | ((old: Camera) => Camera)) {
    const { key, size, current } = untrack(() => ({
      key: viewKey(),
      size: viewport(),
      current: renderSheet(),
    }));
    if (!current) return;
    setSheetViews((old) =>
      new Map(old).set(key, {
        camera:
          typeof next === 'function'
            ? next(cameraForView(current, size, old.get(key), props.reviewing))
            : next,
        width: size.width,
        height: size.height,
      }),
    );
  }
  function fit() {
    setCamera(cameraForView(sheet(), viewport(), undefined, props.reviewing));
  }
  function fitSelection() {
    const selected = selectedIds();
    const points = geometries()
      .filter((item) => selected.has(item.id))
      .flatMap((item) => item.points);
    if (!points.length) return;
    const left = Math.min(...points.map((point) => point.x));
    const right = Math.max(...points.map((point) => point.x));
    const top = Math.min(...points.map((point) => point.y));
    const bottom = Math.max(...points.map((point) => point.y));
    const size = viewport();
    // Leave the selected segment entirely above the item card on a phone.
    const availableHeight =
      props.reviewing && reviewSummary() ? size.height * 0.64 : size.height;
    const zoom = Math.max(
      0.02,
      Math.min(
        20,
        (size.width - (props.reviewing ? 40 : 96)) / Math.max(1, right - left),
        (availableHeight - 96) / Math.max(1, bottom - top),
      ),
    );
    setCamera({
      zoom,
      x: size.width / 2 - ((left + right) / 2) * zoom,
      y: availableHeight / 2 - ((top + bottom) / 2) * zoom,
    });
  }
  let lastFitRequest: number | undefined;
  let fitPending = false;
  createEffect(
    () => ({
      request: props.controller.fitSelectionRequest(),
      active: props.active !== false,
      size: viewport(),
    }),
    ({ request, active, size }) => {
      if (lastFitRequest !== undefined && request !== lastFitRequest)
        fitPending = true;
      lastFitRequest = request;
      if (
        fitPending &&
        active &&
        size.width > 1 &&
        size.height > 1 &&
        container &&
        container.clientWidth > 1 &&
        container.clientHeight > 1
      ) {
        fitPending = false;
        queueMicrotask(fitSelection);
      }
    },
    { name: 'canvas.fitSelectionRequest' },
  );
  createEffect(
    () => ({ dirty: dirty(), notify: props.onDraftChange }),
    ({ dirty: value, notify }) => {
      notify?.(value);
    },
    { name: 'canvas.reportDraft' },
  );
  createEffect(
    pdfRequest,
    (request) => {
      if (!request) {
        replaceImage(null);
        stopBrush();
        return;
      }
      const { current, controller } = request;
      const report = props.onError;
      stopBrush();
      let cancelled = false;
      const renderAbort = new AbortController();
      const previewAbort = new AbortController();
      const startedAt = performance.now();
      // Includes acquisition, decoding and the wait for the first full canvas
      // draw. This measures draw submission, not GPU presentation to the screen.
      const finishDisplay = controller.performanceSpan('page.display', {
        pageId: current.id,
      });
      const dimension = displayDimension(current, request.reviewing);
      const cached = controller.cachedSheetImage(current, dimension);
      const preview = cached ? null : controller.cachedSheetPreview(current);
      let fullReady = !!cached;
      replaceImage(
        cached
          ? { sheet: current, lease: cached, full: true, finishDisplay }
          : preview
            ? { sheet: current, lease: preview, full: false }
            : null,
      );
      if (!cached && !preview && !request.reviewing) {
        // A saved preview can arrive before the master finishes decoding. Both
        // requests share the existing page cache and a cold master render.
        void controller
          .acquireSheet(current, PAGE_PREVIEW_DIMENSION, previewAbort.signal)
          .then((rendered) => {
            if (cancelled || fullReady) rendered.release();
            else replaceImage({ sheet: current, lease: rendered, full: false });
          })
          .catch(() => {
            /* The master request owns loading failures. */
          });
      }
      void controller
        .acquireSheet(current, dimension, renderAbort.signal)
        .then((rendered) => {
          if (!cancelled) {
            fullReady = true;
            previewAbort.abort();
            replaceImage({
              sheet: current,
              lease: rendered,
              full: true,
              finishDisplay,
            });
            setPdfResult({
              request,
              error: '',
              fade: performance.now() - startedAt > 120,
            });
          } else rendered.release();
        })
        .catch((reason: unknown) => {
          if (cancelled) return;
          finishDisplay({ success: false });
          const message =
            reason instanceof Error ? reason.message : String(reason);
          setPdfResult({ request, error: message, fade: false });
          report(message);
        });
      return () => {
        cancelled = true;
        renderAbort.abort();
        previewAbort.abort();
        finishDisplay({ success: false, cancelled: true });
      };
    },
    { name: 'canvas.loadPdf' },
  );
  onCleanup(() => {
    heldImage?.lease.release();
    heldImage = null;
  });
  const previewingAnnotation = createMemo(
    () => editingAnnotations() && !!annotationEditor.preview(),
  );
  const moving = createMemo(() => {
    const current = edit();
    return current?.kind === 'move' ? current.ids : current?.geometry.id;
  });
  const traces = createMemo(
    () => {
      if (props.active === false) return null;
      const project = props.controller.project();
      const items = geometries();
      const target = moving();
      const ids = new Set(typeof target === 'string' ? [target] : target);
      return {
        items,
        fixed:
          target === undefined
            ? items
            : items.filter((item) => !ids.has(item.id)),
        translated: Array.isArray(target)
          ? items.filter((item) => ids.has(item.id))
          : [],
        selected: selectedIds(),
        colors: geometryColors(),
        deductionIds: project ? deductionGeometryIds(project) : [],
      };
    },
    { name: 'canvas.traces' },
  );
  const planState = createMemo(
    () => {
      const scene = traces();
      if (!scene) return null;
      return {
        size: viewport(),
        camera: camera(),
        sheet: sheet(),
        scene,
        edit: edit(),
        annotations: annotationEditor.annotations(),
        previewingAnnotation: previewingAnnotation(),
        selectedAnnotation:
          editingAnnotations() && props.annotationChoice === 'edit'
            ? annotationEditor.selectedId()
            : null,
        presentation: activePresentation(),
        messageView: props.presentationActive ? props.messageView : null,
      };
    },
    { name: 'canvas.planState' },
  );
  const paintState = createMemo(
    () => {
      const plan = planState();
      if (!plan) return null;
      const currentDraft = draft();
      const isSnapped = snapped();
      const showHover =
        isSnapped ||
        (currentDraft &&
          currentDraft.kind !== 'count' &&
          !(
            currentDraft.kind === 'calibrate' &&
            currentDraft.points.length === 2
          ));
      return {
        plan,
        draft: currentDraft,
        annotationPreview: editingAnnotations()
          ? annotationEditor.preview()
          : null,
        hover: showHover ? hover() : null,
        snapped: isSnapped,
        selectionBox: selectionBox(),
      };
    },
    { name: 'canvas.paintState' },
  );
  type Plan = NonNullable<ReturnType<typeof planState>>;
  let retained:
    | { plan: Plan; image: SheetImage | null; layer?: HTMLCanvasElement }
    | undefined;
  function releasePlan() {
    if (retained?.layer) retained.layer.width = 0;
    retained = undefined;
  }
  onCleanup(releasePlan);

  const paintDetail = createReviewDetail(
    () => {
      const request = pdfRequest();
      return request?.reviewing && !loading()
        ? { sheet: request.current, size: viewport(), camera: camera() }
        : null;
    },
    (sheet, bounds, dimension, signal) =>
      props.controller.renderRegion(sheet, bounds, dimension, signal),
    schedulePaint,
  );
  const fixedLayer = new TraceLayer();
  const movingLayer = new TraceLayer();
  let previous: Plan | undefined;
  let settle: ReturnType<typeof setTimeout> | undefined;
  function releaseTraces() {
    clearTimeout(settle);
    fixedLayer.release();
    movingLayer.release();
    previous = undefined;
  }
  onCleanup(releaseTraces);

  function paintTraces(ctx: CanvasRenderingContext2D, state: Plan) {
    const { scene, camera, size, edit, presentation } = state;
    const changed =
      previous?.scene !== scene ||
      previous.size !== size ||
      previous.sheet !== state.sheet;
    const inMotion =
      (!changed && previous?.camera !== camera) ||
      (edit && previous?.edit !== edit);
    if (changed) releaseTraces();
    previous = state;
    // Only a moving preview lifts the edit above other objects. Once still,
    // composite directly over the plan in document order, at native resolution.
    if (!presentation && inMotion && scene.items.length) {
      fixedLayer.draw(ctx, scene.fixed, scene, camera, size);
      if (edit?.kind === 'point')
        drawTraces(ctx, [edit.geometry], scene, camera, size);
      if (edit?.kind === 'move')
        movingLayer.draw(
          ctx,
          scene.translated,
          scene,
          {
            ...camera,
            x: camera.x + edit.dx * camera.zoom,
            y: camera.y + edit.dy * camera.zoom,
          },
          size,
        );
      clearTimeout(settle);
      settle = setTimeout(() => {
        releasePlan();
        schedulePaint();
      }, 130);
      return;
    }
    let displayed = scene.items;
    if (presentation?.mode === 'plan') displayed = [];
    else if (edit?.kind === 'point')
      displayed = displayed.map((item) =>
        item.id === edit.geometry.id ? edit.geometry : item,
      );
    else if (edit?.kind === 'move') {
      const moved = new Set(edit.ids);
      displayed = displayed.map((item) =>
        moved.has(item.id)
          ? {
              ...item,
              points: item.points.map((p) => ({
                x: p.x + edit.dx,
                y: p.y + edit.dy,
              })),
            }
          : item,
      );
    }
    drawTraces(ctx, displayed, scene, camera, size, () => {
      if (presentation)
        paintPlanPresentation(
          ctx,
          scene.items,
          presentation,
          1 / camera.zoom,
          scene.deductionIds,
        );
    });
  }

  function paintPlan(
    ctx: CanvasRenderingContext2D,
    state: Plan,
    image: SheetImage | null,
  ) {
    ctx.setTransform(state.size.dpr, 0, 0, state.size.dpr, 0, 0);
    ctx.setLineDash([]);
    ctx.fillStyle = '#0f1218';
    ctx.fillRect(0, 0, state.size.width, state.size.height);
    if (!state.sheet) {
      releaseTraces();
      return;
    }
    ctx.translate(state.camera.x, state.camera.y);
    ctx.scale(state.camera.zoom, state.camera.zoom);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, state.sheet.width, state.sheet.height);
    if (image && state.presentation?.mode !== 'takeoff') {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(
        image.lease.source,
        0,
        0,
        state.sheet.width,
        state.sheet.height,
      );
      paintDetail(ctx, image.sheet);
      if (image.full && paintedImage !== image.lease) {
        paintedImage = image.lease;
        props.controller.recordSheetPaint(state.sheet.id);
      }
    }
    const pixel = 1 / state.camera.zoom;
    paintTraces(ctx, state);
    for (const annotation of state.annotations) {
      if (
        state.previewingAnnotation &&
        state.selectedAnnotation === annotation.id
      )
        continue;
      paintAnnotation(
        ctx,
        annotation,
        pixel,
        state.selectedAnnotation === annotation.id,
      );
    }
    const marked = state.messageView;
    if (
      marked?.view.kind === 'plan' &&
      marked.view.sheetId === state.sheet.id &&
      marked.annotations
    ) {
      const bounds = marked.view.bounds;
      ctx.save();
      ctx.translate(bounds.x, bounds.y);
      paintViewAnnotations(
        ctx,
        marked.annotations,
        bounds.width,
        bounds.height,
        pixel,
      );
      ctx.restore();
    }
  }
  function paintScene(
    state: NonNullable<ReturnType<typeof paintState>>,
    image: SheetImage | null,
  ) {
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const { plan } = state;
    const width = Math.round(plan.size.width * plan.size.dpr);
    const height = Math.round(plan.size.height * plan.size.dpr);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const transient =
      !plan.edit &&
      plan.sheet &&
      (state.draft ||
        state.snapped ||
        state.selectionBox ||
        state.annotationPreview);
    if (!transient || retained?.plan !== plan || retained.image !== image)
      releasePlan();

    if (retained?.layer) {
      ctx.resetTransform();
      ctx.drawImage(retained.layer, 0, 0);
      ctx.setTransform(plan.size.dpr, 0, 0, plan.size.dpr, 0, 0);
      ctx.translate(plan.camera.x, plan.camera.y);
      ctx.scale(plan.camera.zoom, plan.camera.zoom);
      ctx.setLineDash([]);
    } else {
      paintPlan(ctx, plan, image);
      // Snapshot only on a second paint with the same plan. Moving the
      // camera every frame never allocates or copies a viewport.
      if (retained) {
        const layer = document.createElement('canvas');
        layer.width = width;
        layer.height = height;
        const context = layer.getContext('2d');
        if (context) {
          context.drawImage(canvas, 0, 0);
          retained.layer = layer;
        }
      } else if (transient) retained = { plan, image };
    }
    if (!plan.sheet) return;
    const pixel = 1 / plan.camera.zoom;
    if (state.annotationPreview)
      paintAnnotation(ctx, state.annotationPreview, pixel);
    if (state.draft?.sheetId === plan.sheet.id) {
      const points = [...state.draft.points];
      if (
        state.hover &&
        state.draft.kind !== 'count' &&
        !(state.draft.kind === 'calibrate' && points.length === 2)
      )
        points.push(state.hover);
      ctx.save();
      ctx.setLineDash([5 * pixel, 4 * pixel]);
      paintTakeoff(
        ctx,
        [
          {
            id: 'draft',
            name: '',
            sheetId: plan.sheet.id,
            kind: state.draft.kind === 'calibrate' ? 'path' : state.draft.kind,
            points,
          },
        ],
        { colors: { draft: '#6366f1' }, unitsPerPixel: pixel },
      );
      ctx.restore();
      for (const point of state.draft.points) {
        ctx.beginPath();
        ctx.arc(point.x, point.y, 3 * pixel, 0, Math.PI * 2);
        ctx.fillStyle = '#6366f1';
        ctx.fill();
      }
    }
    if (state.hover && state.snapped) {
      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = pixel;
      ctx.strokeRect(
        state.hover.x - 5 * pixel,
        state.hover.y - 5 * pixel,
        10 * pixel,
        10 * pixel,
      );
    }
    if (state.selectionBox) {
      const { start, end } = state.selectionBox;
      ctx.fillStyle = '#3b82f622';
      ctx.strokeStyle = '#60a5fa';
      ctx.lineWidth = pixel;
      ctx.setLineDash([5 * pixel, 3 * pixel]);
      ctx.fillRect(start.x, start.y, end.x - start.x, end.y - start.y);
      ctx.strokeRect(start.x, start.y, end.x - start.x, end.y - start.y);
    }
  }
  function schedulePaint() {
    if (!paintFrame) paintFrame = requestAnimationFrame(flushPaint);
  }
  function flushPaint() {
    if (paintFrame) cancelAnimationFrame(paintFrame);
    paintFrame = 0;
    const state = untrack(paintState);
    if (state) {
      const finish = props.controller.performanceSpan('canvas.paint', {
        purpose: state.plan.edit?.kind ?? state.draft?.kind ?? 'plan',
        geometryCount: state.plan.scene.items.length,
      });
      const image =
        heldImage?.sheet === untrack(renderSheet) ? heldImage : null;
      try {
        paintScene(state, image);
        if (
          image?.full &&
          paintedImage === image.lease &&
          state.plan.presentation?.mode !== 'takeoff'
        )
          image.finishDisplay?.({ success: true });
      } finally {
        finish();
      }
    }
  }
  createEffect(
    paintState,
    (state) => {
      if (!state) {
        releasePlan();
        releaseTraces();
        if (paintFrame) cancelAnimationFrame(paintFrame);
        paintFrame = 0;
      } else schedulePaint();
    },
    { name: 'canvas.paintScene' },
  );
  onSettled(() => {
    if (!canvas) return;
    const unregister = registerCanvasCapture(canvas, flushPaint);
    return () => {
      unregister();
      if (paintFrame) cancelAnimationFrame(paintFrame);
    };
  });

  function localPoint(event: { clientX: number; clientY: number }): Point {
    const bounds = canvas?.getBoundingClientRect();
    return {
      x: event.clientX - (bounds?.left ?? 0),
      y: event.clientY - (bounds?.top ?? 0),
    };
  }
  function pagePoint(event: { clientX: number; clientY: number }): Point {
    const point = localPoint(event);
    const current = camera();
    return {
      x: (point.x - current.x) / current.zoom,
      y: (point.y - current.y) / current.zoom,
    };
  }
  function snap(point: Point, bypass: boolean, omitId?: string): Point {
    if (bypass) {
      setSnapped(false);
      return point;
    }
    let nearest = 9 / camera().zoom;
    let result = point;
    for (const geometry of geometries()) {
      if (geometry.id === omitId || !nearTrace(geometry, point, nearest))
        continue;
      for (const endpoint of geometry.points) {
        const separation = distance(point, endpoint);
        if (separation < nearest) {
          nearest = separation;
          result = endpoint;
        }
      }
    }
    const currentDraft = draft();
    const previous =
      currentDraft?.kind !== 'count' ? currentDraft?.points.at(-1) : undefined;
    if (result === point && previous && !omitId) {
      const angle = Math.atan2(point.y - previous.y, point.x - previous.x);
      const target = (Math.round(angle / (Math.PI / 4)) * Math.PI) / 4;
      if (Math.abs(angle - target) <= Math.PI / 60) {
        const length = distance(previous, point);
        result = {
          x: previous.x + length * Math.cos(target),
          y: previous.y + length * Math.sin(target),
        };
      }
    }
    setSnapped(result !== point);
    return { ...result };
  }
  function cancel() {
    if (savingNow) return;
    gesture = null;
    lastDrawingClick = null;
    annotationEditor.cancel();
    setDraft(null);
    setEdit(null);
    setSelectionBox(null);
    setHover(null);
    setSnapped(false);
    setFailure('');
    setLength('');
  }
  async function commit() {
    if (savingNow || props.interactionDisabled) return;
    const currentDraft = draft();
    const currentEdit = edit();
    if (!currentDraft && !currentEdit) return;
    const controller = props.controller;
    const report = props.onError;
    if (currentDraft) {
      const minimum =
        currentDraft.kind === 'area'
          ? 3
          : currentDraft.kind === 'count'
            ? 1
            : 2;
      if (currentDraft.points.length < minimum) {
        setFailure(
          currentDraft.kind === 'count'
            ? 'Place at least 1 marker.'
            : `Add at least ${String(minimum)} points.`,
        );
        return;
      }
    }
    const finish = controller.performanceSpan('canvas.commit', {
      purpose: currentEdit?.kind ?? currentDraft?.kind,
    });
    let success = false;
    savingNow = true;
    setSaving(true);
    setFailure('');
    try {
      if (currentEdit?.kind === 'point')
        await controller.updateGeometry(
          currentEdit.geometry.id,
          { points: currentEdit.geometry.points },
          currentEdit.expected,
        );
      else if (currentEdit?.kind === 'move') {
        controller.setSelection(currentEdit.ids);
        await Promise.resolve();
        await controller.moveSelection(
          currentEdit.dx,
          currentEdit.dy,
          currentEdit.expected,
        );
      } else if (currentDraft) {
        if (currentDraft.kind === 'calibrate') {
          const from = currentDraft.points[0];
          const to = currentDraft.points[1];
          if (from && to)
            await controller.calibrate(
              currentDraft.sheetId,
              from,
              to,
              parseLength(length(), unit()),
              'ft',
              currentDraft.expected,
            );
        } else
          await controller.addGeometry(
            currentDraft.kind,
            currentDraft.points,
            undefined,
            currentDraft.expected,
          );
      }
      setDraft(null);
      lastDrawingClick = null;
      setEdit(null);
      setHover(null);
      setLength('');
      success = true;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setFailure(message);
      report(message);
    } finally {
      savingNow = false;
      setSaving(false);
      finish({ success });
    }
  }
  function stopBrush() {
    brushSelection = null;
    brushPrevious = null;
    setBrushMode(null);
  }
  function paintSelection(point: Point, subtract: boolean) {
    if (!brushSelection || props.interactionDisabled || dirty() || savingNow)
      return;
    const previous = brushPrevious ?? point;
    brushPrevious = point;
    let changed = false;
    for (const item of geometries()) {
      if (!hitTestGeometrySweep(item, previous, point, 10 / camera().zoom))
        continue;
      if (subtract) changed = brushSelection.delete(item.id) || changed;
      else if (!brushSelection.has(item.id)) {
        brushSelection.add(item.id);
        changed = true;
      }
    }
    setBrushMode(subtract ? 'subtract' : 'add');
    if (changed) {
      props.controller.setActiveGroupId(null);
      props.controller.setSelection([...brushSelection]);
    }
  }
  function paintAtCursor(subtract: boolean) {
    const current = cursor();
    if (!current || current.sheetId !== sheet()?.id || spaceDown || gesture)
      return;
    const view = camera();
    paintSelection(
      {
        x: (current.point.x - view.x) / view.zoom,
        y: (current.point.y - view.y) / view.zoom,
      },
      subtract,
    );
  }
  function hitAt(point: Point): Geometry | undefined {
    const items = geometries();
    const tolerance = (props.reviewing ? 12 : 7) / camera().zoom;
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index];
      if (
        item &&
        nearTrace(item, point, tolerance) &&
        hitTestGeometry(item, point, tolerance)
      )
        return item;
    }
  }

  // On the review surface even a drag starting on a selected vertex moves
  // the camera only. Rebase each gesture as fingers land or lift.
  const contacts = new Map<number, Point>();
  let tap: Point | null = null;
  function contactFrame() {
    const [a, b] = contacts.values();
    if (!a) return null;
    return b
      ? {
          center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
          span: Math.max(1, distance(a, b)),
        }
      : { center: a, span: 1 };
  }
  function reviewMove(event: PointerEvent) {
    if (!contacts.has(event.pointerId)) return;
    const point = localPoint(event);
    if (tap && distance(point, tap) < 5) return;
    tap = null;
    const before = contactFrame();
    contacts.set(event.pointerId, point);
    const after = contactFrame();
    if (before && after)
      zoomAt(after.span / before.span, after.center, before.center);
  }
  function releaseContact(event: PointerEvent) {
    if (contacts.delete(event.pointerId)) tap = null;
  }
  function pointerDown(event: PointerEvent) {
    hidePopover();
    if (savingNow || !sheet()) return;
    if (props.reviewing) {
      if (props.interactionDisabled || event.button > 1 || contacts.size >= 2)
        return;
      event.preventDefault();
      canvas?.setPointerCapture(event.pointerId);
      const point = localPoint(event);
      contacts.set(event.pointerId, point);
      tap = contacts.size === 1 && event.button === 0 ? point : null;
      return;
    }
    if (gesture) return;
    if (event.button === 1 || (event.button === 0 && spaceDown)) {
      event.preventDefault();
      canvas?.focus({ preventScroll: true });
      setPanCursor('grabbing');
      setHover(null);
      setSnapped(false);
      brushPrevious = null;
      gesture = { kind: 'pan', start: localPoint(event), camera: camera() };
      canvas?.setPointerCapture(event.pointerId);
      return;
    }
    if (event.button !== 0 || edit() || props.interactionDisabled) return;
    canvas?.focus({ preventScroll: true });
    const current = sheet();
    if (!current) return;
    const point = pagePoint(event);
    if (props.onPickPoint) {
      event.preventDefault();
      if (
        point.x >= 0 &&
        point.y >= 0 &&
        point.x <= current.width &&
        point.y <= current.height
      )
        props.onPickPoint(snap(point, event.shiftKey));
      return;
    }
    if (props.tool === 'annotations') {
      if (annotationEditor.down(point))
        canvas?.setPointerCapture(event.pointerId);
      return;
    }
    if (brushSelection) {
      event.preventDefault();
      paintSelection(point, event.altKey);
      return;
    }
    if (props.tool !== 'select') {
      if (
        point.x < 0 ||
        point.y < 0 ||
        point.x > current.width ||
        point.y > current.height
      )
        return;
      const previous = draft();
      if (previous?.kind === 'calibrate' && previous.points.length === 2)
        return;
      const next = snap(point, event.shiftKey);
      if (event.detail > 1 && previous?.kind !== 'count') return;
      if (
        previous &&
        previous.kind !== 'count' &&
        lastDrawingClick &&
        event.timeStamp - lastDrawingClick.time < 500 &&
        distance(point, lastDrawingClick.point) * camera().zoom < 4
      )
        return;
      if (
        previous?.points.length &&
        distance(previous.points[previous.points.length - 1] ?? next, next) <
          0.01
      )
        return;
      lastDrawingClick = { time: event.timeStamp, point };
      setDraft(
        previous
          ? { ...previous, points: [...previous.points, next] }
          : {
              kind: props.tool,
              points: [next],
              sheetId: current.id,
              expected: props.controller.observe(),
            },
      );
      setFailure('');
      return;
    }
    props.controller.setActiveGroupId(null);
    const selected = props.controller.selection();
    const membership = selectedIds();
    const tolerance = 7 / camera().zoom;
    for (const geometry of geometries()) {
      if (
        !membership.has(geometry.id) ||
        !nearTrace(geometry, point, tolerance)
      )
        continue;
      const index = geometry.points.findIndex(
        (endpoint) => distance(point, endpoint) <= tolerance,
      );
      if (index !== -1 && !event.shiftKey && !event.altKey) {
        gesture = {
          kind: 'point',
          start: point,
          geometry,
          index,
          expected: props.controller.observe(),
        };
        canvas?.setPointerCapture(event.pointerId);
        return;
      }
    }
    const hit = hitAt(point);
    if (!hit) {
      if (!event.shiftKey && !event.altKey) props.controller.setSelection([]);
      gesture = {
        kind: 'select',
        start: point,
        previous: event.shiftKey || event.altKey ? selected : [],
        subtract: event.altKey,
      };
      canvas?.setPointerCapture(event.pointerId);
      return;
    }
    const ids = event.altKey
      ? selected.filter((id) => id !== hit.id)
      : event.shiftKey
        ? [...new Set([...selected, hit.id])]
        : membership.has(hit.id)
          ? selected
          : [hit.id];
    props.controller.setSelection(ids);
    if (event.shiftKey || event.altKey) return;
    gesture = {
      kind: 'move',
      start: point,
      ids,
      expected: props.controller.observe(),
    };
    canvas?.setPointerCapture(event.pointerId);
  }
  function pointerMove(event: PointerEvent) {
    if (props.reviewing) {
      reviewMove(event);
      return;
    }
    const finish = props.controller.performanceSpan('canvas.pointer', {
      purpose: gesture?.kind ?? props.tool,
    });
    try {
      movePointer(event);
    } finally {
      finish();
    }
  }
  function movePointer(event: PointerEvent) {
    if (savingNow) return;
    const local = localPoint(event);
    const currentSheet = sheet();
    setCursor(
      currentSheet &&
        local.x >= 0 &&
        local.y >= 0 &&
        local.x <= viewport().width &&
        local.y <= viewport().height
        ? { point: local, sheetId: currentSheet.id }
        : null,
    );
    const point = pagePoint(event);
    if (gesture?.kind === 'pan') {
      const local = localPoint(event);
      setCamera({
        ...gesture.camera,
        x: gesture.camera.x + local.x - gesture.start.x,
        y: gesture.camera.y + local.y - gesture.start.y,
      });
      return;
    }
    if (props.tool === 'annotations' && !props.onPickPoint) {
      annotationEditor.move(point);
      return;
    }
    if (brushSelection && !gesture) {
      if (spaceDown) brushPrevious = null;
      else paintSelection(point, event.altKey);
      return;
    }
    if (gesture?.kind === 'point') {
      if (distance(point, gesture.start) * camera().zoom < 2 && !edit()) return;
      const next = snap(point, event.shiftKey, gesture.geometry.id);
      setEdit({
        kind: 'point',
        geometry: {
          ...gesture.geometry,
          points: gesture.geometry.points.map((old, index) =>
            index === (gesture?.kind === 'point' ? gesture.index : -1)
              ? next
              : old,
          ),
        },
        expected: gesture.expected,
      });
      return;
    }
    if (gesture?.kind === 'select') {
      if (distance(point, gesture.start) * camera().zoom >= 3)
        setSelectionBox({ start: gesture.start, end: point });
      return;
    }
    if (gesture?.kind === 'move') {
      const dx = point.x - gesture.start.x;
      const dy = point.y - gesture.start.y;
      if (Math.hypot(dx, dy) * camera().zoom < 2 && !edit()) return;
      setEdit({
        kind: 'move',
        ids: gesture.ids,
        dx,
        dy,
        expected: gesture.expected,
      });
      return;
    }
    if (props.tool !== 'select' || props.onPickPoint)
      setHover(snap(point, event.shiftKey));
    else if (
      !hoverSuppressed &&
      event.pointerType === 'mouse' &&
      event.buttons === 0
    )
      schedulePopover(local, point);
    else hidePopover();
  }
  function pointerUp(event: PointerEvent) {
    if (props.reviewing) {
      if (
        tap &&
        contacts.has(event.pointerId) &&
        distance(localPoint(event), tap) < 5
      ) {
        const hit = hitAt(pagePoint(event));
        props.controller.setActiveGroupId(null);
        props.controller.setSelection(hit ? [hit.id] : []);
      }
      releaseContact(event);
      return;
    }
    if (annotationEditor.dragging()) annotationEditor.up(pagePoint(event));
    const completed = gesture;
    gesture = null;
    setPanCursor(spaceDown ? 'grab' : null);
    if (canvas?.hasPointerCapture(event.pointerId))
      canvas.releasePointerCapture(event.pointerId);
    if (completed?.kind === 'select') {
      const end = pagePoint(event);
      if (distance(end, completed.start) * camera().zoom >= 3) {
        const hits = geometries()
          .filter((item) => intersectsSelection(item, completed.start, end))
          .map((item) => item.id);
        if (completed.subtract) {
          const removed = new Set(hits);
          props.controller.setSelection(
            completed.previous.filter((id) => !removed.has(id)),
          );
        } else {
          props.controller.setSelection([
            ...new Set([...completed.previous, ...hits]),
          ]);
        }
      }
      setSelectionBox(null);
    } else if (completed && completed.kind !== 'pan' && edit()) void commit();
  }
  function cancelGesture() {
    tap = null;
    contacts.clear();
    if (annotationEditor.dragging()) annotationEditor.cancel();
    if (gesture && gesture.kind !== 'pan') setEdit(null);
    gesture = null;
    setSelectionBox(null);
    setHover(null);
    setSnapped(false);
    setPanCursor(spaceDown ? 'grab' : null);
  }
  function zoomAt(factor: number, center: Point, anchor: Point = center) {
    setCamera((old) => {
      const zoom = Math.min(20, Math.max(0.02, old.zoom * factor));
      return {
        zoom,
        x: center.x - ((anchor.x - old.x) * zoom) / old.zoom,
        y: center.y - ((anchor.y - old.y) * zoom) / old.zoom,
      };
    });
  }
  onSettled(() => {
    props.onViewport?.({
      read() {
        const current = sheet();
        if (!current) return null;
        const view = camera(),
          size = viewport();
        return {
          ...activePresentation(),
          kind: 'plan',
          sheetId: current.id,
          bounds: {
            x: -view.x / view.zoom,
            y: -view.y / view.zoom,
            width: size.width / view.zoom,
            height: size.height / view.zoom,
          },
          // A hidden plan's memo is empty; a captured view still needs its objects.
          visibleGeometryIds: (props.active === false
            ? sheetGeometries()
            : geometries()
          ).map((item) => item.id),
          categories: props.controller.categoryFilter(),
        };
      },
      apply(view) {
        if (view.sheetId !== sheet()?.id) return;
        setPresentation(view);
        const size = viewport();
        const zoom = Math.min(
          size.width / view.bounds.width,
          size.height / view.bounds.height,
        );
        setCamera({
          zoom,
          x: (size.width - view.bounds.width * zoom) / 2 - view.bounds.x * zoom,
          y:
            (size.height - view.bounds.height * zoom) / 2 -
            view.bounds.y * zoom,
        });
      },
    });
  });
  onSettled(() => {
    const element = container;
    if (!element) return;
    const resize = () => {
      const bounds = element.getBoundingClientRect();
      if (bounds.width <= 1 || bounds.height <= 1) {
        spaceDown = false;
        stopBrush();
        cancelGesture();
        return;
      }
      untrack(() => {
        // Remember the old center before committing both resize inputs together.
        const previous = viewport();
        if (previous.width > 1 && previous.height > 1) setCamera(camera());
        setViewport({
          width: bounds.width,
          height: bounds.height,
          dpr: window.devicePixelRatio || 1,
        });
      });
    };
    resize();
    const observer = new ResizeObserver(() => {
      hidePopover();
      resize();
    });
    observer.observe(element);
    const checkDpr = () => {
      if (viewport().dpr !== window.devicePixelRatio) resize();
    };
    window.addEventListener('resize', checkDpr);
    const keydown = (event: KeyboardEvent) => {
      if (
        props.reviewing ||
        event.defaultPrevented ||
        !canvas?.getClientRects().length
      )
        return;
      if (
        document.querySelector(
          '[role="dialog"],dialog[open],.action-trigger[aria-expanded="true"]',
        ) ||
        (event.target instanceof Element &&
          (event.target.closest(
            'input,textarea,select,[contenteditable="true"]',
          ) ||
            ((event.key === 'Enter' || event.code === 'Space') &&
              event.target.closest('button,a,[role="button"]'))))
      )
        return;
      if (
        event.code === 'KeyB' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.repeat &&
        props.tool !== 'annotations' &&
        !dirty() &&
        !gesture &&
        !props.interactionDisabled &&
        !savingNow &&
        sheet()
      ) {
        event.preventDefault();
        brushSelection = new Set(props.controller.selection());
        brushPrevious = null;
        setBrushMode(event.altKey ? 'subtract' : 'add');
        setHover(null);
        setSnapped(false);
        paintAtCursor(event.altKey);
      }
      if (event.key === 'Alt' && brushSelection) {
        event.preventDefault();
        brushPrevious = null;
        setBrushMode('subtract');
        paintAtCursor(true);
      }
      if ((event.metaKey || event.ctrlKey) && event.key === '0') {
        event.preventDefault();
        fit();
      }
      if ((event.metaKey || event.ctrlKey) && event.key === '1') {
        event.preventDefault();
        zoomAt(1 / camera().zoom, {
          x: viewport().width / 2,
          y: viewport().height / 2,
        });
      }
      if (event.code === 'Space') {
        event.preventDefault();
        spaceDown = true;
        brushPrevious = null;
        if (gesture?.kind !== 'pan') setPanCursor('grab');
      }
      if (
        editingAnnotations() &&
        !props.interactionDisabled &&
        ['Escape', 'Enter', 'Delete', 'Backspace'].includes(event.key)
      ) {
        event.preventDefault();
        if (event.key === 'Escape') {
          annotationEditor.cancel();
          annotationEditor.select(null);
        } else if (props.annotationChoice === 'edit') {
          if (event.key === 'Enter') annotationEditor.editText();
          else void annotationEditor.remove();
        }
        return;
      }
      if (event.key === 'Escape') {
        if (props.interactionDisabled && !dirty()) return;
        event.preventDefault();
        stopBrush();
        if (dirty() || gesture) cancel();
        else props.controller.setSelection([]);
        setPanCursor(spaceDown ? 'grab' : null);
      }
      if (event.key === 'Enter' && dirty()) {
        event.preventDefault();
        void commit();
      }
    };
    const keyup = (event: KeyboardEvent) => {
      if (event.code === 'KeyB') stopBrush();
      if (event.key === 'Alt' && brushSelection) {
        brushPrevious = null;
        setBrushMode('add');
      }
      if (event.code === 'Space') {
        spaceDown = false;
        if (gesture?.kind !== 'pan') setPanCursor(null);
      }
    };
    const blur = () => {
      hidePopover();
      spaceDown = false;
      stopBrush();
      cancelGesture();
      setCursor(null);
    };
    const wheel = (event: WheelEvent) => {
      hidePopover();
      if (!sheet()) return;
      event.preventDefault();
      if (gesture || annotationEditor.dragging()) return;
      const pixels =
        event.deltaY *
        (event.deltaMode === 1
          ? 16
          : event.deltaMode === 2
            ? viewport().height
            : 1);
      zoomAt(
        Math.exp(-pixels * (event.ctrlKey || event.metaKey ? 0.008 : 0.002)),
        localPoint(event),
      );
      setHover(null);
      setSnapped(false);
      brushPrevious = null;
    };
    const surface = canvas;
    surface?.addEventListener('wheel', wheel, { passive: false });
    window.addEventListener('keydown', hidePopover, true);
    window.addEventListener('keydown', keydown);
    window.addEventListener('keyup', keyup);
    window.addEventListener('blur', blur);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', checkDpr);
      surface?.removeEventListener('wheel', wheel);
      window.removeEventListener('keydown', hidePopover, true);
      window.removeEventListener('keydown', keydown);
      window.removeEventListener('keyup', keyup);
      window.removeEventListener('blur', blur);
    };
  });
  return (
    <div
      class="drawing-canvas"
      ref={(element) => {
        container = element;
      }}
      style={{
        position: 'relative',
        flex: '1',
        'min-height': '0',
        overflow: 'hidden',
      }}
    >
      <canvas
        ref={(element) => {
          canvas = element;
        }}
        aria-label="Drawing canvas"
        aria-description={
          props.reviewing
            ? 'Drag to pan, pinch to zoom and tap a takeoff item to inspect it.'
            : undefined
        }
        class={fadeImage() ? 'pdf-reveal' : undefined}
        aria-busy={loading() ? 'true' : 'false'}
        data-camera-x={camera().x}
        data-camera-y={camera().y}
        data-camera-zoom={camera().zoom}
        data-sheet-id={sheet()?.id}
        data-brush-mode={brushMode() ?? undefined}
        tabindex={0}
        style={{
          display: 'block',
          width: '100%',
          height: '100%',
          'touch-action': 'none',
          cursor: props.reviewing
            ? 'grab'
            : (panCursor() ?? (crosshair() ? 'none' : 'crosshair')),
        }}
        onPointerDown={pointerDown}
        onPointerMove={pointerMove}
        onPointerUp={pointerUp}
        onPointerCancel={() => {
          hidePopover();
          cancelGesture();
        }}
        onLostPointerCapture={(e) => {
          if (props.reviewing) releaseContact(e);
          else cancelGesture();
        }}
        onPointerLeave={() => {
          hidePopover();
          setCursor(null);
          brushPrevious = null;
          if (!gesture) {
            setHover(null);
            setSnapped(false);
          }
        }}
        onDblClick={() => {
          if (props.reviewing) return;
          if (
            editingAnnotations() &&
            props.annotationChoice === 'edit' &&
            !props.interactionDisabled
          )
            annotationEditor.editText();
          if (draft()?.kind === 'path' || draft()?.kind === 'area')
            void commit();
        }}
      >
        Draw and edit sheet measurements using the drawing tools.
      </canvas>
      <Show when={crosshair()}>
        {(point) => (
          <div
            class="canvas-crosshair"
            aria-hidden="true"
            style={{
              '--cursor-x': `${String(point().x)}px`,
              '--cursor-y': `${String(point().y)}px`,
            }}
          >
            <span class="crosshair-horizontal" />
            <span class="crosshair-vertical" />
            <svg class="canvas-reticle" viewBox="-13 -13 26 26">
              <path stroke="white" d="M-13 .5h26M.5-13v26" />
              <path
                class="reticle-shape"
                d="M-4-8H-8V-4 M4-8H8V-4 M8 4V8H4 M-4 8H-8V4"
              />
              <circle class="reticle-dot" r="2" />
              <Show when={brushMode()}>
                <circle class="brush-radius" r="10" />
                <path
                  class="reticle-shape"
                  d={brushMode() === 'subtract' ? 'M8 12h6' : 'M8 12h6m-3-3v6'}
                />
              </Show>
            </svg>
          </div>
        )}
      </Show>
      <Show when={hoverSummary()} keyed>
        {({ summary, anchor }) => (
          <HoverPopover
            summary={summary}
            anchor={anchor}
            onAvoid={(avoid) => {
              avoidPopover = avoid;
            }}
          />
        )}
      </Show>
      <Show when={!sheet()}>
        <div
          style={{
            position: 'absolute',
            inset: '0',
            display: 'grid',
            'place-content': 'center',
            'text-align': 'center',
            'pointer-events': 'none',
          }}
        >
          <h2>No sheets yet</h2>
          <p>Import plan PDFs, or drop them anywhere in this window.</p>
          <button
            class="primary"
            type="button"
            style={{ 'pointer-events': 'auto', 'justify-self': 'center' }}
            disabled={props.controller.busy() || props.interactionDisabled}
            onClick={() => {
              const report = props.onError;
              void props.controller.importPdf().catch((error: unknown) => {
                report(error instanceof Error ? error.message : String(error));
              });
            }}
          >
            Import PDF plans
          </button>
        </div>
      </Show>
      <Show when={sheet()}>
        <div class="plan-zoom">
          <button
            type="button"
            aria-label="Zoom out"
            onClick={() => {
              zoomAt(0.8, {
                x: viewport().width / 2,
                y: viewport().height / 2,
              });
            }}
          >
            −
          </button>
          <span>{Math.round(camera().zoom * 100)}%</span>
          <button
            type="button"
            aria-label="Zoom in"
            onClick={() => {
              zoomAt(1.25, {
                x: viewport().width / 2,
                y: viewport().height / 2,
              });
            }}
          >
            +
          </button>
          <button
            type="button"
            title="Fit sheet"
            aria-label="Fit"
            onClick={fit}
          >
            <Icon name="fit" />
          </button>
          <Show when={geometries().some((item) => selectedIds().has(item.id))}>
            <button type="button" onClick={fitSelection}>
              Fit selection
            </button>
          </Show>
        </div>
        <Show when={reviewSummary()}>
          {(summary) => (
            <aside class="review-inspection" aria-label="Selected takeoff item">
              <button
                type="button"
                aria-label="Clear selection"
                onClick={() => {
                  props.controller.setSelection([]);
                }}
              >
                <Icon name="close" />
              </button>
              <ObjectOverview summary={summary()} expanded />
              <button
                type="button"
                class="ask-view"
                onClick={() => props.onAsk?.()}
              >
                <Icon name="wingman" />
                Ask Wingman
              </button>
            </aside>
          )}
        </Show>
        <Show when={props.tool === 'calibrate' && !draft()}>
          <p
            style={{
              position: 'absolute',
              top: '12px',
              left: '12px',
              padding: '5px 8px',
              background: '#161b24dd',
              'pointer-events': 'none',
              'font-size': '11px',
            }}
          >
            Click one end of a dimension you know.
          </p>
        </Show>
      </Show>
      <Show when={loading() || renderError()}>
        <p role="status" class="pdf-load-status">
          {loading() ? 'Loading PDF…' : renderError()}
        </p>
      </Show>
      <Show when={annotationEditor.textEdit()}>
        <form
          class="annotation-text-editor"
          aria-label="Edit annotation text"
          onSubmit={(event) => {
            event.preventDefault();
            annotationEditor.saveText();
          }}
        >
          <label class="field">
            Annotation text
            <textarea
              ref={(el) => {
                queueMicrotask(() => {
                  el.focus();
                });
              }}
              value={annotationEditor.textEdit()?.text ?? ''}
              onInput={(e) => {
                annotationEditor.changeText(e.currentTarget.value);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  annotationEditor.cancel();
                  canvas?.focus();
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  annotationEditor.saveText();
                }
              }}
            />
          </label>
          <button
            type="submit"
            disabled={!annotationEditor.textEdit()?.text.trim()}
          >
            Save
          </button>
          <button
            type="button"
            onClick={() => {
              annotationEditor.cancel();
            }}
          >
            Cancel
          </button>
        </form>
      </Show>
      <Show when={!!draft() || !!edit()}>
        <div
          class="stack"
          style={{
            position: 'absolute',
            left: '12px',
            top: '12px',
            padding: '12px',
            background: '#161b24',
            border: '1px solid #364256',
            'border-radius': '6px',
            'max-width': '340px',
          }}
        >
          <Show
            when={draft()?.kind === 'calibrate' && draft()?.points.length === 2}
          >
            <form
              class="button-row"
              onSubmit={(event) => {
                event.preventDefault();
                void commit();
              }}
            >
              <label class="field">
                Known length
                <input
                  aria-label="Known length"
                  type="text"
                  value={length()}
                  onInput={(event) => setLength(event.currentTarget.value)}
                />
              </label>
              <label class="field">
                Unit
                <select
                  aria-label="Calibration unit"
                  value={unit()}
                  onChange={(event) =>
                    setUnit(event.currentTarget.value as LengthUnit)
                  }
                >
                  <option value="ft">ft</option>
                  <option value="in">in</option>
                </select>
              </label>
              <button class="primary" type="submit" disabled={saving()}>
                Set scale
              </button>
              <small>{lengthHint}</small>
            </form>
          </Show>
          <Show when={draft()?.kind !== 'calibrate'}>
            <Show when={!edit()} fallback={<span>{editLabel()}</span>}>
              <div>
                <span>{draftPointLabel()}</span>
                <Show when={draftMeasurement() && sheet()?.calibration}>
                  <span> · {draftMeasurement()}</span>
                </Show>
                <span> · Enter to finish</span>
              </div>
              <Show when={!sheet()?.calibration && draftMeasurement()}>
                <span class="object-material-warning">
                  {draftMeasurement()}
                </span>
              </Show>
            </Show>
          </Show>
          <Show
            when={draft()?.kind === 'calibrate' && draft()?.points.length !== 2}
          >
            <span>Click the other end.</span>
          </Show>
          <Show when={failure()}>
            <p role="alert" style={{ color: '#fca5a5', margin: '0' }}>
              {failure()}
            </p>
          </Show>
          <Show when={saving()}>
            <span role="status">Saving…</span>
          </Show>
          <div class="button-row">
            <Show when={draft()?.kind !== 'calibrate' || edit()}>
              <button
                type="button"
                class="primary"
                disabled={saving()}
                onClick={() => {
                  void commit();
                }}
              >
                {failure() ? 'Retry save' : 'Finish'}
              </button>
            </Show>
            <button type="button" disabled={saving()} onClick={cancel}>
              Cancel
            </button>
          </div>
        </div>
      </Show>
    </div>
  );
}
