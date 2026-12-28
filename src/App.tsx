import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Show,
  onSettled,
  flush,
  untrack,
} from 'solid-js';
import { createWorkspace } from './app/controller';
import {
  annotationKinds,
  annotationName,
  type AnnotationKind,
} from './core/annotations';
import type { DrawingTool, WorkspaceController } from './app/contracts';
import type { JSX } from '@solidjs/web';
import WorkspaceHeader, {
  RecentProjects,
  ViewSwitch,
  type Destination,
} from './components/WorkspaceHeader';
import Icon from './components/WorkspaceIcon';
import SheetPicker from './components/SheetPicker';
import DrawingCanvas from './components/canvas/DrawingCanvas';
import GroupInspector from './components/GroupInspector';
import SelectionInspector from './components/SelectionInspector';
import RecipeEditor from './components/RecipeEditor';
import Quantities from './components/Quantities';
import UpdateDialog from './components/UpdateDialog';
import ModalForm from './components/ModalForm';
import ToolIcon from './components/ToolIcon';
import WorkspacePanel, {
  createPanelPreferences,
} from './components/WorkspacePanel';
import {
  fitWorkspacePanels,
  reviewScreen,
  type PanelName,
} from './app/panel-layout';
import SheetNavigator from './components/SheetNavigator';
import { PdfDropTarget } from './components/PdfDropTarget';
import SheetScaleDialog from './components/SheetScaleDialog';
import SheetNamesDialog from './components/SheetNamesDialog';
import type { Sheet } from './core/types';
import type { Application, Observation } from './app/application';
import ConstructionView from './components/ConstructionView';
import ConstructionEditor from './components/ConstructionEditor';
import ReviewPanel, { type ReviewMemory } from './components/ReviewPanel';
import type { ReviewDisplayStatus } from './components/quantity-label';
import NotesPanel from './components/NotesPanel';
import HandoffViewer from './components/HandoffViewer';
import { chooseHandoff } from './app/files';
import { prepareHandoff, type HandoffDocument } from './app/handoff';
import { formatScale } from './core/scale';
import { resolveConstruction } from './core/applied-assemblies';
import { constructionKind } from './app/wingman-activity';
import WingmanSetup from './components/WingmanSetup';
import Wingman, { type WingmanHandle } from './components/Wingman';
import type {
  ModelView,
  PlanView,
  ViewportPort,
  WingmanVisual,
  WorkspaceViewSnapshot,
  ActivityTarget,
} from './app/wingman-types';

