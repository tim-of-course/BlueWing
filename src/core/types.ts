import type {
  ConstructionContext,
  ConstructionResult,
  Wall,
  Ceiling,
  ConstructionSource,
} from './construction-types';
import type { SheetAnnotation } from './annotations';
import type { ReviewData } from './review';
import type { quantityChanges } from './quantity-changes';
import type { MaterialTemplate } from './material-layout';

/** Coordinates are unzoomed PDF viewport units (72/in), origin top-left, +y down. */
export interface Point {
  x: number;
  y: number;
}
export type LengthUnit = 'ft' | 'in';
export type Unit = LengthUnit | 'ft2' | 'ea' | 'scalar';
export interface Quantity {
  value: number;
  unit: Unit;
}
export interface Calibration {
  feetPerUnit: number;
}
/** Presentation-only rigid transform in model feet/radians, about world Z. */
export interface Combined3dAlignment {
  offset: Point;
  rotation: number;
}
export interface Sheet {
  id: string;
  name: string;
  assetId: string;
  pageIndex: number;
  order?: number;
  width: number;
  height: number;
  rotation?: number;
  pdfToPage?: [number, number, number, number, number, number];
  calibration?: Calibration;
  combined3dAlignment?: Combined3dAlignment;
}
export type GeometryKind = 'path' | 'area' | 'count';
export interface Geometry {
  id: string;
  sheetId: string;
  name: string;
  kind: GeometryKind;
  points: Point[];
}
export interface Group {
  id: string;
  name: string;
  geometryIds: string[];
  color?: string;
}
export interface RecipeInput {
  name: string;
  type: 'number' | 'boolean';
  unit: Unit;
  default?: number | boolean;
  minimum?: number;
}
export interface OutputAllowance {
  wastePercent: number;
  packageSize?: number;
}
export interface LengthFormula {
  formula: string;
  unit: LengthUnit;
}
export interface RecipeOutput {
  id: string;
  name: string;
  materialId: string;
  unit: Unit;
  formula: string;
  allowance: OutputAllowance;
  /** Piece outputs use ea, with an integer quantity and positive lengths. */
  piece?: {
    role: string;
    cutLength: LengthFormula;
    stockLength?: LengthFormula;
  };
}
export type WallTemplate = Omit<
  Wall,
  | 'id'
  | 'geometryId'
  | 'levelId'
  | 'topProfile'
  | 'conditions'
  | keyof ConstructionSource
>;
export type CeilingTemplate = Omit<
  Ceiling,
  'id' | 'geometryId' | 'levelId' | keyof ConstructionSource
>;
export type MaterialOverrides<T> = {
  [K in keyof T]?: NonNullable<T[K]> extends readonly unknown[]
    ? T[K]
    : NonNullable<T[K]> extends object
      ? MaterialOverrides<NonNullable<T[K]>>
      : T[K] | null;
};
export type WallOverrides = MaterialOverrides<
  Omit<Wall, 'id' | 'geometryId' | keyof ConstructionSource>
>;
export type CeilingOverrides = MaterialOverrides<
  Omit<Ceiling, 'id' | 'geometryId' | keyof ConstructionSource>
>;
export type LayoutOverrides = MaterialOverrides<
  Omit<MaterialTemplate, 'kind'> & { levelId?: string }
>;

