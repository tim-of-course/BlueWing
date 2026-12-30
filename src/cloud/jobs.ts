import type { Survey } from './survey';
import type { Project, Geometry, Sheet, CommandCall } from '../core/types';
import type { Changes } from '../core/session';
import type { DeltaVersion, WireChange } from './ownership-delta';
import type { SheetAnnotation } from '../core/annotations';
import type { Probe } from '../pdf/vector-lines';
import type { ViewPreset } from '../three/scene';
import {
  categoryColor,
  matchesCategories,
  geometryCategories,
  geometryMatchesCategories,
} from '../core/categories';
import { deductionGeometryIds } from '../core/takeoffs';

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface LayerOptions {
  sheetId: string;
  showSheetAnnotations?: boolean;
  categories?: (string | null)[];
  mode?: 'plan' | 'combined' | 'takeoff';
  highlightIds?: string[];
}
export interface Overlay {
  geometries: Geometry[];
  highlights: Geometry[];
  colors: Record<string, string[]>;
  deductions: string[];
  annotations: SheetAnnotation[];
}
/** Build category membership once for all requested regions of one takeoff.
 * Keep a whole path if its box overlaps the padded clip. This also preserves
 * the fill of an area that completely surrounds a small crop. */
export function overlayReader(project: Project) {
  const tags = geometryCategories(project);
  const deductions = new Set(deductionGeometryIds(project));
  const all = Object.values(project.geometries);
  const annotations = Object.values(project.annotations);
  return (options: LayerOptions, bounds?: Box, dimension?: number): Overlay => {
    const ids = new Set(options.highlightIds);
    const result: Overlay = {
      geometries: [],
      highlights: [],
      colors: {},
      deductions: [],
      annotations: options.showSheetAnnotations
        ? annotations.filter((a) => a.sheetId === options.sheetId)
        : [],
    };
    const unitsPerPixel =
      bounds && dimension
        ? Math.max(bounds.width, bounds.height) / dimension
        : 0;
    for (const geometry of all) {
      const { id, sheetId, points } = geometry;
      if (
        sheetId !== options.sheetId ||
        (options.mode === 'plan' && !ids.has(id))
      )
        continue;
      const names = tags[id] ?? [];
      if (!geometryMatchesCategories(names, options.categories)) continue;
      // Highlights have a shadow and count markers add a ring per category.
      // Keep enough margin that rounding or antialiasing cannot cut one off.
      if (bounds && unitsPerPixel) {
        const pad = Math.max(40, 12 + names.length * 4) * unitsPerPixel;
        if (
          points.every((p) => p.x < bounds.x - pad) ||
          points.every((p) => p.x > bounds.x + bounds.width + pad) ||
          points.every((p) => p.y < bounds.y - pad) ||
          points.every((p) => p.y > bounds.y + bounds.height + pad)
        )
          continue;
      }
      if (options.mode !== 'plan') {
        result.geometries.push(geometry);
        result.colors[id] = names
          .filter((name) => matchesCategories(name, options.categories))
          .map((name) => categoryColor(project, name));
      }
      if (ids.has(id)) result.highlights.push(geometry);
      if (deductions.has(id)) result.deductions.push(id);
    }
    return result;
  };
}
export function scene(project: Project, options: LayerOptions) {
  return overlayReader(project)(options);
}
export interface SheetTask {
  kind: 'image' | 'text' | 'lines';
  probe?: Probe;
  needle?: string;
  titleBlock?: boolean;
  includeText?: boolean;
  sheet: Sheet;
  bounds: Box;
  dimension: number;
  jpegQuality?: number;
  maxImageBytes?: number;
  mode: 'plan' | 'combined' | 'takeoff';
  overlay?: Overlay;
  survey?: Survey;
}
export interface ConstructionOptions {
  width: number;
  height: number;
  preset: ViewPreset;
  zoom?: number;
  yaw?: number;
  pitch?: number;
  sheetIds?: string[];
  geometryIds?: string[];
  focusIds?: string[];
  selectedPieceId?: string;
  role?: string;
  materialId?: string;
  alignment?: 'none' | 'saved';
  displayMode?: 'framing' | 'solid';
}
export interface ModelTask {
  kind: 'calculate';
  project: Project;
  takeoffId: string;
  command: CommandCall;
  offset: number;
  limit: number;
  filter?: Record<string, string>;
  detail?: { index: number; field: string };
  render?: ConstructionOptions;
  impact?: Changes;
  /** The room's name for this exact project, for a cloud renderer to keep. */
  model?: string;
}
export type ComputeTask = SheetTask | ModelTask;
export interface Job {
  projectId: string;
  workId?: string;
  /** Position in an ordered set, independent of this page's reusable text. */
  searchPage?: { offset: number; total: number };
  inspection?: Record<string, unknown>;
  revision: number;
  takeoffId: string;
  task: ComputeTask;
}
/** Helpers retain pinned snapshots. A missing or evicted base must trigger
 * a new snapshot of the same revision before attempting a calculation. */