const tools: { id: DrawingTool; label: string; key: string; icon: string }[] = [
  { id: 'select', label: 'Select', key: 'V', icon: '↖' },
  { id: 'path', label: 'Path', key: 'L', icon: '╱' },
  { id: 'area', label: 'Area', key: 'F', icon: '◇' },
  { id: 'count', label: 'Count', key: 'C', icon: '⊕' },
  { id: 'calibrate', label: 'Set scale', key: 'R', icon: '↔' },
  { id: 'annotations', label: 'Annotations', key: 'A', icon: '✎' },
];
const toolTitles: Record<DrawingTool, string> = {
  select:
    'Select (V) — click or drag to select · hover to inspect · B: paint · Shift adds · Alt subtracts',
  path: 'Path (L) — measure lengths: walls, track, trim',
  area: 'Area (F) — measure areas in ft²: ceilings, board, sheathing',
  count: 'Count (C) — count items in ea: doors, fixtures, hangers',
  calibrate: "Set scale (R) — set this sheet's scale",
  annotations: 'Annotations (A) — notes and markup on the plan; not measured',
};
const groupColors = [
  '#3b82f6',
  '#f97316',
  '#22c55e',
  '#a855f7',
  '#eab308',
  '#06b6d4',
  '#f43f5e',
  '#84cc16',
];
export default function App(props: {
  application?: Application;
  cloudMenu?: (controller: WorkspaceController) => JSX.Element;
}) {
  const phone = window.matchMedia(reviewScreen);
  const [compact, setCompact] = createSignal(phone.matches);
  const [editor, setEditor] = createSignal(false);
  const reviewMode = () => compact() && !editor();
  const controller = createWorkspace(
    untrack(() => props.application),
    reviewMode,
  );
  const panels = {
    sheets: createPanelPreferences('sheets'),
    inspector: createPanelPreferences('inspector'),
    wingman: createPanelPreferences('wingman'),
  };
  let workspace!: HTMLDivElement;
  let workspaceBody!: HTMLDivElement;
  const [workspaceWidth, setWorkspaceWidth] = createSignal(window.innerWidth);
  const [panelOrder, setPanelOrder] = createSignal<PanelName[]>([
    'inspector',
    'sheets',
    'wingman',
  ]);
  const projectOpen = createMemo(() => !!controller.project());
  const displayed = createMemo(() =>
    fitWorkspacePanels(
      workspaceWidth(),
      panelOrder()
        .filter((name) => name !== 'wingman' || projectOpen())
        .map((name) => ({
          name,
          width: panels[name].width(),
          pinned: panels[name].pinned(),
        })),
    ),
  );
  // Keep unrelated panes out of a resize or pin update.
  const collapsed = (name: PanelName) =>
    createMemo(() => panels[name].pinned() && !displayed().has(name), {
      name: 'workspace.' + name + 'Collapsed',
    });
  const sheetsCollapsed = collapsed('sheets');
  const inspectorCollapsed = collapsed('inspector');
  const wingmanCollapsed = collapsed('wingman');
  function prioritize(name: PanelName) {
    setPanelOrder((previous) =>
      previous.at(-1) === name
        ? previous
        : [...previous.filter((p) => p !== name), name],
    );
  }
  function pinPanel(name: PanelName, value: boolean) {
    if (value) prioritize(name);
    panels[name].savePin(value);
  }
  const [inspectorPeek, setInspectorPeek] = createSignal(0);
  function requestInspector() {
    prioritize('inspector');
    setInspectorPeek((value) => value + 1);
  }
  onSettled(() => {
    const observer = new ResizeObserver(() =>
      setWorkspaceWidth(workspaceBody.clientWidth),
    );
    observer.observe(workspaceBody);
    return () => {
      observer.disconnect();
    };
  });
  const [sheetPicker, setSheetPicker] = createSignal<HTMLElement | null>(null);
  const [sheetDraft, setSheetDraft] = createSignal(false);
  const [alignmentDraft, setAlignmentDraft] = createSignal(false);
  const [scaleDialog, setScaleDialog] = createSignal<{
    sheet: Sheet;
    expected: Observation;
  } | null>(null);
  const [sheetNamesDialog, setSheetNamesDialog] = createSignal<{
    sheets: Sheet[];
    expected: Observation;
  } | null>(null);
  const [tool, setTool] = createSignal<DrawingTool>('select', {
    name: 'workspace.tool',
  });
  const [annotationChoice, setAnnotationChoice] = createSignal<
    AnnotationKind | 'edit'
  >('edit');
  let lastAnnotationChoice: AnnotationKind | 'edit' = 'edit';
  const [annotationMenu, setAnnotationMenu] = createSignal(false);
  const [quantities, setQuantities] = createSignal(false);
  const [view, setView] = createSignal<'plan' | '3d' | 'split'>('plan');
  const [showPlan, setShowPlan] = createSignal(true);
  const [chat, setChat] = createSignal(false);
  const [setup, setSetup] = createSignal(false);
  let setupOpener: HTMLElement | undefined;
  const startWingman = () => {
    setupOpener =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : undefined;
    setSetup(true);
  };
  const [wingman, setWingman] = createSignal<WingmanHandle>();
  const reviewing = () => reviewMode() && projectOpen();
  const chatOpen = () => reviewing() && chat();
  // Some phone keyboards resize only the visual viewport. Keep the composer
  // and sheet search in that space without changing desktop or browser zoom.
  createEffect(
    reviewing,
    (active) => {
      const viewport = window.visualViewport;
      if (!active || !viewport) return;
      function resetBounds() {
        workspace.style.removeProperty('--review-height');
        workspace.style.removeProperty('--review-top');
        workspace.removeAttribute('data-short');
      }
      function measure() {
        if (!viewport || Math.abs(viewport.scale - 1) > 0.01) return;
        workspace.style.setProperty(
          '--review-height',
          String(viewport.height) + 'px',
        );
        workspace.style.setProperty(
          '--review-top',
          String(viewport.offsetTop) + 'px',
        );
        workspace.toggleAttribute('data-short', viewport.height < 350);
      }
      measure();
      viewport.addEventListener('resize', measure);
      viewport.addEventListener('scroll', measure);
      return () => {
        viewport.removeEventListener('resize', measure);
        viewport.removeEventListener('scroll', measure);
        resetBounds();
      };
    },
    { name: 'workspace.reviewViewport' },
  );
  const activeView = (): Destination =>
    chatOpen() ? 'wingman' : quantities() ? 'quantities' : view();
  let lastModel:
    { projectId: string; takeoffId: string; view: ModelView } | undefined;
  function rememberModel() {
    const project = controller.project();
    if (!reviewing() || view() !== '3d' || quantities() || !project) return;
    const model = modelViewport?.read();
    if (model)
      lastModel = {
        projectId: project.id,
        takeoffId: project.takeoffId ?? 'main',
        view: model,
      };
  }
  function openModel(port: ViewportPort<ModelView> | undefined) {
    modelViewport = port;
    if (!port) return;
    const project = controller.project();
    const saved = lastModel;
    if (
      !reviewing() ||
      followingAgent() ||
      !project ||
      !saved ||
      saved.projectId !== project.id ||
      saved.takeoffId !== project.takeoffId ||
      saved.view.activeSheetId !== controller.activeSheetId()
    )
      return;
    const selection = controller.selection();
    const sameSelection =
      saved.view.selectedGeometryIds?.length === selection.length &&
      saved.view.selectedGeometryIds.every((id, i) => id === selection[i]);
    port.apply({
      ...saved.view,
      selectedPieceId: sameSelection
        ? (saved.view.selectedPieceId ?? null)
        : null,
    });
  }
  const changeView = (mode: Destination) => {
    setChat(mode === 'wingman');
    if (mode === 'wingman') return;
    if (mode !== '3d') rememberModel();
    setQuantities(mode === 'quantities');
    if (mode !== 'quantities') setView(mode);
  };
  const [openedMessageView, setMessageView] =
    createSignal<WingmanVisual | null>(null);
  const messageView = createMemo(() => {
    const current = openedMessageView();
    if (!current) return null;
    const project = controller.project();
    return current.projectId === project?.id &&
      current.takeoffId === project.takeoffId
      ? current
      : null;
  });
  const [followingAgent, setFollowingAgent] = createSignal(false);
  let planViewport: ViewportPort<PlanView> | undefined;
  let modelViewport: ViewportPort<ModelView> | undefined;
  const [activityTarget, setActivityTarget] =
    createSignal<ActivityTarget | null>(null);
  const [constructionOpen, setConstructionOpen] = createSignal(false);
  const [reviewOpen, setReviewOpen] = createSignal(false);
  const projectSession = createMemo(() => ({ id: controller.project()?.id }), {
    name: 'workspace.projectSession',
    equals: (previous, next) => previous.id === next.id,
  });
  const [reviewMemory, setReviewMemory] = createSignal<{
    session: ReturnType<typeof projectSession>;
    state: ReviewMemory;
  } | null>(null, { name: 'workspace.reviewMemory' });
  const reviewInitialProps = () => {
    const memory = reviewMemory();
    if (memory?.session !== projectSession()) return {};
    const { statusFilter, target } = memory.state;
    return {
      ...(statusFilter && { initialStatusFilter: statusFilter }),
      ...(target && { initialTarget: target }),
    };
  };
  const [planNotice, setPlanNotice] = createSignal<{ text: string } | null>(
    null,
    { name: 'workspace.planNotice' },
  );
  const planStatus = createMemo<{
    notice: ReturnType<typeof planNotice>;
    selection: string[];
    sheetId: string | null;
    tool: DrawingTool;
    session: ReturnType<typeof projectSession>;
    text: string | undefined;
  }>(
    (previous) => {
      const notice = planNotice();
      const selection = controller.selection();
      const sheetId = controller.activeSheetId();
      const currentTool = tool();
      const session = projectSession();
      if (notice !== previous?.notice)
        return {
          notice,
          selection,
          sheetId,
          tool: currentTool,
          session,
          text: notice?.text,
        };
      if (
        previous.text &&
        (selection !== previous.selection ||
          sheetId !== previous.sheetId ||
          currentTool !== previous.tool ||
          session !== previous.session)
      )
        return { ...previous, text: undefined };
      return previous;
    },
    { name: 'workspace.planStatus' },
  );
  const [handoff, setHandoff] = createSignal<HandoffDocument | null>(null, {
    name: 'workspace.handoff',
  });
  const [handoffLoading, setHandoffLoading] = createSignal(false);
  const [detailDraft, setDetailDraft] = createSignal(false);
  const [error, setError] = createSignal('');
  const [projectName, setProjectName] = createSignal('Untitled project');
  const [groupName, setGroupName] = createSignal('');
  const [recipeOpen, setRecipeOpen] = createSignal(false);
  const [draft, setDraft] = createSignal(false);
  const [recipeDraft, setRecipeDraft] = createSignal(false);
  const [inspectorDraft, setInspectorDraft] = createSignal(false);
  const [notesView, setNotesView] = createSignal(false);
  const [notesDraft, setNotesDraft] = createSignal(false);
  const [selectionDraft, setSelectionDraft] = createSignal(false);
  const [updateOpen, setUpdateOpen] = createSignal(false);
  let updateOpener: HTMLButtonElement | undefined;
  let projectOpener: HTMLButtonElement | undefined;
  const [projectAction, setProjectAction] = createSignal<
    'create' | 'rename' | null
  >(null);
  const run = (action: () => Promise<unknown>) => {
    setError('');
    void action().catch((cause: unknown) =>
      setError(cause instanceof Error ? cause.message : String(cause)),
    );
  };
  const hasDraft = createMemo(
    () =>
      notesDraft() ||
      detailDraft() ||
      alignmentDraft() ||
      draft() ||
      recipeDraft() ||
      inspectorDraft() ||
      selectionDraft() ||
      sheetDraft() ||
      scaleDialog() !== null ||
      sheetNamesDialog() !== null ||
      projectAction() !== null ||
      groupName().trim() !== '',
    { name: 'workspace.hasDraft' },
  );
  createEffect(
    hasDraft,
    (pending) => {
      controller.setDraftPending(pending);
    },
    { name: 'workspace.unfinishedEdits' },
  );
  const activeSheet = () =>
    controller.project()?.sheets[controller.activeSheetId() ?? ''];
  function enterReview(resetView = false) {
    setChat(false);
    setEditor(false);
    setAnnotationMenu(false);
    setTool('select');
    setView((mode) => (resetView || mode === 'split' ? 'plan' : mode));
    setQuantities(false);
  }
  onSettled(() => {
    // A tighter window must never hide an editor with a pending change.
    function resize() {
      setCompact(phone.matches);
      if (!phone.matches) {
        setEditor(false);
        setChat(false);
      } else if (
        hasDraft() ||
        recipeOpen() ||
        constructionOpen() ||
        reviewOpen()
      ) {
        setEditor(true);
      } else enterReview();
    }
    phone.addEventListener('change', resize);
    return () => {
      phone.removeEventListener('change', resize);
    };
  });
  createEffect(
    projectSession,
    () => {
      lastModel = undefined;
      setSheetPicker(null);
      setChat(false);
      if (phone.matches) enterReview(true);
    },
    { name: 'workspace.reviewSession' },
  );
  function openScale(sheet: Sheet) {
    setScaleDialog({ sheet, expected: controller.observe() });
    setTool('select');
    setQuantities(false);
    setAnnotationMenu(false);
  }
  function showOnPlan(ids: string[], groupId?: string) {
    rememberModel();
    const result = controller.showGeometries(ids, groupId);
    if (!result) return;
    setChat(false);
    if (quantities() || view() === '3d') setView('plan');
    setQuantities(false);
    setTool('select');
    setAnnotationMenu(false);
    const { sheetId, shown, total, otherSheets } = result;
    const sheet = controller.project()?.sheets[sheetId]?.name ?? sheetId;
    const text = otherSheets
      ? `Showing ${String(shown)} of ${String(total)} sources on ${sheet} · ${String(total - shown)} on ${otherSheets === 1 ? 'another sheet' : 'other sheets'}`
      : `Showing ${String(shown)} ${shown === 1 ? 'source' : 'sources'} on ${sheet}`;
    setPlanNotice({ text });
  }
  function rememberReview(state: ReviewMemory) {
    setReviewMemory({ session: projectSession(), state });
  }
  function openFilteredReview(status?: ReviewDisplayStatus) {
    rememberReview({ target: null, statusFilter: status ?? null });
    setReviewOpen(true);
  }
  const toolHint = () => {
    switch (tool()) {
      case 'select':
        return 'Click to select · Drag to box-select · Hover to inspect · Hold B: paint · Space: pan · Q: quantities';
      case 'path':
      case 'area':
        return draft()
          ? 'Enter or double-click: finish · Esc: cancel · Shift: bypass snap'
          : `Click to start ${tool() === 'path' ? 'a path' : 'an area'} · Space: pan · Wheel: zoom`;
      case 'count':
        return draft()
          ? 'Enter or Finish: save count · Esc: cancel'
          : 'Click each item to place a marker · Space: pan · Wheel: zoom';
      case 'annotations':
        return 'Pick an annotation tool, then click the plan · Space: pan';
      case 'calibrate':
        return 'Pick two points on a known dimension · Esc: cancel';
    }
  };
  const chooseTool = (id: DrawingTool) => {
    setAnnotationMenu(false);
    if (id === 'annotations') setAnnotationChoice(lastAnnotationChoice);
    if (id === 'calibrate') {
      const sheet = activeSheet();
      if (sheet) openScale(sheet);
      return;
    }
    setTool(id);
    if (id === 'select') controller.setActiveGroupId(null);
    else if (view() === '3d') setView('plan');
    setQuantities(false);
    if (id !== 'select' && id !== 'annotations') requestInspector();
  };
  function captureView(): WorkspaceViewSnapshot | null {
    const project = controller.project();
    if (!project) return null;
    return structuredClone({
      projectId: project.id,
      takeoffId: project.takeoffId ?? 'main',
      mode: view(),
      plan: planViewport?.read() ?? null,
      model: view() !== 'plan' ? (modelViewport?.read() ?? null) : null,
      context: controller.captureContext(),
      quantities: quantities(),
      showPlan: showPlan(),
      tool: tool(),
    });
  }
  async function applyView(next: WorkspaceViewSnapshot | WingmanVisual) {
    const project = controller.project();
    if (!project || next.projectId !== project.id)
      throw new Error('This view belongs to another project');
    if (hasDraft() || controller.busy())
      throw new Error('Finish your current edit before swapping views');
    if (
      'view' in next &&
      next.view.kind === 'plan' &&
      !project.sheets[next.view.sheetId]
    )
      throw new Error('The source sheet is no longer available');
    if (next.takeoffId !== project.takeoffId) {
      controller.selectTakeoff(next.takeoffId);
      flush();
    }
    setChat(false);
    setMessageView('view' in next && next.annotations ? next : null);
    if ('context' in next) {
      controller.restoreContext(next.context);
      setView(reviewing() && next.mode === 'split' ? 'plan' : next.mode);
      setQuantities(next.quantities);
      setShowPlan(next.showPlan);
      setTool(reviewing() ? 'select' : next.tool);
      setFollowingAgent(false);
    } else {
      const context = controller.captureContext();
      controller.restoreContext({
        ...context,
        sheetId:
          next.view.kind === 'plan'
            ? next.view.sheetId
            : (next.view.activeSheetId ?? context.sheetId),
        selection:
          next.view.kind === '3d' ? (next.view.selectedGeometryIds ?? []) : [],
        activeGroupId: null,
        drawingGroupId: null,
        visibility: { hiddenSheets: [], hiddenGroups: {} },
        categories: next.view.categories,
      });
      setView(next.view.kind);
      setQuantities(false);
      setTool('select');
      setFollowingAgent(true);
    }
    // The viewport ports read the mounted sheet and measured pane, after Solid commits.
    flush();
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => {
        resolve();
      }),
    );
    if (
      controller.project()?.id !== project.id ||
      controller.project()?.takeoffId !== next.takeoffId
    )
      return;
    if ('context' in next) {
      if (next.plan && project.sheets[next.plan.sheetId])
        planViewport?.apply(next.plan);
      if (next.model && next.mode !== 'plan') modelViewport?.apply(next.model);
    } else if (next.view.kind === 'plan') planViewport?.apply(next.view);
    else modelViewport?.apply(next.view);
  }
  function openActivityTarget(target: ActivityTarget, takeoffId?: string) {
    if (hasDraft() || controller.busy()) return;
    const id = target.kind === 'takeoff' ? target.id : takeoffId;
    if (id && id !== controller.project()?.takeoffId) {
      controller.selectTakeoff(id);
      flush();
    }
    const project = controller.project();
    if (!project) return;
    setChat(false);
    if (
      reviewing() &&
      (target.kind === 'assembly' ||
        target.kind === 'snippet' ||
        constructionKind(target.kind))
    )
      setEditor(true);
    setActivityTarget(target);
    if (target.kind === 'assembly') {
      setRecipeOpen(true);
      return;
    }
    if (target.kind === 'snippet') {
      setReviewOpen(true);
      return;
    }
    if (constructionKind(target.kind)) {
      setConstructionOpen(true);
      return;
    }
    setQuantities(false);
    setView('plan');
    setTool('select');
    if (target.kind === 'sheet') controller.setActiveSheetId(target.id);
    if (target.kind === 'geometry') {
      const group = Object.values(project.groups).find((g) =>
        g.geometryIds.includes(target.id),
      );
      controller.showGeometry(target.id, group?.id ?? '');
      if (!group) controller.setActiveGroupId(null);
    }
    if (target.kind === 'group') {
      const group = project.groups[target.id];
      const sheetId = group?.geometryIds
        .map((id) => project.geometries[id]?.sheetId)
        .find(Boolean);
      if (sheetId) controller.setActiveSheetId(sheetId);
      controller.setSelection(
        group?.geometryIds.filter(
          (id) =>
            project.geometries[id]?.sheetId === sheetId &&
            controller.visibleGeometryIds().has(id),
        ) ?? [],
      );
      controller.setActiveGroupId(target.id);
    }
    if (target.kind === 'geometry' || target.kind === 'group') {
      setNotesView(false);
      if (!reviewing()) requestInspector();
    }
  }
  const nextGroupColor = () => {
    const groups = Object.values(controller.project()?.groups ?? {});
    return (
      groupColors.find((color) =>
        groups.every((group) => group.color !== color),
      ) ??
      groupColors[groups.length % groupColors.length] ??
      '#3b82f6'
    );
  };
  onSettled(() => {
    const keydown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        reviewing() ||
        sheetPicker() ||
        document.querySelector(
          'dialog[open],.action-trigger[aria-expanded="true"]',
        )
      )
        return;
      if (
        event.target instanceof Element &&
        event.target.closest(
          'input,textarea,select,[contenteditable="true"],[role="dialog"]',
        )
      )
        return;
      if (
        recipeOpen() ||
        alignmentDraft() ||
        constructionOpen() ||
        reviewOpen() ||
        handoff() ||
        updateOpen() ||
        projectAction() ||
        sheetDraft() ||
        scaleDialog() ||
        sheetNamesDialog() ||
        inspectorDraft() ||
        notesDraft() ||
        selectionDraft()
      )
        return;
      const key = event.key.toLowerCase();
      if (
        (event.metaKey || event.ctrlKey) &&
        key === 'k' &&
        !event.shiftKey &&
        !event.altKey &&
        projectOpen() &&
        !hasDraft() &&
        !controller.busy()
      ) {
        event.preventDefault();
        setSheetPicker(
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : workspaceBody,
        );
        return;
      }
      if (
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        (key === 'arrowleft' || key === 'arrowright') &&
        !hasDraft() &&
        !controller.busy()
      ) {
        event.preventDefault();
        controller.goSheetHistory(key === 'arrowleft' ? -1 : 1);
      } else if (
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        (key === 'arrowup' || key === 'arrowdown') &&
        !hasDraft() &&
        !controller.busy() &&
        !quantities() &&
        view() !== '3d'
      ) {
        const sheets = Object.values(controller.project()?.sheets ?? {}).sort(
          (a, b) => (a.order ?? a.pageIndex) - (b.order ?? b.pageIndex),
        );
        const index = sheets.findIndex(
          (sheet) => sheet.id === controller.activeSheetId(),
        );
        const next = sheets[index + (key === 'arrowup' ? -1 : 1)];
        if (index >= 0 && next) {
          event.preventDefault();
          controller.setActiveSheetId(next.id);
          controller.setActiveGroupId(null);
        }
      } else if ((event.metaKey || event.ctrlKey) && key === 'z') {
        event.preventDefault();
        run(() => (event.shiftKey ? controller.redo() : controller.undo()));
      } else if (
        (event.metaKey || event.ctrlKey) &&
        key === 'd' &&
        tool() !== 'annotations' &&
        !draft()
      ) {
        event.preventDefault();
        run(() => controller.copySelection());
      } else if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !draft()
      ) {
        const match = tools.find((item) => item.key.toLowerCase() === key);
        if (match) chooseTool(match.id);
        if (key === 'escape') setAnnotationMenu(false);
        if (key === 'q') setQuantities((current) => !current);
        if (
          tool() !== 'annotations' &&
          (key === 'delete' || key === 'backspace')
        ) {
          event.preventDefault();
          run(() => controller.deleteSelection());
        }
      }
    };
    window.addEventListener('keydown', keydown);
    return () => {
      window.removeEventListener('keydown', keydown);
    };
  });
  return (
    <div
      ref={workspace}
      class="workspace"
      data-review={reviewing() || undefined}
      data-empty={!projectOpen() || undefined}
      data-chat={chatOpen() || undefined}
    >
      <PdfDropTarget
        native={controller.native}
        enabled={
          !reviewing() &&
          !!controller.project() &&
          !controller.busy() &&
          !hasDraft()
        }
        unavailableMessage={
          controller.project()
            ? 'Finish your current action before importing PDFs.'
            : 'Create or open a project first, then drop PDFs.'
        }
        onError={setError}
        onDrop={(files) => {
          run(() => controller.importPdfFiles(files));
        }}
      />
      <WorkspaceHeader
        controller={controller}
        onSetup={startWingman}
        cloudMenu={props.cloudMenu}
        onSettings={() => {
          props.application?.cloud?.show('projects');
        }}
        blocked={recipeOpen() || constructionOpen() || reviewOpen()}
        hasDraft={hasDraft()}
        drawing={draft()}
        historyDisabled={
          notesDraft() ||
          controller.busy() ||
          selectionDraft() ||
          inspectorDraft()
        }
        viewDisabled={draft() || selectionDraft()}
        currentView={view()}
        active={activeView()}
        onSelect={changeView}
        compact={compact()}
        reviewing={reviewing()}
        onToggleEditor={() => {
          if (reviewing()) {
            setChat(false);
            setEditor(true);
          } else enterReview();
        }}
        run={run}
        onRename={(opener) => {
          projectOpener = opener;
          setProjectName(controller.project()?.name ?? '');
          setProjectAction('rename');
        }}
        onUpdate={(opener) => {
          updateOpener = opener;
          setUpdateOpen(true);
        }}
        handoffLoading={handoffLoading()}
        onHandoff={() => {
          setHandoffLoading(true);
          run(async () => {
            try {
              const file = await chooseHandoff(controller.native);
              if (file) setHandoff(prepareHandoff(file.name, file.html));
            } finally {
              setHandoffLoading(false);
            }
          });
        }}
        onRecipes={() => setRecipeOpen(true)}
        onConstruction={() => setConstructionOpen(true)}
        onReview={() => setReviewOpen(true)}
      >
        <Show when={reviewing()}>
          <button
            class="review-current"
            type="button"
            aria-label="Choose sheet and takeoff"
            disabled={controller.busy() || hasDraft()}
            onClick={(event) => setSheetPicker(event.currentTarget)}
          >
            <span>
              <strong>{activeSheet()?.name ?? 'Choose a sheet'}</strong>
              <small>
                {controller.project()?.takeoffs[
                  controller.project()?.takeoffId ?? 'main'
                ]?.name ?? 'Main'}{' '}
                · {controller.project()?.name}
              </small>
            </span>
            <Icon name="down" />
          </button>
        </Show>
      </WorkspaceHeader>
      <Show when={error() || controller.error()}>
        <div class="error-banner" role="alert">
          <span>{error() || controller.error()}</span>
          <button
            type="button"
            onClick={() => {
              setError('');
              controller.dismissError();
            }}
          >
            Dismiss
          </button>
        </div>
      </Show>
      <div ref={workspaceBody} class="workspace-body">
        <WorkspacePanel
          name="sheets"
          label="Sheets"
          side="left"
          preferences={panels.sheets}
          temporarilyCollapsed={sheetsCollapsed()}
          onPinnedChange={(value) => {
            pinPanel('sheets', value);
          }}
        >
          <Show when={!reviewing()}>
            <SheetNavigator
              controller={controller}
              disabled={
                draft() ||
                inspectorDraft() ||
                selectionDraft() ||
                controller.busy()
              }
              onError={setError}
              onDraftChange={setSheetDraft}
              onSetScale={openScale}
              onAutoName={() => {
                setSheetNamesDialog({
                  sheets: Object.values(
                    controller.project()?.sheets ?? {},
                  ).sort(
                    (a, b) =>
                      (a.order ?? a.pageIndex) - (b.order ?? b.pageIndex),
                  ),
                  expected: controller.observe(),
                });
              }}
              onInspect={() => {
                setTool('select');
                requestInspector();
              }}
            />
          </Show>
        </WorkspacePanel>
        <main class="main-workspace" inert={chatOpen()}>
          <Show
            when={controller.project()}
            fallback={
              <div class="empty-workspace">
                <img
                  class="empty-mark"
                  src="/brand/bluewing.svg"
                  width="52"
                  height="52"
                  alt=""
                />
                <h1>
                  {props.application?.cloud
                    ? 'Welcome to Bluewing'
                    : 'No project open'}
                </h1>
                <Show when={!props.application?.cloud}>
                  <p>Your plans and takeoff will appear here.</p>
                </Show>
                <Show when={props.application?.cloud || controller.native}>
                  <button
                    type="button"
                    class="wingman-start"
                    onClick={startWingman}
                  >
                    <Icon name="wingman" size={22} />
                    <span>
                      <strong>Start with Wingman</strong>
                      <small>
                        {props.application?.cloud
                          ? 'Connect ChatGPT, Claude or another AI to your project.'
                          : 'Connect an AI agent on this computer.'}
                      </small>
                    </span>
                    <Icon name="down" />
                  </button>
                </Show>
                <div class="button-row">
                  <button
                    class="primary"
                    type="button"
                    onClick={(event) => {
                      projectOpener = event.currentTarget;
                      setProjectName('Untitled project');
                      setProjectAction('create');
                    }}
                  >
                    Create project
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      run(() => controller.openProject());
                    }}
                  >
                    Open project
                  </button>
                </div>
                <RecentProjects
                  controller={controller}
                  disabled={controller.busy() || hasDraft()}
                  run={run}
                  landing
                />
              </div>
            }
          >
            <Show when={quantities()}>
              <Quantities
                reviewing={reviewing()}
                controller={controller}
                onError={setError}
                onShowOnPlan={showOnPlan}
                onOpenReview={openFilteredReview}
                navigationDisabled={inspectorDraft()}
              />
            </Show>
            <div
              class={[
                'drawing-workspace',
                view() === 'split' && 'split-workspace',
              ]}
              hidden={quantities()}
            >
              <div class="plan-pane" hidden={view() === '3d'}>
                <DrawingCanvas
                  reviewing={reviewing()}
                  onAsk={() => wingman()?.askAboutView('plan')}
                  active={!quantities() && view() !== '3d'}
                  onViewport={(port) => {
                    planViewport = port;
                  }}
                  presentationActive={followingAgent()}
                  messageView={messageView()}
                  controller={controller}
                  tool={tool()}
                  annotationChoice={annotationChoice()}
                  onAnnotationCreated={() => setAnnotationChoice('edit')}
                  onError={setError}
                  onDraftChange={setDraft}
                  interactionDisabled={
                    inspectorDraft() || selectionDraft() || alignmentDraft()
                  }
                />
              </div>
              <Show
                when={
                  view() !== 'plan' &&
                  !quantities() &&
                  controller.construction()
                }
              >
                {(result) => {
                  // Owned by this branch, so construction is resolved only
                  // while the 3D view is mounted.
                  const construction = createMemo(
                    () => {
                      const project = controller.project();
                      return project ? resolveConstruction(project) : undefined;
                    },
                    { name: 'workspace.construction' },
                  );
                  return (
                    <ConstructionView
                      controller={controller}
                      reviewing={reviewing()}
                      onAsk={() => wingman()?.askAboutView('3d')}
                      alignmentController={reviewing() ? undefined : controller}
                      alignmentDisabled={hasDraft() || controller.busy()}
                      onDraftChange={setAlignmentDraft}
                      interactionDisabled={alignmentDraft()}
                      sheet={
                        controller.project()?.sheets[
                          controller.activeSheetId() ?? ''
                        ]
                      }
                      placement={Object.values(
                        construction()?.placements ?? {},
                      ).find(
                        (placement) =>
                          placement.sheetId === controller.activeSheetId(),
                      )}
                      showPlan={showPlan()}
                      onShowPlanChange={setShowPlan}
                      onShowOnPlan={showOnPlan}
                      onViewport={openModel}
                      presentationActive={followingAgent()}
                      messageView={messageView()}
                      result={result()}
                      estimateOutputs={
                        controller.quantities()?.coverage.estimateOutputs ?? 0
                      }
                      levels={Object.values(
                        controller.project()?.construction?.levels ?? {},
                      ).map((level) => ({
                        id: level.id,
                        name: level.name,
                        elevation: level.elevation,
                        sheetIds: [
                          ...new Set(
                            [
                              ...Object.values(construction()?.walls ?? {}),
                              ...Object.values(construction()?.ceilings ?? {}),
                              ...Object.values(construction()?.materials ?? {}),
                            ]
                              .filter((source) => source.levelId === level.id)
                              .map(
                                (source) =>
                                  controller.project()?.geometries[
                                    source.geometryId
                                  ]?.sheetId,
                              )
                              .filter((id): id is string => !!id),
                          ),
                        ],
                        geometryIds: [
                          ...new Set(
                            [
                              ...Object.values(construction()?.walls ?? {}),
                              ...Object.values(construction()?.ceilings ?? {}),
                              ...Object.values(construction()?.materials ?? {}),
                            ]
                              .filter((source) => source.levelId === level.id)
                              .map((source) => source.geometryId),
                          ),
                        ],
                      }))}
                      selectedGeometryIds={controller.selection()}
                      onSelect={(id) => {
                        const geometry = controller.project()?.geometries[id];
                        if (geometry) {
                          controller.setSheetVisible(geometry.sheetId, true);
                          for (const group of Object.values(
                            controller.project()?.groups ?? {},
                          ))
                            if (group.geometryIds.includes(id))
                              controller.setGroupVisible(
                                group.id,
                                geometry.sheetId,
                                true,
                              );
                          controller.setActiveSheetId(geometry.sheetId);
                          controller.setSelection([id]);
                        }
                      }}
                    />
                  );
                }}
              </Show>
            </div>
          </Show>
        </main>
        <WorkspacePanel
          name="inspector"
          label="Inspector"
          side="right"
          preferences={panels.inspector}
          temporarilyCollapsed={inspectorCollapsed()}
          onPinnedChange={(value) => {
            pinPanel('inspector', value);
          }}
          peekRequest={inspectorPeek()}
        >
          <div class="panel-heading">
            <h2>{notesView() ? 'Notes' : 'Inspector'}</h2>
            <button
              type="button"
              onClick={() => setNotesView((value) => !value)}
            >
              {notesView() ? 'Inspector' : 'Notes'}
            </button>
          </div>
          <div hidden={!notesView()}>
            <NotesPanel
              controller={controller}
              onDraftChange={setNotesDraft}
              onError={setError}
            />
          </div>
          <div hidden={notesView()}>
            <Show when={controller.project()}>
              <Show
                when={
                  tool() === 'path' || tool() === 'area' || tool() === 'count'
                }
              >
                <section class="panel-section new-work stack">
                  <h3>Drawing {tool()}s</h3>
                  <label class="field">
                    Add new items to
                    <select
                      aria-label="Add new items to"
                      value={controller.drawingGroupId() ?? ''}
                      disabled={draft()}
                      onChange={(event) => {
                        controller.setDrawingGroupId(
                          event.currentTarget.value || null,
                        );
                      }}
                    >
                      <option value="">No group</option>
                      <For
                        each={Object.values(controller.project()?.groups ?? {})}
                      >
                        {(group) => (
                          <option
                            value={group.id}
                            selected={group.id === controller.drawingGroupId()}
                          >
                            {group.name}
                          </option>
                        )}
                      </For>
                    </select>
                  </label>
                  <p class="hint">
                    <Show
                      when={
                        controller.project()?.groups[
                          controller.drawingGroupId() ?? ''
                        ]?.name
                      }
                      fallback="New items won't have materials until added to a group."
                    >
                      {(name) => <>New items will join {name()}.</>}
                    </Show>
                  </p>
                  <Show
                    when={
                      controller.activeGroupId() !==
                        controller.drawingGroupId() &&
                      controller.project()?.groups[
                        controller.activeGroupId() ?? ''
                      ]?.name
                    }
                  >
                    {(name) => (
                      <button
                        type="button"
                        disabled={draft() || inspectorDraft()}
                        title={
                          draft() || inspectorDraft()
                            ? 'Finish your current drawing first'
                            : undefined
                        }
                        onClick={() => {
                          controller.setDrawingGroupId(
                            controller.activeGroupId(),
                          );
                        }}
                      >
                        Draw into {name()}
                      </button>
                    )}
                  </Show>
                  <button
                    type="button"
                    disabled={
                      draft() ||
                      inspectorDraft() ||
                      !controller.drawingGroupId()
                    }
                    title={
                      draft() || inspectorDraft()
                        ? 'Finish your current drawing first'
                        : undefined
                    }
                    onClick={() => {
                      controller.setDrawingGroupId(null);
                    }}
                  >
                    Stop adding to group
                  </button>
                </section>
              </Show>
              <section class="create-group-section">
                <h3>
                  {controller.selection().length
                    ? 'Group selected items'
                    : 'Create group'}
                </h3>
                <Show when={controller.project()}>
                  <form
                    class="new-group"
                    onSubmit={(event) => {
                      event.preventDefault();
                      run(async () => {
                        const id = await controller.createGroup(
                          groupName().trim(),
                          nextGroupColor(),
                        );
                        setGroupName('');
                        controller.setActiveGroupId(id);
                      });
                    }}
                  >
                    <input
                      aria-label="New group name"
                      placeholder="New group name"
                      value={groupName()}
                      onInput={(event) =>
                        setGroupName(event.currentTarget.value)
                      }
                    />
                    <button
                      type="submit"
                      title="Create a group from the name above"
                      disabled={
                        !groupName().trim() ||
                        controller.busy() ||
                        draft() ||
                        inspectorDraft()
                      }
                    >
                      Add
                    </button>
                  </form>
                </Show>
              </section>
            </Show>
            <Show
              when={controller.activeGroupId()}
              fallback={
                <Show
                  when={
                    tool() === 'select' && controller.selection().length > 0
                  }
                >
                  <SelectionInspector
                    controller={controller}
                    onError={setError}
                    onDraftChange={setSelectionDraft}
                    navigationDisabled={draft()}
                  />
                </Show>
              }
            >
              <GroupInspector
                controller={controller}
                onError={setError}
                onDraftChange={setInspectorDraft}
                navigationDisabled={draft()}
              />
            </Show>
          </div>
        </WorkspacePanel>
        <nav
          class="tool-rail"
          aria-label="Drawing tools"
          onFocusOut={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null))
              setAnnotationMenu(false);
          }}
        >
          <For each={tools}>
            {(item) => (
              <button
                type="button"
                class={tool() === item.id ? 'active' : ''}
                aria-label={`${item.label} (${item.key})`}
                aria-expanded={
                  item.id === 'annotations'
                    ? annotationMenu()
                      ? 'true'
                      : 'false'
                    : undefined
                }
                aria-pressed={tool() === item.id ? 'true' : 'false'}
                title={
                  item.id === 'calibrate' && !activeSheet()
                    ? 'Set scale (R) — open a sheet first'
                    : toolTitles[item.id]
                }
                disabled={
                  draft() ||
                  selectionDraft() ||
                  inspectorDraft() ||
                  !controller.project() ||
                  (item.id === 'calibrate' && !activeSheet())
                }
                onClick={() => {
                  const open = !annotationMenu();
                  chooseTool(item.id);
                  if (item.id === 'annotations') setAnnotationMenu(open);
                }}
              >
                <ToolIcon tool={item.id} />
              </button>
            )}
          </For>
          <Show when={annotationMenu() && tool() === 'annotations'}>
            <div
              class="annotation-choices"
              role="group"
              aria-label="Annotation tools"
            >
              <For each={['edit', ...annotationKinds] as const}>
                {(choice) => (
                  <button
                    type="button"
                    aria-pressed={
                      annotationChoice() === choice ? 'true' : 'false'
                    }
                    onClick={() => {
                      lastAnnotationChoice = choice;
                      setAnnotationChoice(choice);
                      setAnnotationMenu(false);
                    }}
                  >
                    {annotationName(choice)}
                  </button>
                )}
              </For>
            </div>
          </Show>
        </nav>
        <Show when={recipeOpen()}>
          <div class="modal-backdrop">
            <section
              class="dialog recipe-dialog"
              role="dialog"
              aria-modal="false"
              aria-label="Assembly editor"
            >
              <RecipeEditor
                initialId={
                  activityTarget()?.kind === 'assembly'
                    ? activityTarget()?.id
                    : undefined
                }
                controller={controller}
                onClose={() => {
                  setActivityTarget(null);
                  setRecipeOpen(false);
                  setRecipeDraft(false);
                }}
                onError={setError}
                onDraftChange={setRecipeDraft}
              />
            </section>
          </div>
        </Show>
        <Show when={constructionOpen()}>
          <div class="modal-backdrop">
            <section
              class="dialog detailed-dialog"
              role="dialog"
              aria-modal="false"
              aria-label="Construction editor"
            >
              <ConstructionEditor
                initialTarget={activityTarget()}
                controller={controller}
                onClose={() => {
                  setActivityTarget(null);
                  setConstructionOpen(false);
                  setDetailDraft(false);
                }}
                onError={setError}
                onDraftChange={setDetailDraft}
              />
            </section>
          </div>
        </Show>
        <Show when={reviewOpen()}>
          <div class="modal-backdrop">
            <section
              class="dialog detailed-dialog"
              role="dialog"
              aria-modal="false"
              aria-label="Takeoff review"
            >
              <ReviewPanel
                initialSnippetId={
                  activityTarget()?.kind === 'snippet'
                    ? activityTarget()?.id
                    : undefined
                }
                controller={controller}
                onShowOnPlan={showOnPlan}
                {...reviewInitialProps()}
                onRemember={rememberReview}
                onClose={() => {
                  setActivityTarget(null);
                  setReviewOpen(false);
                  setDetailDraft(false);
                }}
                onError={setError}
                onDraftChange={setDetailDraft}
              />
            </section>
          </div>
        </Show>
        <Wingman
          reviewOpen={reviewing() ? chatOpen() : undefined}
          onReady={setWingman}
          onSetup={startWingman}
          cloud={props.application?.cloud}
          preferences={panels.wingman}
          temporarilyCollapsed={wingmanCollapsed()}
          onPinnedChange={(value) => {
            if (reviewing()) setChat(value);
            else pinPanel('wingman', value);
          }}
          onReveal={() => {
            prioritize('wingman');
          }}
          controller={controller}
          openTarget={openActivityTarget}
          captureView={captureView}
          viewMode={view()}
          canAttachView={
            !quantities() &&
            !hasDraft() &&
            (view() !== 'plan' || !!controller.activeSheetId())
          }
          applyView={applyView}
          navigationDisabled={
            hasDraft() ||
            controller.busy() ||
            constructionOpen() ||
            reviewOpen() ||
            !!handoff() ||
            recipeOpen() ||
            updateOpen()
          }
        />
      </div>
      <Show when={reviewing()}>
        <ViewSwitch
          review
          active={activeView()}
          disabled={hasDraft()}
          onSelect={changeView}
          unread={wingman()?.unread() ?? 0}
        />
      </Show>
      <footer>
        <span class="save-status">
          <Show when={!controller.busy() && !hasDraft() && controller.saved()}>
            <Icon name="check" size={14} />
          </Show>
          {controller.busy()
            ? 'Saving…'
            : hasDraft()
              ? 'Unfinished edits'
              : controller.saved()
                ? 'Saved'
                : 'Action failed'}
        </span>
        <Show when={controller.performanceRecording()}>
          <button
            type="button"
            onClick={() => {
              run(() => controller.savePerformanceRecording());
            }}
          >
            Save performance recording
          </button>
        </Show>
        <div class="sheet-history">
          <button
            type="button"
            title="Previous viewed sheet (Alt+Left)"
            aria-label="Previous viewed sheet"
            disabled={
              controller.busy() || hasDraft() || !controller.canGoBack()
            }
            onClick={() => {
              controller.goSheetHistory(-1);
            }}
          >
            <Icon name="back" size={15} />
          </button>
          <button
            type="button"
            title="Next viewed sheet (Alt+Right)"
            aria-label="Next viewed sheet"
            disabled={
              controller.busy() || hasDraft() || !controller.canGoForward()
            }
            onClick={() => {
              controller.goSheetHistory(1);
            }}
          >
            <Icon name="forward" size={15} />
          </button>
          <Show when={activeSheet()}>
            {(sheet) => (
              <button
                type="button"
                class="sheet-jump"
                title={sheet().name + ' · Find a sheet (Ctrl/⌘ K)'}
                aria-label="Find a sheet"
                aria-keyshortcuts="Control+k Meta+k"
                disabled={controller.busy() || hasDraft()}
                onClick={(event) => setSheetPicker(event.currentTarget)}
              >
                <span>{sheet().name}</span>
                <Icon name="search" size={14} />
              </button>
            )}
          </Show>
        </div>
        <Show when={controller.preparationStatus().total > 0}>
          <span class="page-preparation">
            <span>
              Prepared {controller.preparationStatus().completed} of{' '}
              {controller.preparationStatus().total} pages
              {controller.preparationStatus().failed > 0 &&
                ` · ${String(controller.preparationStatus().failed)} failed`}
            </span>
            <Show
              when={
                controller.preparationStatus().completed +
                  controller.preparationStatus().failed <
                  controller.preparationStatus().total ||
                controller.preparationStatus().running
              }
            >
              <button
                type="button"
                aria-label={
                  controller.preparationStatus().paused
                    ? 'Resume preparation'
                    : 'Pause preparation'
                }
                onClick={() => {
                  controller.setPreparationPaused(
                    !controller.preparationStatus().paused,
                  );
                }}
              >
                {controller.preparationStatus().paused ? 'Resume' : 'Pause'}
              </button>
            </Show>
          </span>
        </Show>
        <span class="drawing-hint">
          <span role="status">{planStatus().text}</span>
          {planStatus().text === undefined &&
            !quantities() &&
            view() !== '3d' &&
            toolHint()}
        </span>
        <span>
          <Show when={activeSheet()} fallback="No sheet open">
            {(sheet) => (
              <Show
                when={sheet().calibration && formatScale(sheet().calibration)}
                fallback={
                  <button
                    type="button"
                    style={{
                      'background-color': 'transparent',
                      border: 'none',
                      color: 'inherit',
                      'text-decoration': 'underline',
                    }}
                    disabled={hasDraft() || controller.busy()}
                    title={
                      hasDraft()
                        ? 'Finish your current drawing first'
                        : undefined
                    }
                    onClick={() => {
                      openScale(sheet());
                    }}
                  >
                    Scale not set · Set scale
                  </button>
                }
              >
                {(scale) => <>Scale: {scale()}</>}
              </Show>
            )}
          </Show>
        </span>
        <div class="selection-actions">
          <span class="muted">{controller.selection().length} selected</span>
          <Show when={controller.selection().length}>
            <button
              type="button"
              title="Duplicate selection"
              aria-label="Duplicate"
              disabled={
                controller.busy() || selectionDraft() || inspectorDraft()
              }
              onClick={() => {
                run(() => controller.copySelection());
              }}
            >
              <Icon name="duplicate" size={15} />
              Duplicate
            </button>
            <button
              type="button"
              class="danger"
              title="Delete selection"
              aria-label="Delete"
              disabled={
                controller.busy() || selectionDraft() || inspectorDraft()
              }
              onClick={() => {
                run(() => controller.deleteSelection());
              }}
            >
              <Icon name="delete" size={15} />
              Delete
            </button>
          </Show>
        </div>
      </footer>
      <Show when={sheetPicker()} keyed>
        {(opener) => (
          <SheetPicker
            controller={controller}
            disabled={controller.busy() || hasDraft()}
            opener={opener}
            reviewing={reviewing()}
            onError={setError}
            onClose={() => setSheetPicker(null)}
            onSelect={() => {
              changeView(view());
            }}
          />
        )}
      </Show>
      <Show when={scaleDialog()} keyed>
        {(target) => (
          <SheetScaleDialog
            sheet={target.sheet}
            expected={target.expected}
            controller={controller}
            onClose={() => setScaleDialog(null)}
            onMeasure={() => {
              setScaleDialog(null);
              controller.setActiveSheetId(target.sheet.id);
              if (view() === '3d') setView('plan');
              setTool('calibrate');
            }}
          />
        )}
      </Show>
      <Show when={sheetNamesDialog()} keyed>
        {(target) => (
          <SheetNamesDialog
            sheets={target.sheets}
            hosted={!!props.cloudMenu}
            expected={target.expected}
            controller={controller}
            onClose={() => setSheetNamesDialog(null)}
          />
        )}
      </Show>
      <Show when={setup()}>
        <WingmanSetup
          controller={controller}
          cloud={props.application?.cloud}
          opener={setupOpener}
          lastReply={() => wingman()?.lastReply()}
          onClose={() => setSetup(false)}
          onOpen={() => {
            setSetup(false);
            if (reviewing()) changeView('wingman');
            else pinPanel('wingman', true);
          }}
        />
      </Show>
      <Show when={projectAction()}>
        <ModalForm
          labelledBy="project-dialog-title"
          opener={projectOpener}
          busy={controller.busy()}
          onClose={() => setProjectAction(null)}
        >
          <h2 id="project-dialog-title">
            {projectAction() === 'create' ? 'Create project' : 'Rename project'}
          </h2>
          <form
            class="stack"
            onSubmit={(event) => {
              event.preventDefault();
              if (controller.busy() || !projectName().trim()) return;
              run(async () => {
                if (projectAction() === 'create')
                  await controller.createProject(projectName());
                else await controller.renameProject(projectName());
                setProjectAction(null);
              });
            }}
          >
            <label class="field">
              Project name
              <input
                value={projectName()}
                onInput={(event) => setProjectName(event.currentTarget.value)}
              />
            </label>
            <div class="button-row">
              <button
                class="primary"
                type="submit"
                disabled={!projectName().trim() || controller.busy()}
              >
                Save
              </button>
              <button
                type="button"
                disabled={controller.busy()}
                onClick={() => setProjectAction(null)}
              >
                Cancel
              </button>
            </div>
            <p role="status">{error() || controller.error()}</p>
          </form>
        </ModalForm>
      </Show>

      <Show when={updateOpen()}>
        <UpdateDialog
          opener={updateOpener}
          controller={controller}
          hasDraft={hasDraft()}
          onClose={() => setUpdateOpen(false)}
        />
      </Show>
      <Show when={handoff()}>
        {(document) => (
          <HandoffViewer
            document={document()}
            onClose={() => setHandoff(null)}
          />
        )}
      </Show>
    </div>
  );
}
