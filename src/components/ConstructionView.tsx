import ActionMenu from './ActionMenu';
import Icon from './WorkspaceIcon';
import { formatLength } from '../core/length';
import { starterMaterialName } from '../core/object-summary';
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from 'solid-js';
import ViewInk from './ViewInk';
import type {
  ModelView,
  ViewportPort,
  WingmanVisual,
} from '../app/wingman-types';
import type { WorkspaceController } from '../app/contracts';
import type { ConstructionSnapshot } from '../core/calculation-state';
import type { SheetPlacement } from '../core/construction-types';
import type { Sheet, Combined3dAlignment } from '../core/types';
import { resolveConstruction } from '../core/applied-assemblies';
import AlignmentEditor from './AlignmentEditor';
import type { RasterLease } from '../pdf/raster';
import {
  PAGE_PREVIEW_DIMENSION,
  displayDimension,
} from '../pdf/image-resolution';
import {
  buildConstructionScene,
  constructionSceneInput,
  constructionSceneContext,
  sameConstructionSceneContext,
  prepareConstructionScene,
  defaultCamera,
  fitCamera,
  resolveCamera,
  orbitCamera,
  sheetPlanCorners,
  viewPresets,
  zoomCamera,
} from '../three/scene';
import type { DisplayMode, ViewPreset } from '../three/scene';
import type { createConstructionRenderer } from '../three/renderer';
import './construction-view.css';
import CategoryFilter from './CategoryFilter';

type ConstructionRenderer = ReturnType<typeof createConstructionRenderer>;
const viewOptions: readonly { value: ViewPreset; label: string }[] = [
  { value: 'isometric', label: 'Isometric' },
  { value: 'top', label: 'Top' },
  { value: 'front', label: 'Front' },
  { value: 'back', label: 'Back' },
  { value: 'left', label: 'Left' },
  { value: 'right', label: 'Right' },
];

export interface ConstructionViewProps {
  reviewing?: boolean;
  onAsk?(): void;
  result: ConstructionSnapshot;
  controller: WorkspaceController;
  alignmentController?: WorkspaceController | undefined;
  alignmentDisabled?: boolean;
  onDraftChange?: (dirty: boolean) => void;
  sheet: Sheet | undefined;
  placement: SheetPlacement | undefined;
  showPlan: boolean;
  onShowPlanChange: (show: boolean) => void;
  estimateOutputs?: number;
  onViewport?: (port: ViewportPort<ModelView> | undefined) => void;
  interactionDisabled?: boolean;
  presentationActive?: boolean;
  messageView?: WingmanVisual | null;
  selectedGeometryIds: string[];
  onSelect: (geometryId: string, pieceId?: string) => void;
  onShowOnPlan: (ids: string[], groupId?: string) => void;
  levels?: readonly {
    id: string;
    name: string;
    elevation: number;
    sheetIds: readonly string[];
    geometryIds: readonly string[];
  }[];
  /** Optional host isolation; intersects with level, selection and material filters. */
  isolatedGeometryIds?: readonly string[];
  class?: string;
}