export interface ModelBase {
  workId: string;
  revision: number;
  compact?: DeltaVersion;
}
export interface ModelUpdate extends Omit<Job, 'task'> {
  task: Omit<ModelTask, 'project'>;
  from: ModelBase;
  changes: WireChange[];
  /** The project is on the project server, and calculations take longer. */
  large?: true;
}
export interface DeviceRequest {
  kind: 'compute';
  jobId: string;
  fingerprint: string;
  /** Up to seven more text pages on the same pinned head. Only sent to a
   * helper advertising support. Old helpers and single jobs need no changes. */
  job: Job & { additionalPages?: SheetTask[] };
}
export interface UpdateRequest extends Omit<DeviceRequest, 'kind' | 'job'> {
  kind: 'update';
  job: ModelUpdate;
}
export interface ReuseRequest {
  kind: 'model';
  jobId: string;
  fingerprint: string;
  job: Omit<ModelUpdate, 'from' | 'changes'>;
}
/** Ask a device for the exact revision of a large project before it is needed. */
export interface PullRequest {
  kind: 'pull';
  workId: string;
  revision: number;
}
/** An estimate whose project the renderer already has, or can step to. The
 * model names one exact saved state, so it can never match anything else. */
export type ModelReference = ReuseRequest['job'] & {
  model: string;
  from?: ModelSteps;
};
export interface NamedModel {
  model: string;
  revision: number;
}
/** How a renderer reaches a saved state from one it may still hold. */
export interface ModelSteps {
  /** The named state's own revision. */
  revision: number;
  /** Earlier states of this project or draft, newest first. */
  held: NamedModel[];
  /** Saved edits after the oldest of them. */
  changes: WireChange[];
}
export function reuseModel(
  request: ReuseRequest,
  project: Project,
): DeviceRequest {
  const { job } = request;
  if (project.id !== job.projectId || project.revision !== job.revision)
    throw new Error('Wrong device snapshot');
  return {
    ...request,
    kind: 'compute',
    job: { ...job, task: { ...job.task, project } },
  };
}
export function frame(
  bounds: Box,
  dimension: number,
  resize?: { sx: number; sy: number; left?: number; top?: number },
) {
  const scale = dimension / Math.max(bounds.width, bounds.height);
  const { sx = 1, sy = 1, left = 0, top = 0 } = resize ?? {};
  return {
    bounds,
    width: Math.ceil(bounds.width * scale) * sx,
    height: Math.ceil(bounds.height * scale) * sy,
    pageToPixel: [
      scale * sx,
      0,
      0,
      scale * sy,
      (left - bounds.x * scale) * sx,
      (top - bounds.y * scale) * sy,
    ],
    pixelToPage: [
      1 / (scale * sx),
      0,
      0,
      1 / (scale * sy),
      bounds.x - left / scale,
      bounds.y - top / scale,
    ],
  };
}
