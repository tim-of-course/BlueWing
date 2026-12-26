import type { Project, Geometry, Sheet, CommandCall } from '../core/types';
import type { SheetAnnotation } from '../core/annotations';
import type { Probe } from '../pdf/vector-lines';
import type { ViewPreset } from '../three/scene';
import {
  categoryPaintColors,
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
// Strip unrelated plan records before shipping a scene to a render process.
export function scene(project: Project, options: LayerOptions): Overlay {
  const tags = geometryCategories(project);
  const visible = Object.values(project.geometries).filter(
    (g) =>
      g.sheetId === options.sheetId &&
      geometryMatchesCategories(tags[g.id] ?? [], options.categories),
  );
  const ids = new Set(options.highlightIds);
  const geometries = options.mode === 'plan' ? [] : visible;
  const colors = categoryPaintColors(project, options.categories);
  const included = new Set(visible.map((g) => g.id));
  return {
    geometries,
    highlights: visible.filter((g) => ids.has(g.id)),
    colors: Object.fromEntries(
      geometries.map((g) => [g.id, colors[g.id] ?? []]),
    ),
    deductions: deductionGeometryIds(project).filter((key) =>
      included.has(key),
    ),
    annotations: options.showSheetAnnotations
      ? Object.values(project.annotations).filter(
          (a) => a.sheetId === options.sheetId,
        )
      : [],
  };
}
export interface SheetTask {
  kind: 'image' | 'text' | 'lines';
  probe?: Probe;
  needle?: string;
  titleBlock?: boolean;
  sheet: Sheet;
  bounds: Box;
  dimension: number;
  mode: 'plan' | 'combined' | 'takeoff';
  overlay?: Overlay;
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
}
export type ComputeTask = SheetTask | ModelTask;
export interface Job {
  projectId: string;
  revision: number;
  takeoffId: string;
  task: ComputeTask;
}
export interface DeviceRequest {
  kind: 'compute';
  jobId: string;
  fingerprint: string;
  job: Job;
}
export function frame(bounds: Box, dimension: number) {
  const scale = dimension / Math.max(bounds.width, bounds.height);
  return {
    bounds,
    width: Math.ceil(bounds.width * scale),
    height: Math.ceil(bounds.height * scale),
    pageToPixel: [scale, 0, 0, scale, -bounds.x * scale, -bounds.y * scale],
    pixelToPage: [1 / scale, 0, 0, 1 / scale, bounds.x, bounds.y],
  };
}
