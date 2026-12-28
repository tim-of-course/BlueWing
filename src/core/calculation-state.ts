import { calculateProject } from './calculations';
import type { CalculationResult, CommandCall, Project } from './types';

type Immutable<T> = T extends object
  ? { readonly [K in keyof T]: Immutable<T[K]> }
  : T;

/** Shared within a session. Command results remain independently mutable copies. */
export type CalculationSnapshot = Immutable<CalculationResult>;
export type ConstructionSnapshot = CalculationSnapshot['model'];

export function freeze<T>(value: T): Immutable<T> {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value as Immutable<T>;
}

export function calculateSnapshot(project: Project): CalculationSnapshot {
  return freeze(calculateProject(project));
}

/** Equal values in the same key order, which decides the order of results. */
function identical(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = Object.entries(a);
  const right = Object.entries(b);
  return (
    left.length === right.length &&
    left.every(([key, value], index) => {
      const other = right[index];
      return key === other?.[0] && identical(value, other[1]);
    })
  );
}

/** Whether two projects must calculate alike. Only the revision may differ. */
export function sameCalculationInput(a: Project, b: Project): boolean {
  return identical({ ...a, revision: 0 }, { ...b, revision: 0 });
}

function sameExcept(
  previous: object | undefined,
  next: object,
  presentationFields: readonly string[],
): boolean {
  if (!previous) return false;
  const inputs = (record: object) =>
    Object.fromEntries(
      Object.entries(record).filter(
        ([key]) => !presentationFields.includes(key),
      ),
    );
  return JSON.stringify(inputs(previous)) === JSON.stringify(inputs(next));
}

/** Called before a mutation, against its current draft. New commands invalidate
 * by default. Compare only the replaced record, never the whole project.
 * Keep recipe/output names conservative: some are part of calculated labels.
 */
export function changesCalculation(
  project: Project,
  call: CommandCall,
  earlierInputChange: boolean,
): boolean {
  const payload = (call.payload ?? {}) as Record<string, unknown>;
  const id = payload.id as string;
  switch (call.name) {
    case 'annotation.add':
    case 'annotation.update':
    case 'annotation.delete':
    case 'notes.write':
    case 'project.rename':
    case 'project.category.put':
    case 'sheet.naming.apply':
    case 'snippet.put':
    case 'snippet.delete':
    case 'review.mark':
    case 'construction.alignment.put':
    case 'construction.alignment.delete':
    case 'construction.alignment.match':
      return false;
    case 'sheet.put':
      // A valid project cannot already measure work on a new sheet. A batch
      // that changed other inputs might have interim forward references.
      if (!earlierInputChange && !Object.hasOwn(project.sheets, id))
        return false;
      return !sameExcept(project.sheets[id], payload, [
        'name',
        'order',
        'combined3dAlignment',
      ]);
    case 'geometry.put':
      return !sameExcept(project.geometries[id], payload, ['name']);
    case 'group.put':
      return !sameExcept(project.groups[id], payload, ['name', 'color']);
    case 'recipe.put':
    case 'assembly.put':
      return !sameExcept(project.recipes[id], payload, []);
    default:
      return true;
  }
}