export default function ConstructionView(props: ConstructionViewProps) {
  let canvas: HTMLCanvasElement | undefined;
  const [renderer, setRenderer] = createSignal<ConstructionRenderer | null>(
    null,
  );
  const [rendererStatus, setRendererStatus] =
    createSignal('Loading 3D viewer…');
  const [displayMode, setDisplayMode] = createSignal<DisplayMode>('solid');
  const [cameraState, setCameraState] = createSignal<{
    value: ModelView['camera'];
    scope?: string;
  }>({ value: defaultCamera });
  const camera = () =>
    cameraState().scope === scopeKey() ? cameraState().value : defaultCamera;
  function setCamera(
    value:
      | ModelView['camera']
      | ((previous: ModelView['camera']) => ModelView['camera']),
  ) {
    setCameraState({
      value: typeof value === 'function' ? value(camera()) : value,
      scope: scopeKey(),
    });
  }
  const [viewport, setViewport] = createSignal({
    width: 0,
    height: 0,
    pixelRatio: 1,
  });
  const framed = () =>
    props.presentationActive && props.messageView?.view.kind === '3d'
      ? props.messageView
      : null;
  const frameStyle = () => {
    const size = framed()?.frame;
    return size
      ? { '--frame-ratio': String(size.width / size.height) }
      : undefined;
  };
  const [presentation, setPresentation] = createSignal<ModelView | null>(null);
  const [pageMode, setPageMode] = createSignal<
    'current' | 'combined' | 'explicit'
  >('current');
  const [combinedIds, setCombinedIds] = createSignal<string[] | undefined>(
    undefined,
  );
  const [alignment, setAlignment] = createSignal<'saved' | 'none'>('saved');
  const [aligning, setAligning] = createSignal(false);
  let alignmentBeforeEdit: 'saved' | 'none' = 'saved';
  onCleanup(() => {
    props.onDraftChange?.(false);
  });
  const [alignmentDraft, setAlignmentDraft] = createSignal<{
    sheetId: string;
    alignment: Combined3dAlignment;
  } | null>(null);
  const project = createMemo(() => props.controller.project() ?? null);
  const sceneContext = createMemo(
    () => {
      const current = project();
      return current ? constructionSceneContext(current) : null;
    },
    { equals: sameConstructionSceneContext },
  );
  const sheets = createMemo(() =>
    Object.values(
      project()?.sheets ??
        (props.sheet ? { [props.sheet.id]: props.sheet } : {}),
    ),
  );
  const scopedIds = createMemo(
    () =>
      pageMode() === 'current'
        ? props.sheet
          ? [props.sheet.id]
          : []
        : (combinedIds() ?? sheets().map((sheet) => sheet.id)).filter((id) =>
            sheets().some((sheet) => sheet.id === id),
          ),
    {
      equals: (a, b) =>
        a.length === b.length && a.every((id, index) => id === b[index]),
    },
  );
  const scopedSheet = createMemo(() =>
    scopedIds().length === 1
      ? sheets().find((sheet) => sheet.id === scopedIds()[0])
      : undefined,
  );
  const scopeKey = () => JSON.stringify([pageMode(), scopedIds()]);
  const planVisible = () =>
    props.showPlan &&
    !(props.presentationActive && presentation()?.showPlan === false);
  const scopedPlacement = createMemo(() => {
    const current = project();
    return current
      ? Object.values(resolveConstruction(current).placements).find(
          (item) => item.sheetId === scopedSheet()?.id,
        )
      : props.placement;
  });
  const displayIds = () => props.selectedGeometryIds;
  const [material, setMaterial] = createSignal('');
  const [role, setRole] = createSignal('');
  const [levelId, setLevelId] = createSignal('');
  const [planImage, setPlanImage] = createSignal<{
    image: ImageBitmap;
    request: { sheet: Sheet };
  } | null>(null);
  const imageRequest = createMemo(
    () => {
      const sheet = scopedSheet();
      return planVisible() && sheet?.calibration
        ? { sheet, reviewing: props.reviewing }
        : undefined;
    },
    {
      equals: (a, b) =>
        a === b ||
        (!!a &&
          !!b &&
          a.reviewing === b.reviewing &&
          a.sheet.id === b.sheet.id &&
          a.sheet.assetId === b.sheet.assetId &&
          a.sheet.pageIndex === b.sheet.pageIndex &&
          a.sheet.width === b.sheet.width &&
          a.sheet.height === b.sheet.height &&
          a.sheet.rotation === b.sheet.rotation),
    },
  );
  const planCorners = createMemo(() => {
    const sheet = planVisible() ? scopedSheet() : undefined;
    if (!sheet) return undefined;
    const matching =
      props.levels?.filter((level) => level.sheetIds.includes(sheet.id)) ?? [];
    const level =
      props.levels?.find((item) => item.id === levelId()) ??
      (matching.length === 1 ? matching[0] : undefined);
    return sheetPlanCorners(sheet, scopedPlacement(), level?.elevation);
  });
  const plan = createMemo(() => {
    const loaded = planImage(),
      corners = planCorners();
    return loaded && loaded.request === imageRequest() && corners
      ? { image: loaded.image, corners }
      : undefined;
  });
  const [selectedOnly, setSelectedOnly] = createSignal(false);
  const [selectedId, setSelectedId] = createSignal<string | null>(null);
  const input = createMemo(() =>
    constructionSceneInput(props.result, sceneContext()?.categories),
  );
  const materials = createMemo(
    () =>
      [
        ...new Set([
          ...input().members.map((piece) => piece.materialId),
          ...input().surfaces.map((surface) => surface.materialId),
        ]),
      ].sort(),
    {
      name: 'construction.materials',
      equals: (a, b) =>
        a.length === b.length && a.every((value, index) => value === b[index]),
    },
  );
  const roles = createMemo(
    () =>
      [
        ...new Set([
          ...input().members.map((piece) => piece.role),
          ...input().surfaces.map((surface) => surface.role),
        ]),
      ].sort(),
    {
      name: 'construction.roles',
      equals: (a, b) =>
        a.length === b.length && a.every((value, index) => value === b[index]),
    },
  );
  const isolatedIds = createMemo(() => {
    const isolated = props.presentationActive
      ? presentation()?.geometryIds
      : props.isolatedGeometryIds;
    if (!selectedOnly()) return isolated;
    if (!isolated) return displayIds();
    const ids = new Set(isolated);
    return displayIds().filter((id) => ids.has(id));
  });
  const levelGeometryIds = createMemo(
    () =>
      levelId()
        ? (props.levels?.find((level) => level.id === levelId())?.geometryIds ??
          [])
        : undefined,
    {
      equals: (a, b) =>
        a === b ||
        (!!a &&
          !!b &&
          a.length === b.length &&
          a.every((id, index) => id === b[index])),
    },
  );
  const scene = createMemo(
    () => {
      const geometryIds = isolatedIds();
      const levelIds = levelGeometryIds();
      const filters = {
        categories: props.controller.categoryFilter(),
        materialId: material(),
        role: role(),
        ...(geometryIds ? { geometryIds } : {}),
        ...(levelIds ? { levelGeometryIds: levelIds } : {}),
      };
      const current = sceneContext();
      if (!current) return buildConstructionScene(input(), filters);
      const draft = alignmentDraft();
      const source = draft ? current.sheets[draft.sheetId] : undefined;
      const preview =
        draft && source
          ? {
              ...current,
              sheets: {
                ...current.sheets,
                [draft.sheetId]: {
                  ...source,
                  combined3dAlignment: draft.alignment,
                },
              },
            }
          : current;
      return prepareConstructionScene(preview, props.result, {
        ...filters,
        sheetIds: scopedIds(),
        alignment: alignment(),
      }).scene;
    },
    { name: 'construction.scene' },
  );
  const selected = createMemo(() => {
    if (
      !scene().members.some((member) => member.id === selectedId()) &&
      (displayMode() === 'framing' ||
        !scene().surfaces.some((surface) => surface.id === selectedId()))
    )
      return undefined;
    return (
      props.result.pieces.find((piece) => piece.id === selectedId()) ??
      props.result.surfaces.find((surface) => surface.id === selectedId())
    );
  });
  const selectedSource = createMemo(
    () => {
      const item = selected();
      const current = project();
      if (!item || !current) return undefined;
      const assignment = item.assignmentId
        ? current.assignments[item.assignmentId]
        : undefined;
      const geometry = item.geometryId
        ? current.geometries[item.geometryId]
        : undefined;
      const sheet = geometry ? current.sheets[geometry.sheetId] : undefined;
      const groupId = item.groupId ?? assignment?.groupId;
      const groups = geometry
        ? Object.values(current.groups).filter((group) =>
            group.geometryIds.includes(geometry.id),
          )
        : [];
      const recipeId = item.recipeId ?? assignment?.recipeId;
      const groupIds = new Set(
        groupId ? [groupId] : groups.map((group) => group.id),
      );
      const recipeIds = recipeId
        ? [recipeId]
        : Object.values(current.assignments)
            .filter((entry) => groupIds.has(entry.groupId))
            .map((entry) => entry.recipeId);
      const assemblies = [...new Set(recipeIds)]
        .map((id) => current.recipes[id]?.name)
        .filter(Boolean);
      return {
        geometry,
        sheet,
        groupId: groupId || groups[0]?.id,
        groups: groups.map((group) => group.name).join(', '),
        assemblies: assemblies.join(', '),
      };
    },
    { name: 'construction.selectedSource' },
  );

  // Fit only visible materials, while the renderer retains shared buffers when
  // toggling finishes on and off.
  const fittingScene = createMemo(() =>
    displayMode() === 'framing'
      ? buildConstructionScene({ members: scene().members, surfaces: [] })
      : scene(),
  );
  const visibleCount = createMemo(
    () =>
      scene().members.length +
      (displayMode() === 'framing' ? 0 : scene().surfaces.length),
  );
  const preset = createMemo(() => {
    const current = camera();
    return (
      viewOptions.find(({ value }) => {
        const view = viewPresets[value];
        return (
          Math.abs(Math.sin((current.yaw - view.yaw) / 2)) < 1e-6 &&
          Math.abs(current.pitch - view.pitch) < 1e-6
        );
      })?.value ?? ''
    );
  });

  onSettled(() => {
    const element = canvas;
    if (!element) return;
    let cancelled = false;
    let active: ConstructionRenderer | undefined;
    void import('../three/renderer')
      .then(({ createConstructionRenderer }) => {
        if (cancelled) return;
        active = createConstructionRenderer(element, {
          onCameraChange: (value) => {
            untrack(() => {
              setCamera(value);
            });
          },
          onSelect: (source) => {
            setSelectedId(source?.id ?? null);
            if (source?.geometryId)
              props.onSelect(source.geometryId, source.id);
          },
        });
        setRenderer(active);
      })
      .catch((error: unknown) => {
        if (!cancelled)
          setRendererStatus(
            error instanceof Error ? error.message : '3D viewer unavailable.',
          );
      });
    return () => {
      cancelled = true;
      active?.dispose();
    };
  });

  createEffect(
    () => ({ renderer: renderer(), disabled: props.interactionDisabled }),
    ({ renderer, disabled }) => renderer?.setInteractionEnabled(!disabled),
    { name: 'construction.interaction' },
  );
  createEffect(
    () => ({ renderer: renderer(), request: imageRequest() }),
    ({ renderer, request }) => {
      if (!renderer || !request) return;
      const sheet = request.sheet;
      const abort = new AbortController();
      let cancelled = false;
      let fullReady = false;
      let current: ImageBitmap | null = null;
      const publish = async (lease: RasterLease, full: boolean) => {
        try {
          const scale = Math.min(1, 2048 / Math.max(lease.width, lease.height));
          const bitmap = await createImageBitmap(lease.source, {
            resizeWidth: Math.max(1, Math.ceil(lease.width * scale)),
            resizeHeight: Math.max(1, Math.ceil(lease.height * scale)),
            resizeQuality: 'high',
            imageOrientation: 'flipY',
          });
          if (cancelled || (!full && fullReady)) {
            bitmap.close();
            return;
          }
          if (full) fullReady = true;
          renderer.clearPlan();
          current?.close();
          current = bitmap;
          setPlanImage({ image: bitmap, request });
        } finally {
          lease.release();
        }
      };
      const preview = props.controller.cachedSheetPreview(sheet);
      if (preview) void publish(preview, false).catch(() => undefined);
      else if (!request.reviewing)
        void props.controller
          .acquireSheet(sheet, PAGE_PREVIEW_DIMENSION, abort.signal)
          .then((lease) => publish(lease, false))
          .catch(() => undefined);
      void props.controller
        .acquireSheet(
          sheet,
          displayDimension(sheet, request.reviewing),
          abort.signal,
        )
        .then((lease) => publish(lease, true))
        .catch(() => undefined);
      return () => {
        cancelled = true;
        abort.abort();
        renderer.clearPlan();
        current?.close();
      };
    },
    { name: 'construction.planImage' },
  );
  createEffect(
    () => ({
      renderer: renderer(),
      scene: scene(),
      camera: camera(),
      viewport: viewport(),
      ids: displayIds(),
      selected: selectedId(),
      displayMode: displayMode(),
      plan: plan(),
    }),
    (state) => {
      if (!state.viewport.width) return;
      const frame = requestAnimationFrame(() => {
        if (!state.renderer) return;
        try {
          state.renderer.render(state.scene, {
            ...state.viewport,
            camera: state.camera,
            displayMode: state.displayMode,
            plan: state.plan,
            selectedGeometryIds: state.ids,
            selectedPieceId: state.selected,
          });
          setRendererStatus('');
        } catch (error: unknown) {
          setRendererStatus(
            error instanceof Error ? error.message : '3D viewer unavailable.',
          );
        }
      });
      return () => {
        cancelAnimationFrame(frame);
      };
    },
    { name: 'construction.render' },
  );
  const activeMarks = () => {
    const message = framed();
    return message?.view.kind === '3d' &&
      JSON.stringify(message.view.camera) === JSON.stringify(camera())
      ? message.annotations
      : undefined;
  };
  onSettled(() => {
    props.onViewport?.({
      read: () =>
        !viewport().width
          ? null
          : {
              kind: '3d',
              frame: { width: viewport().width, height: viewport().height },
              ...(props.sheet ? { activeSheetId: props.sheet.id } : {}),
              camera: resolveCamera(scene(), camera()),
              displayMode: displayMode(),
              showPlan: props.showPlan,
              planCorners: planCorners() ?? undefined,
              sheetIds: [...scopedIds()],
              alignment: alignment(),
              pageMode: pageMode(),
              ...((
                props.presentationActive
                  ? presentation()?.geometryIds
                  : props.isolatedGeometryIds
              )
                ? {
                    geometryIds: [
                      ...((props.presentationActive
                        ? presentation()?.geometryIds
                        : props.isolatedGeometryIds) ?? []),
                    ],
                  }
                : {}),
              levelId: levelId(),
              materialId: material(),
              role: role(),
              selectedOnly: selectedOnly(),
              selectedGeometryIds: [...displayIds()],
              selectedPieceId: selectedId(),
              categories: props.controller.categoryFilter(),
            },
      apply(view) {
        const mode = view.pageMode ?? (view.sheetIds ? 'explicit' : 'current');
        const ids =
          mode === 'current'
            ? props.sheet
              ? [props.sheet.id]
              : []
            : (view.sheetIds ?? sheets().map((sheet) => sheet.id)).filter(
                (id) => sheets().some((sheet) => sheet.id === id),
              );
        setCameraState({
          scope: JSON.stringify([mode, ids]),
          value: { ...view.camera },
        });
        setPresentation(view);
        setPageMode(mode);
        if (mode !== 'current')
          setCombinedIds(view.sheetIds ? [...view.sheetIds] : undefined);
        setAlignment(view.alignment ?? 'saved');
        setDisplayMode(view.displayMode ?? 'solid');
        if (view.showPlan !== undefined) props.onShowPlanChange(view.showPlan);
        setMaterial(view.materialId ?? '');
        setRole(view.role ?? '');
        setLevelId(view.levelId ?? '');
        setSelectedOnly(view.selectedOnly ?? false);
        setSelectedId(view.selectedPieceId ?? null);
      },
    });
    return () => props.onViewport?.(undefined);
  });
  onSettled(() => {
    const element = canvas;
    if (!element) return;
    // Let layout finish before the first draw. Measuring the whole workspace
    // synchronously when the model mounts stalls switching into 3D.
    const observer = new ResizeObserver(([entry]) => {
      const bounds = entry?.contentRect;
      if (bounds && bounds.width > 0 && bounds.height > 0)
        setViewport({
          width: bounds.width,
          height: bounds.height,
          pixelRatio: window.devicePixelRatio || 1,
        });
    });
    observer.observe(element);
    const updateDensity = () => {
      const pixelRatio = window.devicePixelRatio || 1;
      setViewport((size) =>
        size.pixelRatio === pixelRatio ? size : { ...size, pixelRatio },
      );
    };
    window.addEventListener('resize', updateDensity);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', updateDensity);
    };
  });
  function reset() {
    untrack(() => {
      setCamera(fitCamera(fittingScene(), defaultCamera));
    });
  }
  function focusSelection() {
    setCamera(
      fitCamera(fittingScene(), camera(), displayIds(), selected()?.id),
    );
  }
  function applyPreset(value: ViewPreset) {
    const view = viewPresets[value];
    setCamera((current) => ({ ...current, yaw: view.yaw, pitch: view.pitch }));
  }
  function keydown(event: KeyboardEvent) {
    if (props.interactionDisabled) return;
    const steps: Record<string, [number, number]> = {
      ArrowLeft: [-12, 0],
      ArrowRight: [12, 0],
      ArrowUp: [0, -12],
      ArrowDown: [0, 12],
    };
    const step = steps[event.key];
    if (step && (event.altKey || event.ctrlKey || event.metaKey)) return;
    if (step) {
      event.preventDefault();
      setCamera((old) => orbitCamera(old, ...step));
    } else if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      setCamera((old) => zoomCamera(old, 1.2));
    } else if (event.key === '-') {
      event.preventDefault();
      setCamera((old) => zoomCamera(old, 1 / 1.2));
    } else if (event.key === 'Home') {
      event.preventDefault();
      reset();
    }
  }
  return (
    <section
      class={['construction-view', props.class]}
      aria-label="3D construction viewer"
    >
      <div class="construction-toolbar">
        <select
          aria-label="View"
          title="Camera angle"
          value={preset()}
          onChange={(event) => {
            applyPreset(event.currentTarget.value as ViewPreset);
          }}
        >
          <option value="" disabled>
            Custom angle
          </option>
          <For each={viewOptions}>
            {(view) => <option value={view.value}>{view.label}</option>}
          </For>
        </select>
        <select
          aria-label="Display"
          title="Display style"
          value={displayMode()}
          onChange={(event) =>
            setDisplayMode(event.currentTarget.value as DisplayMode)
          }
        >
          <option value="solid">Solid</option>
          <option value="framing">Framing only</option>
          <option value="xray">X-ray</option>
        </select>
        <ActionMenu
          class="model-options"
          label="Model filters"
          title="Pages, categories and model filters"
          keepOpen
          icon={
            <>
              <Icon name="settings" />
              <Show
                when={
                  levelId() ||
                  material() ||
                  role() ||
                  selectedOnly() ||
                  pageMode() !== 'current' ||
                  props.controller.categoryFilter() !== undefined
                }
              >
                <span class="filter-dot" aria-label="Filters applied" />
              </Show>
            </>
          }
        >
          <CategoryFilter controller={props.controller} />
          <label>
            Pages{' '}
            <select
              aria-label="3D page scope"
              value={pageMode()}
              onChange={(event) => {
                setPageMode(
                  event.currentTarget.value as
                    'current' | 'combined' | 'explicit',
                );
              }}
            >
              <option value="current">Current page</option>
              <option value="combined">Combined pages</option>
              <Show when={pageMode() === 'explicit'}>
                <option value="explicit">Agent pages</option>
              </Show>
            </select>
          </label>
          <Show when={pageMode() !== 'current'}>
            <details class="construction-pages">
              <summary>Pages ({scopedIds().length})</summary>
              <div>
                <button
                  type="button"
                  onClick={() => {
                    setCombinedIds(undefined);
                  }}
                >
                  All
                </button>
                <button type="button" onClick={() => setCombinedIds([])}>
                  Clear
                </button>
                <For each={sheets()}>
                  {(sheet) => (
                    <label>
                      <input
                        type="checkbox"
                        checked={scopedIds().includes(sheet.id)}
                        onChange={(event) => {
                          const ids = scopedIds();
                          setCombinedIds(
                            event.currentTarget.checked
                              ? [...ids, sheet.id]
                              : ids.filter((id) => id !== sheet.id),
                          );
                        }}
                      />
                      {sheet.name}
                    </label>
                  )}
                </For>
              </div>
            </details>
            <label>
              Alignment{' '}
              <select
                value={alignment()}
                onChange={(event) =>
                  setAlignment(event.currentTarget.value as 'saved' | 'none')
                }
              >
                <option value="saved">Saved alignment</option>
                <option value="none">Construction placement</option>
              </select>
            </label>
            <Show when={!props.reviewing}>
              <button
                type="button"
                data-dismiss
                disabled={
                  !props.alignmentController ||
                  props.alignmentDisabled ||
                  sheets().length < 2 ||
                  aligning()
                }
                onClick={() => {
                  alignmentBeforeEdit = alignment();
                  setAligning(true);
                  props.onDraftChange?.(true);
                }}
              >
                Align pages
              </button>
            </Show>
          </Show>
          <Show when={props.levels?.length}>
            <label>
              Level{' '}
              <select
                value={levelId()}
                onChange={(event) => setLevelId(event.currentTarget.value)}
              >
                <option value="">All levels</option>
                <For each={props.levels}>
                  {(level) => <option value={level.id}>{level.name}</option>}
                </For>
              </select>
            </label>
          </Show>
          <label>
            Material{' '}
            <select
              value={material()}
              onChange={(event) => setMaterial(event.currentTarget.value)}
            >
              <option value="">All materials</option>
              <For each={materials()}>
                {(item) => <option value={item}>{item}</option>}
              </For>
            </select>
          </label>
          <label>
            Role{' '}
            <select
              value={role()}
              onChange={(event) => setRole(event.currentTarget.value)}
            >
              <option value="">All roles</option>
              <For each={roles()}>
                {(item) => <option value={item}>{item}</option>}
              </For>
            </select>
          </label>
          <label class="construction-check">
            <input
              type="checkbox"
              checked={props.showPlan}
              onChange={(event) => {
                props.onShowPlanChange(event.currentTarget.checked);
              }}
            />
            Show plan
          </label>
          <label class="construction-check">
            <input
              type="checkbox"
              checked={selectedOnly()}
              onChange={(event) => setSelectedOnly(event.currentTarget.checked)}
            />
            Only selected plan items
          </label>
          <button
            type="button"
            data-dismiss
            onClick={focusSelection}
            disabled={!selected() && !displayIds().length}
          >
            Fit selection
          </button>
          <button type="button" data-dismiss>
            Done
          </button>
        </ActionMenu>
        <button
          type="button"
          title="Reset / fit"
          aria-label="Reset / fit"
          onClick={reset}
        >
          <Icon name="fit" />
        </button>
      </div>
      <div
        class={['construction-viewport', framed() && 'construction-framed']}
        style={frameStyle()}
      >
        <Show when={aligning() ? props.alignmentController : undefined}>
          {(controller) => (
            <AlignmentEditor
              controller={controller()}
              sheetIds={scopedIds()}
              onPreview={(draft) => {
                setAlignment('saved');
                setAlignmentDraft(draft);
              }}
              onClose={(saved) => {
                if (!saved) setAlignment(alignmentBeforeEdit);
                setAligning(false);
                setAlignmentDraft(null);
                props.onDraftChange?.(false);
              }}
            />
          )}
        </Show>
        <canvas
          ref={(element) => {
            canvas = element;
          }}
          tabindex="0"
          role="img"
          aria-label={
            props.reviewing
              ? 'Construction model. Drag to orbit. Pinch to zoom or use two fingers to pan. Tap to inspect.'
              : 'Construction model. Left-drag to orbit; middle-drag or Shift-drag to pan; right-drag or scroll to zoom. Arrow keys orbit, plus and minus zoom, Home resets. Click a member to select its source.'
          }
          onKeyDown={keydown}
        />
        <Show when={activeMarks()}>
          {(shapes) => (
            <ViewInk shapes={shapes()} class="construction-view-ink" />
          )}
        </Show>
        <Show when={rendererStatus()}>
          <p class="construction-empty" role="status">
            {rendererStatus()}
          </p>
        </Show>
        <Show when={!rendererStatus() && !visibleCount()}>
          <p class="construction-empty">
            No construction matches this view. Set scale and add construction to
            drawn items, or clear the filters.
          </p>
        </Show>
      </div>
      <div class="construction-status" aria-live="polite">
        <span>{visibleCount().toLocaleString()} objects shown</span>
        <Show
          when={props.controller.quantities()?.context?.kind === 'change-order'}
        >
          <strong>Deductions hatched</strong>
        </Show>
        <Show when={props.showPlan && props.sheet && !props.sheet.calibration}>
          <span>
            Scale not set. Set scale on the current sheet to show its plan in
            3D.
          </span>
        </Show>
        <details>
          <summary>View notes</summary>
          <div>
            {displayMode() === 'xray'
              ? 'X-ray: finish outlines remain visible through framing.'
              : displayMode() === 'framing'
                ? 'Framing only; finishes hidden.'
                : 'Solid view; materials hide objects behind them.'}{' '}
            Members show calculated section envelopes.{' '}
            {props.reviewing
              ? 'Drag to orbit. Pinch to zoom or use two fingers to pan. Tap a member to inspect it.'
              : 'Left-drag to orbit · Middle-drag to pan · Right-drag or scroll to zoom'}
          </div>
        </details>
        <Show when={props.estimateOutputs}>
          <span>
            {props.estimateOutputs} estimated material outputs have no 3D
            placement.
          </span>
        </Show>
        <Show when={scene().omitted}>
          <strong>
            {scene().omitted.toLocaleString()} objects omitted by the rendering
            limit. Filter by level, material, role, or selected source.
          </strong>
        </Show>
        <Show when={!props.result.complete}>
          <strong>
            Construction is incomplete. Review construction diagnostics before
            using quantities.
          </strong>
        </Show>
      </div>
      <Show when={selected()}>
        {(item) => (
          <aside
            class="construction-detail"
            aria-label="Selected construction item"
          >
            <button
              type="button"
              class="dismiss-detail"
              aria-label="Close item details"
              onClick={() => setSelectedId(null)}
            >
              <Icon name="close" />
            </button>
            <strong title={item().materialId}>
              {starterMaterialName(item().materialId) ?? item().materialId}
              {(() => {
                const selectedItem = item();
                if ('cutLength' in selectedItem)
                  return selectedItem.specialOrder && selectedItem.stockLength
                    ? ', ' +
                        formatLength(selectedItem.stockLength) +
                        ' special order'
                    : '';
                const detail = props.result.surfacePurchases?.find((p) =>
                  p.surfaceIds.includes(selectedItem.id),
                )?.orderDetail;
                return detail ? ', ' + detail : '';
              })()}{' '}
              ·{' '}
              {'role' in item() ? (item() as { role: string }).role : 'Surface'}
            </strong>
            <span>
              From: {selectedSource()?.geometry?.name || 'Drawn item'}
              {selectedSource()?.sheet
                ? ` on ${selectedSource()?.sheet?.name ?? ''}`
                : ''}
              {' · Group: '}
              {selectedSource()?.groups || 'No group'}
              {' · Assembly: '}
              {selectedSource()?.assemblies || 'No assembly'}
            </span>
            <span>
              {(() => {
                const value = item();
                return 'cutLength' in value
                  ? `Cut length: ${formatLength(value.cutLength)} · Stock length: ${value.stockLength === undefined ? 'not set (orders by cut length)' : formatLength(value.stockLength)} · Section ${formatLength(value.width)} × ${formatLength(value.depth)}. Order quantities in Quantities add waste and rounding.`
                  : `${value.face === 'ceiling' ? 'Installed ceiling area' : 'Installed finish area'}: ${value.area.toFixed(1)} ft² · ${String(value.layers)} ${value.layers === 1 ? 'layer' : 'layers'}${value.thickness === undefined ? '' : ` · Total thickness ${formatLength(value.thickness)}`}`;
              })()}
            </span>
            <div class="member-actions">
              <Show when={props.reviewing}>
                <button
                  type="button"
                  class="ask-view"
                  onClick={() => props.onAsk?.()}
                >
                  <Icon name="wingman" />
                  Ask Wingman
                </button>
              </Show>
              <Show when={selectedSource()?.geometry}>
                {(geometry) => (
                  <button
                    type="button"
                    disabled={props.interactionDisabled}
                    onClick={() => {
                      props.onShowOnPlan(
                        [geometry().id],
                        selectedSource()?.groupId,
                      );
                    }}
                  >
                    Show on plan
                  </button>
                )}
              </Show>
            </div>
          </aside>
        )}
      </Show>
    </section>
  );
}