export interface Recipe {
  id: string;
  name: string;
  category?: string;
  description?: string;
  reference?: string;
  librarySource?: { id: string; name: string };
  geometryKinds: GeometryKind[];
  inputs: RecipeInput[];
  outputs: RecipeOutput[];
  /** Systems have components and no direct outputs. Nested systems are unsupported. */
  components?: AssemblyComponent[];
  /** Typed material generator. Applications resolve these defaults on every calculation. */
  wallTemplate?: WallTemplate;
  ceilingTemplate?: CeilingTemplate;
  materialTemplate?: MaterialTemplate;
}
export interface AssemblyComponent {
  /** Stable identity within the system, independent of the snapshot's recipe id. */
  id: string;
  assembly: Recipe;
  /** Component input name -> shared system input name. Unbound inputs use defaults. */
  bindings: Record<string, string>;
}
/** Assemblies extend the existing project recipe records without duplicating calculations. */
export type Assembly = Recipe;
import type { OrderCoverage } from './face-ordering';
import type { StandardSizes } from './standard-sizes';
export interface AssemblyLibrary {
  version: 5;
  standardSizes: StandardSizes;
  revision: number;
  assemblies: Record<string, Assembly>;
}
export interface Assignment {
  direction?: 'add' | 'deduct';
  id: string;
  groupId: string;
  recipeId: string;
  inputs: Record<string, number | boolean>;
  allowances: Record<
    string,
    { wastePercent?: number; packageSize?: number | null }
  >;
  geometryInputs?: Record<string, Record<string, number | boolean>>;
  wallOverrides?: WallOverrides;
  ceilingOverrides?: CeilingOverrides;
  materialOverrides?: LayoutOverrides;
  geometryDetails?: Record<
    string,
    {
      id?: string;
      wall?: WallOverrides;
      ceiling?: CeilingOverrides;
      material?: LayoutOverrides;
    }
  >;
}
export interface Takeoff {
  id: string;
  name: string;
  kind: 'main' | 'phase' | 'change-order';
  mainTakeoffId?: string;
  owned: Record<string, string[]>;
  construction?: ConstructionContext;
  review?: ReviewData;
  copies?: {
    sourceTakeoffId: string;
    sourceRevision: number;
    ids: Record<string, string>;
  }[];
}
export interface Project {
  annotations: Record<string, SheetAnnotation>;
  formatVersion: 10;
  allowSpecialOrderStuds: boolean;
  standardSizes: StandardSizes;
  takeoffs: Record<string, Takeoff>;
  /** Derived view context; never written by the session. */
  takeoffId?: string;
  /** Project-only category names and their display colors. */
  categoryColors?: Record<string, string>;
  notes?: string;
  id: string;
  name: string;
  revision: number;
  sheets: Record<string, Sheet>;
  geometries: Record<string, Geometry>;
  groups: Record<string, Group>;
  recipes: Record<string, Recipe>;
  assignments: Record<string, Assignment>;
  construction?: ConstructionContext;
  review?: ReviewData;
}
export interface Measurement {
  length?: Quantity;
  area?: Quantity;
  perimeter?: Quantity;
  count?: Quantity;
  diagnostic?: string;
}
export interface CalculationSource {
  outputId?: string;
  assignmentId?: string;
  groupId?: string;
  recipeId?: string;
  direction?: 'add' | 'deduct';
  pieceId?: string;
  surfaceId?: string;
  pieceRole?: string;
  geometryId: string;
  inputs: Record<string, number | boolean>;
  value: number | null;
  diagnostic?: string;
  cutLength?: Quantity;
  stockLength?: Quantity;
}
export interface CalculationOutput extends OrderCoverage {
  specialOrder?: true;
  groupRequirements?: { groupId: string; amount: number }[];
  /** Semantic formula/purchase bucket identity; independent of public output indexes. */
  quantityKey?: string;
  direction?: 'add' | 'deduct';
  /** Formula estimates have no invented material geometry. */
  modeling: 'modeled' | 'estimate' | 'unresolved';
  groupId: string;
  assignmentId: string;
  recipeId: string;
  outputId: string;
  materialId: string;
  name: string;
  unit: Unit;
  sources: CalculationSource[];
  role?: string;
  cutLength?: Quantity;
  stockLength?: Quantity;
  grossArea?: number;
  openingArea?: number;
  baseAmount: number;
  /** Takeoff-wide stock order. baseAmount remains the installed piece count. */
  packedCount?: number;
  category?: string;
  packageSize?: number;
  purchasedLength?: Quantity;
  installedByAssignment?: {
    assignmentId: string;
    groupId: string;
    recipeId: string;
    pieceCount: number;
    cutLength: Quantity;
  }[];
  wastePercent: number;
  wasteAmount: number;
  adjustedAmount: number;
  packageCount: number | null;
  purchasedAmount: number;
  complete: boolean;
  diagnostics: string[];
}
export interface QuantityTotal {
  specialOrder?: true;
  orderDetail?: string;
  packageSize?: number;
  wastePercent?: number;
  category?: string;
  purchasedLength?: Quantity;
  additions: number;
  deductions: number;
  cutLength?: Quantity;
  stockLength?: Quantity;
  materialId: string;
  unit: Unit;
  amount: number;
  complete: boolean;
}
export interface UncoveredGeometry {
  geometryId: string;
  sheetId: string;
  kind: GeometryKind;
  /** A group to reveal when navigating to this source. */
  groupId?: string;
}
interface CoverageList<T> {
  count: number;
  items: T[];
}
export interface SourceCoverage {
  ungroupedGeometry: CoverageList<UncoveredGeometry>;
  geometryInUnassignedGroups: CoverageList<UncoveredGeometry>;
  geometryWithIncompatibleRecipes: CoverageList<UncoveredGeometry>;
  geometryWithoutOutputOrDiagnostic: CoverageList<UncoveredGeometry>;
  assignmentsWithEmptyGroups: CoverageList<{
    assignmentId: string;
    groupId: string;
    recipeId: string;
  }>;
}
export interface CalculationResult {
  context?: {
    projectId: string;
    takeoffId: string;
    name: string;
    kind: Takeoff['kind'];
  };
  model: ConstructionResult;
  sourceCoverage: SourceCoverage;
  coverage: {
    modeledOutputs: number;
    estimateOutputs: number;
    complete: boolean;
  };
  outputs: CalculationOutput[];
  totals: QuantityTotal[];
  complete: boolean;
}
/** A branch checkpoint to save, or null to delete it. */
export interface BranchWrite {
  name: string;
  checkpoint: object | null;
}
export interface PersistencePort {
  /** Opt in only for save implementations that read immutable session records. */
  readonly acceptsFrozenProjects?: boolean;
  /** Branch writes, when present, commit in the same transaction. */
  save(
    previousProject: Project,
    nextProject: Project,
    branches?: BranchWrite[],
  ): Promise<void>;
  /** Saves branch checkpoints without changing the project revision. */
  saveBranches?(writes: BranchWrite[]): Promise<void>;
}
export interface BranchInfo {
  name: string;
  revision: number;
  baseRevision: number;
  liveRevision: number;
  edits: number;
  unsavedEdits: number;
  takeoffId?: string;
  problem?: string;
}
export interface CommandCall {
  takeoffId?: string;
  name: string;
  payload?: unknown;
}
export interface CommandRequest extends CommandCall {
  projectId: string;
  expectedRevision: number;
  origin?: string;
  /** Set by the host when several authenticated editors share a history. */
  historyActor?: string;
  /** Run on this agent branch instead of the live project. */
  branch?: string;
}
export interface CommandResult {
  project: Project;
  data: unknown;
  changed: boolean;
  preview: boolean;
  previewStatus?: {
    calculationComplete: boolean;
    constructionComplete: boolean;
    diagnostics: (
      | ConstructionResult['diagnostics'][number]
      | { assignmentId: string; outputId: string; message: string }
    )[];
  };
  quantityChanges?: ReturnType<typeof quantityChanges>;
  /** A stale request merged with the edits saved after this revision. */
  mergedFromRevision?: number;
  branch?: BranchInfo;
}
