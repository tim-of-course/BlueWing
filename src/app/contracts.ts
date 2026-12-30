import type { Accessor } from 'solid-js';
import type { Observation } from './application';
import type { ImportedFileReader } from './files';
import type { PaperScale } from '../core/scale';
import type { TextPrefetch } from '../pdf/text-prefetch';
import type { PlanSnippet } from '../core/review';
import type {
  CalculationSnapshot,
  ConstructionSnapshot,
} from '../core/calculation-state';
import type { CommandCall } from '../core/types';
import type { Messaging } from './messaging';
import type { CliConnection } from './cli-guide';
import type { ViewBounds, WingmanPresentation } from './wingman-types';
import type { DrawingVisibility } from './visibility';
import type { CategoryFilter } from '../core/categories';
import type { PreparationStatus } from '../pdf/page-images';
import type { RasterLease } from '../pdf/raster';
import type {
  FinishPerformanceSpan,
  PerformanceData,
} from '../performance/recorder';
import type {
  AssemblyLibrary,
  Assignment,
  GeometryKind,
  Point,
  Project,
  Recipe,
  Sheet,
  Unit,
} from '../core/types';

export type DrawingTool =
  'select' | 'path' | 'area' | 'count' | 'calibrate' | 'annotations';
export interface WorkspaceContext {
  sheetId: string | null;
  selection: string[];
  activeGroupId: string | null;
  drawingGroupId: string | null;
  visibility: DrawingVisibility;
  categories?: CategoryFilter;
}
export interface WorkspaceController {
  takeoffSources(): Project[];
  projectForTakeoff(id: string): Project | null;
  constructionForTakeoff(id: string): ConstructionSnapshot | null;
  selectTakeoff(id: string): void;
  preparationStatus: Accessor<PreparationStatus>;
  setPreparationPaused(paused: boolean): void;
  recordSheetPaint(pageId: string): void;
  performanceSpan(name: string, data?: PerformanceData): FinishPerformanceSpan;
  performanceRecording: Accessor<boolean>;
  startPerformanceRecording(): Promise<void>;
  savePerformanceRecording(): Promise<void>;
  messaging: Messaging;
  cliConnection: Accessor<CliConnection | null>;
  lastCliContact: Accessor<number | null>;
  cliExecuting: Accessor<boolean>;
  setPresentation(presentation: WingmanPresentation | undefined): void;
  captureContext(): WorkspaceContext;
  restoreContext(context: WorkspaceContext): void;
  construction: Accessor<ConstructionSnapshot | null>;
  execute(call: CommandCall, expected?: Observation): Promise<unknown>;
  renderSnippet(id: string | PlanSnippet): Promise<string>;
  exportSnippet(id: string): Promise<void>;
  exportConstruction(
    format: 'csv' | 'json',
    schedule: 'pieces' | 'lengths' | 'materials',
  ): Promise<void>;
  project: Accessor<Project | null>;
  quantities: Accessor<CalculationSnapshot | null>;
  library: Accessor<AssemblyLibrary | null>;
  saveLibrarySizes(
    sizes: AssemblyLibrary['standardSizes'],
    expectedLibraryRevision: number,
  ): Promise<void>;
  refreshLibrary(): Promise<void>;
  addLibraryStarters(expectedLibraryRevision: number): Promise<void>;
  saveLibraryAssembly(
    assembly: Recipe,
    expectedLibraryRevision: number,
  ): Promise<void>;
  deleteLibraryAssembly(
    id: string,
    expectedLibraryRevision: number,
  ): Promise<void>;
  importAssembly(libraryId: string): Promise<string>;
  saveAssignment(assignment: Assignment, expected?: Observation): Promise<void>;
  exportPieces(): Promise<void>;
  activeSheetId: Accessor<string | null>;
  setActiveSheetId(id: string | null): void;
  canGoBack: Accessor<boolean>;
  canGoForward: Accessor<boolean>;
  goSheetHistory(direction: -1 | 1): void;
  selection: Accessor<string[]>;
  setSelection(ids: string[]): void;
  visibleGeometryIds: Accessor<ReadonlySet<string>>;
  visibleCategoryTags: Accessor<Record<string, string[]>>;
  categoryFilter: Accessor<CategoryFilter>;
  setCategoryFilter(filter: CategoryFilter): void;
  annotationsVisible: Accessor<boolean>;
  setAnnotationsVisible(visible: boolean): void;
  isSheetVisible(sheetId: string): boolean;
  setSheetVisible(sheetId: string, visible: boolean): void;
  isGroupVisible(groupId: string, sheetId: string): boolean;
  setGroupVisible(groupId: string, sheetId: string, visible: boolean): void;
  showGeometry(id: string, groupId: string): void;
  /**
   * Opens the sheet holding the most of `ids`, reveals them, selects the ones on
   * that sheet and requests a fit. Returns what was shown for status copy.
   */
  showGeometries(ids: string[], groupId?: string): ShownGeometries | null;
  /** Bumped by `showGeometries`; the plan canvas fits the selection on change. */
  fitSelectionRequest: Accessor<number>;
  activeGroupId: Accessor<string | null>;
  setActiveGroupId(id: string | null): void;
  drawingGroupId: Accessor<string | null>;
  setDrawingGroupId(id: string | null): void;
  busy: Accessor<boolean>;
  error: Accessor<string | null>;
  dismissError(): void;
  saved: Accessor<boolean>;
  canUndo: Accessor<boolean>;
  canRedo: Accessor<boolean>;
  native: boolean;
  observe(): Observation;
  setDraftPending(pending: boolean): void;
  createProject(name: string): Promise<void>;
  openProject(): Promise<void>;
  recentProjects: Accessor<{ path: string; name: string }[]>;
  openRecentProject(path: string): Promise<void>;
  /** Drop a deleted project from the recent list. */
  forgetProject(path: string): void;
  closeProject(): Promise<void>;
  renameProject(name: string): Promise<void>;
  importPdf(): Promise<void>;
  importPdfFiles(files: ImportedFileReader[]): Promise<void>;
  renameSheet(id: string, name: string, expected?: Observation): Promise<void>;
  pageNamingStatus(
    sheets: readonly Sheet[],
  ): ReturnType<TextPrefetch['status']>;
  duplicateSheet(id: string): Promise<void>;
  deleteSheet(id: string): Promise<void>;
  reorderSheets(ids: string[]): Promise<void>;
  undo(): Promise<void>;
  redo(): Promise<void>;
  addGeometry(
    kind: GeometryKind,
    points: Point[],
    name?: string,
    expected?: Observation,
  ): Promise<string>;
  updateGeometry(
    id: string,
    patch: { name?: string; points?: Point[] },
    expected?: Observation,
  ): Promise<void>;
  deleteSelection(): Promise<void>;
  copySelection(): Promise<void>;
  moveSelection(dx: number, dy: number, expected?: Observation): Promise<void>;
  setScale(
    sheetId: string,
    scale: PaperScale,
    expected?: Observation,
  ): Promise<void>;
  calibrate(
    sheetId: string,
    from: Point,
    to: Point,
    length: number,
    unit: Unit,
    expected?: Observation,
  ): Promise<void>;
  createGroup(name: string, color: string): Promise<string>;
  updateGroup(
    id: string,
    patch: { name?: string; color?: string },
    expected?: Observation,
  ): Promise<void>;
  deleteGroup(id: string): Promise<void>;
  duplicateGroup(id: string): Promise<string>;
  setMembership(groupId: string, geometryIds: string[]): Promise<void>;
  assignRecipe(groupId: string, recipeId: string): Promise<string>;
  updateAssignment(
    id: string,
    inputs: Record<string, number | boolean>,
    allowances: Record<string, { wastePercent: number; packageSize?: number }>,
    expected?: Observation,
  ): Promise<void>;
  deleteAssignment(id: string): Promise<void>;
  saveRecipe(recipe: Recipe, expected?: Observation): Promise<void>;
  deleteRecipe(id: string): Promise<void>;
  acquireSheet(
    sheet: Sheet,
    maxDimension?: number,
    signal?: AbortSignal,
  ): Promise<RasterLease>;
  previewSheet(sheet: Sheet, signal?: AbortSignal): Promise<Uint8Array>;
  yieldToFirstPage(sheet: Sheet, signal: AbortSignal): Promise<void>;
  cachedSheetPreview(sheet: Sheet): RasterLease | null;
  cachedSheetImage(sheet: Sheet, dimension?: number): RasterLease | null;
  renderSheet(
    sheet: Sheet,
    maxDimension?: number,
    signal?: AbortSignal,
  ): Promise<HTMLCanvasElement>;
  renderRegion(
    sheet: Sheet,
    bounds: ViewBounds,
    maxDimension: number,
    signal?: AbortSignal,
  ): Promise<HTMLCanvasElement>;
  exportQuantities(format: 'csv' | 'json'): Promise<void>;
  exportEstiMaker(): Promise<void>;
  installWebUpdate(manifestUrl: string): Promise<string>;
  activateWebUpdate(version: string): Promise<void>;
}

export type ShownGeometries = {
  sheetId: string;
  /** Items selected on `sheetId`. */
  shown: number;
  /** Existing items among the requested ids, across all sheets. */
  total: number;
  /** Distinct other sheets holding the remaining items. */
  otherSheets: number;
};
