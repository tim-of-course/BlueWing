import type { ConstructionContext, Opening } from './construction-types';
import type { ReviewData } from './review';
import type {
  Assignment,
  AssemblyComponent,
  Geometry,
  Group,
  Project,
  Recipe,
  Takeoff,
} from './types';

// Finding the records that an edit can affect depends on knowing every field
// that can name another record, so every field is listed here. An unlisted one
// does not compile, and an edit that meets one is checked on the whole project.

/** `link` names another record, which affected.ts follows. `keys` has IDs or
 * names for its keys. `free` has values without fields of their own. */
type Role = 'data' | 'link' | 'keys' | 'free';
type Fields<Name extends string> = Record<Name, Role>;
/** Every field name inside a value. */
type Names<T> = T extends readonly (infer Item)[]
  ? Names<Item>
  : T extends object
    ? string extends keyof T
      ? Names<T[string]>
      : (keyof T & string) | Inside<T>
    : never;
type Inside<T> = T extends unknown
  ? { [K in keyof T]-?: Names<T[K]> }[keyof T]
  : never;

/** The records of an edit, by collection. */
export const recordFields = {
  geometries: {
    id: 'data',
    sheetId: 'link',
    name: 'data',
    kind: 'data',
    points: 'data',
  } satisfies Fields<keyof Geometry>,
  groups: {
    id: 'data',
    name: 'data',
    geometryIds: 'link',
    color: 'data',
  } satisfies Fields<keyof Group>,
  recipes: {
    id: 'data',
    name: 'data',
    category: 'data',
    description: 'data',
    reference: 'data',
    librarySource: 'data',
    geometryKinds: 'data',
    inputs: 'data',
    outputs: 'data',
    components: 'data',
    wallTemplate: 'data',
    ceilingTemplate: 'data',
    materialTemplate: 'data',
  } satisfies Fields<keyof Recipe>,
  assignments: {
    direction: 'data',
    id: 'data',
    groupId: 'link',
    recipeId: 'link',
    inputs: 'free',
    allowances: 'keys',
    geometryInputs: 'free',
    wallOverrides: 'data',
    ceilingOverrides: 'data',
    materialOverrides: 'data',
    geometryDetails: 'keys',
  } satisfies Fields<keyof Assignment>,
  openings: {
    id: 'data',
    wallId: 'link',
    distance: 'data',
    width: 'data',
    sill: 'data',
    height: 'data',
    jambCount: 'data',
    jamb: 'data',
    sillMember: 'data',
    headerId: 'link',
    jambOffsets: 'data',
  } satisfies Fields<keyof Opening>,
};

type Nested =
  | Inside<Geometry | Group | Omit<Recipe, 'components'> | Assignment | Opening>
  // A system repeats the fields of an assembly inside its components.
  | keyof AssemblyComponent
  | keyof Recipe;
/** The fields inside those of a record. */
const nestedFields: Fields<Nested> = {
  allowance: 'data',
  along: 'data',
  assembly: 'data',
  backing: 'data',
  baseElevation: 'data',
  battProduct: 'data',
  bindings: 'free',
  board: 'data',
  bottomAllowance: 'data',
  category: 'data',
  ceiling: 'data',
  ceilingTemplate: 'data',
  components: 'data',
  conditions: 'data',
  count: 'data',
  crossTee2: 'data',
  crossTee4: 'data',
  cutLength: 'data',
  default: 'data',
  depth: 'data',
  description: 'data',
  distance: 'data',
  elevation: 'data',
  enabled: 'data',
  endElevation: 'data',
  endExtension: 'data',
  face: 'data',
  faceOffset: 'data',
  finishes: 'data',
  formula: 'data',
  geometryKinds: 'data',
  grid: 'data',
  hangDirection: 'data',
  height: 'data',
  id: 'data',
  inputs: 'data',
  kickers: 'data',
  kind: 'data',
  layers: 'data',
  length: 'data',
  levelId: 'link',
  librarySource: 'data',
  main: 'data',
  material: 'data',
  materialId: 'data',
  materialTemplate: 'data',
  member: 'data',
  memberOffsets: 'data',
  minimum: 'data',
  mode: 'data',
  name: 'data',
  offset: 'data',
  openings: 'data',
  origin: 'data',
  outputs: 'data',
  ownerWallId: 'link',
  packageSize: 'data',
  piece: 'data',
  points: 'data',
  reference: 'data',
  role: 'data',
  rotation: 'data',
  sectionRotation: 'data',
  sill: 'data',
  spacing: 'data',
  startExtension: 'data',
  startHeight: 'data',
  stockLength: 'data',
  stud: 'data',
  studOffset: 'data',
  studSpacing: 'data',
  system: 'data',
  thickness: 'data',
  topAllowance: 'data',
  topProfile: 'data',
  track: 'data',
  type: 'data',
  unit: 'data',
  verticalOffset: 'data',
  wall: 'data',
  wallAngle: 'data',
  wallTemplate: 'data',
  wastePercent: 'data',
  width: 'data',
  x: 'data',
  y: 'data',
};

type Context = keyof ConstructionContext | keyof ReviewData;
/** What holds the records. sliceProject keeps or narrows each of these. */
const holderFields: Record<keyof Project | keyof Takeoff | Context, true> = {
  formatVersion: true,
  id: true,
  name: true,
  revision: true,
  takeoffId: true,
  kind: true,
  mainTakeoffId: true,
  takeoffs: true,
  owned: true,
  copies: true,
  sheets: true,
  annotations: true,
  geometries: true,
  groups: true,
  recipes: true,
  assignments: true,
  construction: true,
  openings: true,
  headers: true,
  levels: true,
  placements: true,
  review: true,
  snippets: true,
  marks: true,
  allowSpecialOrderStuds: true,
  standardSizes: true,
  categoryColors: true,
  notes: true,
};

/** The commands that touchedByCalls understands, and their fields. */
export const commandFields: Record<string, Record<string, Role>> = {
  'geometry.put': recordFields.geometries,
  'geometry.move': { ids: 'link', dx: 'data', dy: 'data' },
  'geometry.delete': { id: 'data' },
  'group.put': recordFields.groups,
  'group.members': { id: 'data', geometryIds: 'link' },
  'group.updateMembers': { id: 'data', add: 'link', remove: 'link' },
  'group.delete': { id: 'data' },
  'recipe.put': recordFields.recipes,
  'recipe.delete': { id: 'data' },
  'assembly.put': recordFields.recipes,
  'assembly.delete': { id: 'data' },
  'assignment.put': recordFields.assignments,
  'assignment.delete': { id: 'data' },
  'opening.put': recordFields.openings,
  'opening.delete': { id: 'data' },
};

const isObject = (value: unknown): value is object =>
  typeof value === 'object' && value !== null;
/** Whether every field of a value is listed. */
export function knownFields(
  value: unknown,
  fields: Record<string, Role> = nestedFields,
): boolean {
  if (!isObject(value)) return true;
  if (Array.isArray(value)) return value.every((one) => knownFields(one));
  return Object.entries(value).every(([key, item]) => {
    if (!Object.hasOwn(fields, key)) return false;
    if (!isObject(item) || Array.isArray(item)) return knownFields(item);
    if (fields[key] === 'free') return true;
    return fields[key] === 'keys'
      ? Object.values(item).every((one) => knownFields(one))
      : knownFields(item);
  });
}
/** Whether a project, takeoff or its context has only listed fields. */
export const knownHolder = (value: object = {}) =>
  Object.keys(value).every((key) => Object.hasOwn(holderFields, key));
