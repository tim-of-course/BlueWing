import { takeoffProject } from '../core/takeoffs';
import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
} from 'solid-js';
import {
  pageImageKey,
  pageImageDimension,
  PAGE_PREVIEW_DIMENSION,
} from '../pdf/page-images';
import { isTauri } from '@tauri-apps/api/core';
import { exportQuantities, exportPieces } from '../core';
import type { AssemblyLibrary, CommandCall, Project } from '../core/types';
import { Application, type Observation } from './application';
import {
  choosePdf,
  chooseProject,
  writeOutput,
  type ImportedFileReader,
} from './files';
import { connectCli } from './cli';
import { exportConstruction } from '../core/detailed-commands';
import { renderImage } from './render';
import { encodeBase64 } from '../platform/base64';
import type { WorkspaceController } from './contracts';
import { geometryMatchesCategories } from '../core/categories';
import type { CategoryFilter } from '../core/categories';
import {
  readVisibility,
  sameVisibilityInputs,
  visibleCategoryTags,
  visibleDrawingIds,
  type DrawingVisibility,
} from './visibility';

function firstSheet(project: Project | null | undefined) {
  return (
    Object.values(project?.sheets ?? {}).sort(
      (a, b) => (a.order ?? a.pageIndex) - (b.order ?? b.pageIndex),
    )[0]?.id ?? null
  );
}

export function createWorkspace(
  app = new Application(isTauri()),
  reviewing: () => boolean = () => false,
): WorkspaceController {
  onCleanup(() => {
    app.performance.stop();
    app.performance.detachBrowser();
    app.disposeConstructionRenderer();
    app.pageImages.clear();
    void app.pdf.clear();
    void app.cloud?.close();
  });
  const [cliConnection, setCliConnection] = createSignal(app.cliConnection);
  const [lastCliContact, setLastCliContact] = createSignal(app.lastCliContact, {
    name: 'workspace.lastCliContact',
  });
  const [cliExecuting, setCliExecuting] = createSignal(app.cliExecuting, {
    name: 'workspace.cliExecuting',
  });
  const [performanceRecording, setPerformanceRecording] = createSignal(
    app.performance.status().active,
    { name: 'workspace.performanceRecording' },
  );
  onCleanup(
    app.performance.subscribe((status) =>
      setPerformanceRecording(status.active),
    ),
  );
  const [preparationStatus, setPreparationStatus] = createSignal(
    app.pageImages.status(),
    { name: 'workspace.pagePreparation' },
  );
  onCleanup(
    app.pageImages.subscribe(() =>
      setPreparationStatus(app.pageImages.status()),
    ),
  );
  const [library, setLibrary] = createSignal<AssemblyLibrary | null>(null);
  const [recentProjects, setRecentProjects] =
    createSignal<{ path: string; name: string }[]>(readRecentProjects());
  let openedPath: string | null = null;
  let openedSession: Application['session'] = null;
  function readRecentProjects(): { path: string; name: string }[] {
    if (app.cloud) return app.cloud.projects.slice(0, 10);
    try {
      const paths: unknown = JSON.parse(
        localStorage.getItem('bluewing.recentProjects') ?? '[]',
      );
      return Array.isArray(paths)
        ? paths.filter(
            (item: unknown): item is { path: string; name: string } =>
              typeof item === 'object' &&
              item !== null &&
              'path' in item &&
              'name' in item &&
              typeof item.path === 'string' &&
              typeof item.name === 'string',
          )
        : [];
    } catch {
      return [];
    }
  }
  function rememberProject(path: string) {
    const paths = [
      { path, name: app.workspaceView()?.name ?? path },
      ...recentProjects().filter((item) => item.path !== path),
    ].slice(0, 10);
    setRecentProjects(paths);
    if (app.cloud) return;
    try {
      localStorage.setItem('bluewing.recentProjects', JSON.stringify(paths));
    } catch {
      // Opening a project succeeds even if device preferences cannot be saved.
    }
  }
  const [project, setProject] = createSignal<Project | null>(null, {
    name: 'workspace.acceptedProject',
  });
  const [activeSheetId, setActiveSheetSignal] = createSignal<string | null>(
    null,
    {
      name: 'workspace.activeSheet',
    },
  );
  const [sheetHistory, setSheetHistory] = createSignal<string[]>([]);
  const [historyIndex, setHistoryIndex] = createSignal(-1);
  let history: string[] = [];
  let historyPosition = -1;
  let currentSheet: string | null = null;
  function setActiveSheetId(
    value: string | null | ((id: string | null) => string | null),
  ) {
    const id = typeof value === 'function' ? value(currentSheet) : value;
    if (id !== currentSheet) {
      currentSheet = id;
      if (id) {
        history = [...history.slice(0, historyPosition + 1), id];
        historyPosition = history.length - 1;
        setSheetHistory(history);
        setHistoryIndex(historyPosition);
      }
    }
    setActiveSheetSignal(id);
  }
  function resetHistory() {
    history = [];
    historyPosition = -1;
    currentSheet = null;
    setSheetHistory([]);
    setHistoryIndex(-1);
  }
  function historyTarget(direction: -1 | 1) {
    // The UI already holds the immutable view. Reading app.project here
    // would clone the entire job on every back/forward availability check.
    const sheets = project()?.sheets;
    let index = historyPosition + direction;
    while (index >= 0 && index < history.length) {
      const id = history[index];
      if (id && sheets?.[id]) return index;
      index += direction;
    }
    return -1;
  }
  const canNavigate = (direction: -1 | 1) =>
    createMemo(
      () => {
        sheetHistory();
        historyIndex();
        return historyTarget(direction) !== -1;
      },
      {
        name:
          direction === -1 ? 'workspace.canGoBack' : 'workspace.canGoForward',
      },
    );
  const canGoBack = canNavigate(-1);
  const canGoForward = canNavigate(1);
  function goSheetHistory(direction: -1 | 1) {
    const index = historyTarget(direction);
    if (index === -1) return;
    historyPosition = index;
    currentSheet = history[index] ?? null;
    setHistoryIndex(index);
    setActiveSheetSignal(currentSheet);
    setSelection([]);
    setActiveGroupId(null);
  }
  const [selectedIds, setSelection] = createSignal<string[]>([], {
    name: 'workspace.selection',
  });
  const [activeGroupId, setActiveGroupId] = createSignal<string | null>(null, {
    name: 'workspace.activeGroup',
  });
  const [drawingGroupId, setDrawingGroupId] = createSignal<string | null>(
    null,
    { name: 'workspace.drawingGroup' },
  );
  const [fitSelectionRequest, setFitSelectionRequest] = createSignal(0, {
    name: 'workspace.fitSelectionRequest',
  });
  const [annotationsVisible, setAnnotationsVisible] = createSignal(true);
  const [visibility, setVisibility] = createSignal<DrawingVisibility>(
    { hiddenSheets: [], hiddenGroups: {} },
    { name: 'workspace.drawingVisibility' },
  );
  const [categoryFilter, setCategoryFilterSignal] =
    createSignal<CategoryFilter>(undefined);
  function setCategoryFilter(filter: CategoryFilter) {
    setCategoryFilterSignal(filter);
    const current = app.workspaceView();
    const visible = visibleDrawingIds(current, visibility(), filter);
    setSelection((ids) => ids.filter((id) => visible.has(id)));
    if (current) {
      try {
        if (filter === undefined)
          localStorage.removeItem(`bluewing.categories.${current.id}`);
        else
          localStorage.setItem(
            `bluewing.categories.${current.id}`,
            JSON.stringify(filter),
          );
      } catch {
        /* Device preferences are optional. */
      }
    }
  }
  function revealCategory(id: string, view = visibility()) {
    const current = app.workspaceView();
    if (
      current &&
      !geometryMatchesCategories(
        visibleCategoryTags(current, view)[id] ?? [],
        categoryFilter(),
      )
    )
      setCategoryFilter(undefined);
  }
  const visibilityProject = createMemo(() => project(), {
    name: 'workspace.visibilityProject',
    equals: sameVisibilityInputs,
  });
  const visibleGeometryIds = createMemo(
    () =>
      visibleDrawingIds(visibilityProject(), visibility(), categoryFilter()),
    { name: 'workspace.visibleDrawing' },
  );
  const visibleTags = createMemo(
    () => {
      const current = visibilityProject();
      return current ? visibleCategoryTags(current, visibility()) : {};
    },
    {
      name: 'workspace.visibleCategoryTags',
      equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    },
  );
  const selection = createMemo(
    () => selectedIds().filter((id) => visibleGeometryIds().has(id)),
    {
      name: 'workspace.visibleSelection',
      equals: (previous, next) =>
        previous.length === next.length &&
        previous.every((id, index) => id === next[index]),
    },
  );
  function changeVisibility(next: DrawingVisibility) {
    setVisibility(next);
    // A hidden selection must not reappear selected when its group is shown.
    const current = app.workspaceView();
    const visible = visibleDrawingIds(current, next, categoryFilter());
    setSelection((ids) => ids.filter((id) => visible.has(id)));
    if (current) {
      try {
        localStorage.setItem(
          `bluewing.visibility.${current.id}`,
          JSON.stringify(next),
        );
      } catch {
        // Visibility still works when saving a device preference is unavailable.
      }
    }
  }
  function setSheetVisible(sheetId: string, visible: boolean) {
    const previous = visibility();
    if (previous.hiddenSheets.includes(sheetId) === !visible) return;
    changeVisibility({
      ...previous,
      hiddenSheets: visible
        ? previous.hiddenSheets.filter((id) => id !== sheetId)
        : [...previous.hiddenSheets, sheetId],
    });
  }
  function setGroupVisible(groupId: string, sheetId: string, visible: boolean) {
    const previous = visibility();
    const hidden = previous.hiddenGroups[sheetId] ?? [];
    if (hidden.includes(groupId) === !visible) return;
    changeVisibility({
      ...previous,
      hiddenGroups: {
        ...previous.hiddenGroups,
        [sheetId]: visible
          ? hidden.filter((id) => id !== groupId)
          : [...hidden, groupId],
      },
    });
  }
  const [busy, setBusy] = createSignal(false, { name: 'workspace.saving' });
  const [error, setError] = createSignal<string | null>(null, {
    name: 'workspace.error',
  });
  const [canUndo, setCanUndo] = createSignal(false, {
    name: 'workspace.canUndo',
  });
  const [canRedo, setCanRedo] = createSignal(false, {
    name: 'workspace.canRedo',
  });
  const quantities = createMemo(
    () => {
      const current = project();
      return current ? app.calculate() : null;
    },
    { lazy: true, name: 'workspace.quantities' },
  );
  const construction = createMemo(() => quantities()?.model ?? null, {
    lazy: true,
    name: 'workspace.construction',
  });
  const saved = createMemo(() => !busy() && !error(), {
    name: 'workspace.saved',
  });
  const cacheSheets = createMemo(
    () =>
      Object.values(project()?.sheets ?? {}).sort(
        (a, b) => (a.order ?? a.pageIndex) - (b.order ?? b.pageIndex),
      ),
    {
      name: 'workspace.cacheSheets',
      equals: (previous, next) =>
        previous.length === next.length &&
        previous.every(
          (sheet, index) =>
            sheet.id === next[index]?.id &&
            pageImageKey(sheet) === pageImageKey(next[index]),
        ),
    },
  );
  // Unattended sessions prepare only pages that are actually displayed.
  const [humanPresent, setHumanPresent] = createSignal(false, {
    name: 'workspace.humanPresent',
  });
  createEffect(
    () => ({
      sheets: cacheSheets(),
      activeId: activeSheetId(),
      suspended: busy(),
      held: !humanPresent() || reviewing(),
      review: reviewing(),
    }),
    ({ sheets, activeId, suspended, held, review }) => {
      // Review follows the visible sheet only. Do not fan out over a whole
      // plan set or retain the desktop working set on a phone.
      app.pageImages.setMemoryLimit(review ? 32 * 1024 * 1024 : Infinity);
      app.pageImages.prepare(sheets, activeId, suspended, held);
    },
    { name: 'workspace.preparePages' },
  );
  onSettled(() => {
    const defer = () => {
      setHumanPresent(true);
      app.pageImages.deferPreparation();
    };
    const events = ['pointerdown', 'keydown', 'wheel'] as const;
    for (const event of events)
      window.addEventListener(event, defer, { passive: true });
    return () => {
      for (const event of events) window.removeEventListener(event, defer);
    };
  });
  let pending = 0;
  let publishedId: string | null = null;
  let publishedTakeoffId: string | undefined;
  let publishedSession: Application['session'] = null;
  let publishedRevision: number | null = null;
  const takeoffViews = new Map<string, Project>();
  let publishedAt = 0;
  let importingMore = false;
  let delayed: { timer: ReturnType<typeof setTimeout>; show(): void } | null =
    null;
  onCleanup(() => {
    clearTimeout(delayed?.timer);
  });
  onCleanup(
    app.subscribe(function show() {
      setCliConnection(app.cliConnection);
      setLastCliContact(app.lastCliContact);
      setCliExecuting(app.cliExecuting);
      setLibrary(app.library);
      setCanUndo(app.session?.canUndo ?? false);
      setCanRedo(app.session?.canRedo ?? false);
      const session = app.session;
      const revision = session?.observation.expectedRevision ?? null;
      if (
        session === publishedSession &&
        revision === publishedRevision &&
        (session ? app.activeTakeoffId : undefined) === publishedTakeoffId
      )
        return;
      // Many small PDFs can import within a second. Redrawing the workspace
      // for each would take longer than the imports.
      const wait = publishedAt + 100 - performance.now();
      if (importingMore && session === publishedSession && wait > 0) {
        delayed ??= {
          show,
          timer: setTimeout(() => {
            delayed = null;
            show();
          }, wait),
        };
        return;
      }
      clearTimeout(delayed?.timer);
      delayed = null;
      publishedAt = performance.now();
      const current = app.workspaceView();
      publishedSession = session;
      publishedRevision = revision;
      const switchedTakeoff = publishedTakeoffId !== current?.takeoffId;
      publishedTakeoffId = current?.takeoffId;
      takeoffViews.clear();
      setProject(current);
      if (publishedId !== (current?.id ?? null) || switchedTakeoff) {
        resetHistory();
        setAnnotationsVisible(app.annotationsVisible);
        setVisibility(readVisibility(current?.id ?? null));
        let savedCategories: CategoryFilter;
        try {
          const value: unknown = JSON.parse(
            localStorage.getItem(`bluewing.categories.${current?.id ?? ''}`) ??
              'null',
          );
          if (
            Array.isArray(value) &&
            value.every(
              (item: unknown) => item === null || typeof item === 'string',
            )
          )
            savedCategories = value;
        } catch {
          /* Ignore invalid device preferences. */
        }
        setCategoryFilterSignal(savedCategories);
        setSelection([]);
        setActiveGroupId(null);
        setDrawingGroupId(null);
        setActiveSheetId(firstSheet(current));
        publishedId = current?.id ?? null;
      } else {
        setSelection((ids) => ids.filter((id) => current?.geometries[id]));
        setActiveSheetId((id) =>
          id && current?.sheets[id] ? id : firstSheet(current),
        );
        setActiveGroupId((id) => (id && current?.groups[id] ? id : null));
        setDrawingGroupId((id) => (id && current?.groups[id] ? id : null));
      }
    }),
  );
  onSettled(() => {
    if (!app.native) return;
    let disposed = false;
    let disconnect: (() => void) | undefined;
    void connectCli(app)
      .then((cleanup) => {
        if (disposed) cleanup();
        else disconnect = cleanup;
      })
      .catch((reason: unknown) => setError(String(reason)));
    return () => {
      disposed = true;
      disconnect?.();
    };
  });

  async function run<T>(operation: () => Promise<T>): Promise<T> {
    pending += 1;
    setBusy(true);
    setError(null);
    try {
      return await operation();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      throw reason;
    } finally {
      pending -= 1;
      setBusy(pending > 0);
    }
  }
  async function command(
    name: string,
    payload?: unknown,
    expected?: Observation,
  ): Promise<void> {
    const observation = expected ?? (app.session ? app.observe() : {});
    await run(() =>
      app.dispatch({
        name,
        payload: payload ?? {},
        ...observation,
        ...(app.activeTakeoffId ? { takeoffId: app.activeTakeoffId } : {}),
        origin: 'ui',
      }),
    );
  }
  async function openPath(path: string) {
    if (app.session && app.session === openedSession && path === openedPath)
      return;
    const previousPath =
      app.session && app.session === openedSession ? openedPath : null;
    if (app.session) await command('project.close');
    try {
      await command('project.open', { path });
    } catch (error) {
      if (previousPath) {
        try {
          await command('project.open', { path: previousPath });
          openedSession = app.session;
          openedPath = previousPath;
        } catch {
          openedSession = null;
          openedPath = null;
          throw new Error(
            `Could not open the selected project or reopen the previous project: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      throw error;
    }
    openedPath = path;
    openedSession = app.session;
    rememberProject(path);
  }
  async function importFiles(
    files: ImportedFileReader[],
    expected: Observation,
  ) {
    let observation = expected;
    for (const [index, file] of files.entries()) {
      try {
        const sheets = await app.importBytes(await file.read(), observation);
        if (observation === expected) setActiveSheetId(sheets[0]?.id ?? null);
        observation = app.observe();
        importingMore = index < files.length - 1;
        if (!importingMore) delayed?.show();
      } catch (error) {
        importingMore = false;
        delayed?.show();
        const previous = index
          ? `${String(index)} earlier ${index === 1 ? 'file was' : 'files were'} imported. `
          : '';
        const remaining = files.length - index - 1;
        const later = remaining
          ? ` ${String(remaining)} later ${remaining === 1 ? 'file was' : 'files were'} not imported.`
          : '';
        throw new Error(
          `${previous}Could not import ${file.name}: ${error instanceof Error ? error.message : String(error)}.${later}`,
        );
      }
    }
  }
  function requireProject(): Readonly<Project> {
    const current = app.workspaceView();
    if (!current) throw new Error('Open or create a project first');
    return current;
  }
  function batch(commands: CommandCall[], expected?: Observation) {
    return command('batch', { commands }, expected);
  }
  return {
    projectForTakeoff(id) {
      const current = project();
      if (current?.takeoffId === id) return current;
      const cached = takeoffViews.get(id);
      if (cached) return cached;
      const session = app.session;
      if (!session?.hasTakeoff(id)) return null;
      const view = session.workspaceView(id);
      takeoffViews.set(id, view);
      return view;
    },
    constructionForTakeoff(id) {
      const current = project();
      if (current?.takeoffId === id) return construction();
      return current?.takeoffs[id]
        ? (app.session?.calculationFor(id).model ?? null)
        : null;
    },
    takeoffSources: () => {
      project();
      const root = app.session?.project;
      return root
        ? Object.keys(root.takeoffs).map((id) => takeoffProject(root, id))
        : [];
    },
    selectTakeoff: (id) => {
      app.selectTakeoff(id);
    },
    preparationStatus,
    setPreparationPaused(paused) {
      app.pageImages.setPreparationPaused(paused);
    },
    recordSheetPaint(pageId) {
      app.performance.event('page.paint', { pageId });
    },
    performanceSpan: (name, data) => app.performance.span(name, data),
    performanceRecording,
    async startPerformanceRecording() {
      await app.dispatch({ name: 'performance.start', origin: 'ui' });
    },
    async savePerformanceRecording() {
      await app.dispatch({ name: 'performance.stop', origin: 'ui' });
      await app.dispatch({ name: 'performance.export', origin: 'ui' });
    },
    messaging: app.messaging,
    cliConnection,
    lastCliContact,
    cliExecuting,
    setPresentation(presentation) {
      app.presentation = presentation;
    },
    captureContext() {
      return structuredClone({
        sheetId: activeSheetId(),
        selection: selection(),
        activeGroupId: activeGroupId(),
        drawingGroupId: drawingGroupId(),
        visibility: visibility(),
        categories: categoryFilter(),
      });
    },
    restoreContext(context) {
      const current = app.workspaceView();
      changeVisibility(context.visibility);
      setCategoryFilter(context.categories);
      setActiveSheetId(
        context.sheetId && current?.sheets[context.sheetId]
          ? context.sheetId
          : firstSheet(current),
      );
      setSelection(context.selection.filter((id) => current?.geometries[id]));
      setActiveGroupId(
        context.activeGroupId && current?.groups[context.activeGroupId]
          ? context.activeGroupId
          : null,
      );
      setDrawingGroupId(
        context.drawingGroupId && current?.groups[context.drawingGroupId]
          ? context.drawingGroupId
          : null,
      );
    },
    construction,
    execute(call, expected) {
      return run(
        async () =>
          (
            await app.dispatch({
              ...call,
              ...(expected ?? (app.session ? app.observe() : {})),
              origin: 'ui',
            })
          ).data,
      );
    },
    async renderSnippet(id) {
      const current = requireProject();
      const snippet =
        typeof id === 'string' ? current.review?.snippets[id] : id;
      if (!snippet) throw new Error('Snippet not found');
      const image = await renderImage(current, app.pdf, {
        ...snippet,
        highlightIds: snippet.geometryIds,
        label: `${current.sheets[snippet.sheetId]?.name ?? ''} · ${snippet.name}`,
        maxDimension: 1400,
      });
      return `data:image/png;base64,${encodeBase64(image.bytes)}`;
    },
    async exportSnippet(id) {
      await run(async () => {
        const current = requireProject();
        const snippet = current.review?.snippets[id];
        if (!snippet) throw new Error('Snippet not found');
        const image = await renderImage(current, app.pdf, {
          ...snippet,
          highlightIds: snippet.geometryIds,
          label: `${current.sheets[snippet.sheetId]?.name ?? ''} · ${snippet.name}`,
        });
        await writeOutput(
          app.native,
          `${snippet.name}-${current.takeoffId ?? 'main'}.png`,
          image.bytes,
        );
      });
    },
    async exportConstruction(format, schedule) {
      await run(() => {
        const current = requireProject();
        return writeOutput(
          app.native,
          `${current.name}-${current.takeoffId ?? 'main'}-${schedule}.${format}`,
          new TextEncoder().encode(
            exportConstruction(
              current,
              format,
              schedule,
              app.calculate().model,
            ),
          ),
        );
      });
    },
    native: app.native,
    library,
    saveLibrarySizes: (sizes, expectedLibraryRevision) =>
      command('library.sizes.put', { sizes, expectedLibraryRevision }),
    refreshLibrary: () => command('library.inspect'),
    addLibraryStarters: (expectedLibraryRevision) =>
      command('library.addStarters', { expectedLibraryRevision }),
    saveLibraryAssembly: (assembly, expectedLibraryRevision) =>
      command('library.put', { assembly, expectedLibraryRevision }),
    deleteLibraryAssembly: (id, expectedLibraryRevision) =>
      command('library.delete', { id, expectedLibraryRevision }),
    async importAssembly(libraryId) {
      const id = crypto.randomUUID();
      await command('assembly.import', { libraryId, id });
      return id;
    },
    saveAssignment: (assignment, expected) =>
      command('assignment.put', assignment, expected),
    async exportPieces() {
      const project = requireProject();
      await run(() =>
        writeOutput(
          app.native,
          `${project.name}-${project.takeoffId ?? 'main'}-pieces.csv`,
          new TextEncoder().encode(
            exportPieces(project, 'csv', app.calculate()),
          ),
        ),
      );
    },
    project,
    quantities,
    activeSheetId,
    canGoBack,
    canGoForward,
    goSheetHistory,
    setActiveSheetId(id) {
      setActiveSheetId(id);
      setSelection([]);
    },
    selection,
    setSelection(ids) {
      setSelection(ids.filter((id) => visibleGeometryIds().has(id)));
    },
    visibleGeometryIds,
    visibleCategoryTags: visibleTags,
    categoryFilter,
    setCategoryFilter,
    annotationsVisible,
    setAnnotationsVisible(visible) {
      app.annotationsVisible = visible;
      setAnnotationsVisible(visible);
    },
    isSheetVisible: (sheetId) => !visibility().hiddenSheets.includes(sheetId),
    setSheetVisible,
    isGroupVisible: (groupId, sheetId) =>
      !visibility().hiddenGroups[sheetId]?.includes(groupId),
    setGroupVisible,
    showGeometry(id, groupId) {
      const geometry = app.workspaceView()?.geometries[id];
      if (!geometry) return;
      const view = visibility();
      const revealedVisibility = {
        hiddenSheets: view.hiddenSheets.filter(
          (sheetId) => sheetId !== geometry.sheetId,
        ),
        hiddenGroups: {
          ...view.hiddenGroups,
          [geometry.sheetId]: (
            view.hiddenGroups[geometry.sheetId] ?? []
          ).filter((hidden) => hidden !== groupId),
        },
      };
      revealCategory(id, revealedVisibility);
      changeVisibility(revealedVisibility);
      setActiveSheetId(geometry.sheetId);
      setActiveGroupId(groupId || null);
      setSelection([id]);
    },
    showGeometries(ids, groupId) {
      const current = app.workspaceView();
      if (!current) return null;
      const bySheet = new Map<string, string[]>();
      for (const id of new Set(ids)) {
        const geometry = current.geometries[id];
        if (!geometry) continue;
        const list = bySheet.get(geometry.sheetId) ?? [];
        list.push(id);
        bySheet.set(geometry.sheetId, list);
      }
      let sheetId: string | null = null;
      let shownIds: string[] = [];
      let total = 0;
      for (const [sheet, list] of bySheet) {
        total += list.length;
        if (
          list.length > shownIds.length ||
          (list.length === shownIds.length && sheet === currentSheet)
        ) {
          sheetId = sheet;
          shownIds = list;
        }
      }
      if (!sheetId) return null;
      const shown = new Set(shownIds);
      const revealGroups = Object.values(current.groups)
        .filter((group) => group.geometryIds.some((id) => shown.has(id)))
        .map((group) => group.id);
      const view = visibility();
      const revealedVisibility = {
        hiddenSheets: view.hiddenSheets.filter((id) => id !== sheetId),
        hiddenGroups: {
          ...view.hiddenGroups,
          [sheetId]: (view.hiddenGroups[sheetId] ?? []).filter(
            (hidden) => !revealGroups.includes(hidden),
          ),
        },
      };
      const tags = visibleCategoryTags(current, revealedVisibility);
      if (
        shownIds.some(
          (id) => !geometryMatchesCategories(tags[id] ?? [], categoryFilter()),
        )
      )
        setCategoryFilter(undefined);
      changeVisibility(revealedVisibility);
      setActiveSheetId(sheetId);
      setActiveGroupId(groupId || null);
      setSelection(shownIds);
      setFitSelectionRequest((count) => count + 1);
      return {
        sheetId,
        shown: shownIds.length,
        total,
        otherSheets: bySheet.size - 1,
      };
    },
    fitSelectionRequest,
    activeGroupId,
    setActiveGroupId,
    drawingGroupId,
    setDrawingGroupId,
    busy,
    error,
    dismissError: () => setError(null),
    saved,
    canUndo,
    canRedo,
    observe: () => app.observe(),
    setDraftPending(pending) {
      const finished = app.draftPending && !pending;
      app.draftPending = pending;
      if (finished) app.cloud?.catchUp();
    },
    async createProject(name) {
      const path = app.native
        ? await chooseProject(true, name)
        : app.cloud
          ? crypto.randomUUID()
          : `browser:${crypto.randomUUID()}`;
      if (path) {
        await command('project.create', { name, path });
        openedPath = path;
        openedSession = app.session;
        rememberProject(path);
      }
    },
    async openProject() {
      if (app.cloud) {
        app.cloud.show();
        return;
      }
      const path = app.native
        ? await chooseProject(false)
        : (app.recentBrowserProject ?? recentProjects()[0]?.path);
      if (!path && !app.native)
        throw new Error('No saved browser project. Create a project first.');
      if (path) await openPath(path);
    },
    recentProjects,
    async openRecentProject(path) {
      try {
        await openPath(path);
      } catch (error) {
        const name =
          recentProjects().find((item) => item.path === path)?.name ?? path;
        throw new Error(
          `Could not open recent project “${name}”: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
    forgetProject(path) {
      setRecentProjects((items) => items.filter((item) => item.path !== path));
    },
    closeProject: () => command('project.close'),
    async renameProject(name) {
      await command('project.rename', { name });
      if (openedPath && app.session === openedSession)
        rememberProject(openedPath);
    },
    async importPdf() {
      const expected = app.observe();
      await run(async () => {
        const files = await choosePdf(app.native);
        await importFiles(files, expected);
      });
    },
    async importPdfFiles(files) {
      const expected = app.observe();
      await run(() => importFiles(files, expected));
    },
    undo: () => command('history.undo'),
    renameSheet: (id, name, expected) =>
      command('sheet.put', { ...requireProject().sheets[id], name }, expected),
    pageNamingStatus: (sheets) => app.textPrefetch.status(sheets),
    async duplicateSheet(id) {
      const current = requireProject();
      const source = current.sheets[id];
      if (!source) throw new Error('Sheet no longer exists');
      await command('sheet.put', {
        ...source,
        id: crypto.randomUUID(),
        name: `${source.name} copy`,
        order:
          Math.max(
            -1,
            ...Object.values(current.sheets).map(
              (sheet) => sheet.order ?? sheet.pageIndex,
            ),
          ) + 1,
      });
    },
    deleteSheet: (id) => command('sheet.delete', { id }),
    reorderSheets(ids) {
      if (!ids.length) return batch([]);
      const { sheets } = requireProject();
      return batch(
        ids.map((id, order) => ({
          name: 'sheet.put',
          payload: { ...sheets[id], order },
        })),
      );
    },
    redo: () => command('history.redo'),
    async addGeometry(kind, points, name, expected) {
      const sheetId = activeSheetId();
      if (!sheetId) throw new Error('Choose a sheet first');
      const id = crypto.randomUUID();
      const commands: CommandCall[] = [
        {
          name: 'geometry.put',
          payload: {
            id,
            sheetId,
            kind,
            points,
            name:
              name ??
              `${kind === 'path' ? 'Path' : kind === 'area' ? 'Area' : 'Count'} ${String(Object.keys(requireProject().geometries).length + 1)}`,
          },
        },
      ];
      const groupId = drawingGroupId();
      const group = groupId ? requireProject().groups[groupId] : undefined;
      if (group)
        commands.push({
          name: 'group.members',
          payload: { id: group.id, geometryIds: [...group.geometryIds, id] },
        });
      await batch(commands, expected);
      revealCategory(id);
      const view = visibility();
      if (
        view.hiddenSheets.includes(sheetId) ||
        (groupId && view.hiddenGroups[sheetId]?.includes(groupId))
      )
        changeVisibility({
          hiddenSheets: view.hiddenSheets.filter(
            (hidden) => hidden !== sheetId,
          ),
          hiddenGroups: {
            ...view.hiddenGroups,
            [sheetId]: (view.hiddenGroups[sheetId] ?? []).filter(
              (hidden) => hidden !== groupId,
            ),
          },
        });
      setSelection([id]);
      return id;
    },
    async updateGeometry(id, patch, expected) {
      const geometry = requireProject().geometries[id];
      if (!geometry) throw new Error('Geometry no longer exists');
      await command('geometry.put', { ...geometry, ...patch }, expected);
    },
    async deleteSelection() {
      await batch(
        selection().map((id) => ({ name: 'geometry.delete', payload: { id } })),
      );
      setSelection([]);
    },
    async copySelection() {
      const ids: string[] = [];
      await batch(
        selection().map((id) => {
          const copyId = crypto.randomUUID();
          ids.push(copyId);
          return {
            name: 'geometry.copy',
            payload: { id, newId: copyId, dx: 12, dy: 12 },
          };
        }),
      );
      setSelection(ids);
    },
    moveSelection: (dx, dy, expected) =>
      command('geometry.move', { ids: selection(), dx, dy }, expected),
    setScale: (id, scale, expected) =>
      command(
        'sheet.scale',
        { id, paper: scale.paper, real: scale.real },
        expected,
      ),
    calibrate: (id, start, end, value, unit, expected) =>
      command(
        'sheet.calibrate',
        { id, start, end, distance: { value, unit } },
        expected,
      ),
    async createGroup(name, color) {
      const id = crypto.randomUUID();
      await command('group.put', { id, name, color, geometryIds: selection() });
      setActiveGroupId(id);
      setDrawingGroupId(id);
      return id;
    },
    async updateGroup(id, patch, expected) {
      const group = requireProject().groups[id];
      if (!group) throw new Error('Group no longer exists');
      await command('group.put', { ...group, ...patch }, expected);
    },
    deleteGroup: (id) => command('group.delete', { id }),
    async duplicateGroup(id) {
      const copyId = crypto.randomUUID();
      await command('group.copy', { id, newId: copyId });
      setActiveGroupId(copyId);
      return copyId;
    },
    setMembership: (id, geometryIds) =>
      command('group.members', { id, geometryIds }),
    async assignRecipe(groupId, recipeId) {
      const id = crypto.randomUUID();
      await command('assignment.put', {
        id,
        groupId,
        recipeId,
        inputs: {},
        allowances: {},
      });
      return id;
    },
    async updateAssignment(id, inputs, allowances, expected) {
      const assignment = requireProject().assignments[id];
      if (!assignment) throw new Error('Assignment no longer exists');
      await command(
        'assignment.put',
        { ...assignment, inputs, allowances },
        expected,
      );
    },
    deleteAssignment: (id) => command('assignment.delete', { id }),
    saveRecipe: (recipe, expected) => command('assembly.put', recipe, expected),
    deleteRecipe: (id) => command('assembly.delete', { id }),
    acquireSheet: (sheet, maxDimension, signal) =>
      app.pageImages.acquire(sheet, maxDimension, signal),
    previewSheet: (sheet, signal) => app.pageImages.preview(sheet, signal),
    yieldToFirstPage: (sheet, signal) =>
      app.pageImages.yieldToFirstPage(sheet, signal),
    cachedSheetPreview: (sheet) =>
      app.pageImages.peek(sheet, PAGE_PREVIEW_DIMENSION),
    cachedSheetImage: (sheet, dimension = pageImageDimension(sheet)) =>
      app.pageImages.peek(sheet, dimension),
    renderSheet: (sheet, maxDimension, signal) =>
      app.pageImages.render(sheet, maxDimension, signal),
    renderRegion: async (sheet, bounds, maxDimension, signal) =>
      (await app.pageImages.renderCachedRegion(
        sheet,
        bounds,
        maxDimension,
        signal,
      )) ?? app.pdf.renderRegion(sheet, bounds, maxDimension, signal),
    async exportQuantities(format) {
      const current = requireProject();
      const content = exportQuantities(current, format, app.calculate());
      await run(() =>
        writeOutput(
          app.native,
          `${current.name}-${current.takeoffId ?? 'main'}.${format}`,
          new TextEncoder().encode(content),
        ),
      );
    },
    async exportEstiMaker() {
      await run(() =>
        app.dispatch({ name: 'quantities.exportEstiMaker', origin: 'ui' }),
      );
    },
    async installWebUpdate(manifestUrl) {
      const result = await run(() =>
        app.dispatch({ name: 'web.stage', payload: { manifestUrl } }),
      );
      return (result.data as { version: string }).version;
    },
    async activateWebUpdate(version) {
      await command('web.activate', { version });
      window.location.reload();
    },
  };
}
