import {
  emptyConstructionContext,
  resolveConstruction,
} from './applied-assemblies';
import type { CommandCall, Project, Takeoff } from './types';
import type { CommandDefinition } from './commands';
import { newId } from './geometry';
import { sameValue } from './merge';
import type { WallCondition } from './construction-types';

export const ownedCollections = [
  'geometries',
  'groups',
  'recipes',
  'assignments',
] as const;
export function required<T>(value: T | undefined): T {
  if (value === undefined)
    throw new Error('Required takeoff record is missing');
  return value;
}
export const mainId = (project: Project) =>
  required(Object.values(project.takeoffs).find((t) => t.kind === 'main')).id;
export const takeoffContext = (project: Project) =>
  requireTakeoff(project, project.takeoffId ?? mainId(project));
/** Styling is independent of category/group colors and of quantity arithmetic. */
export function deductionGeometryIds(project: Project): string[] {
  return [
    ...new Set(
      Object.values(project.assignments)
        .filter((assignment) => assignment.direction === 'deduct')
        .flatMap(
          (assignment) => project.groups[assignment.groupId]?.geometryIds ?? [],
        ),
    ),
  ];
}
export function requireTakeoff(project: Project, id: string): Takeoff {
  const entry = Object.hasOwn(project.takeoffs, id) && project.takeoffs[id];
  if (!entry) throw new Error(`Unknown takeoff ${id}`);
  return entry;
}
function collectionOwners(
  project: Project,
  collection: (typeof ownedCollections)[number],
): Map<string, string> {
  const owners = new Map<string, string>();
  for (const takeoff of Object.values(project.takeoffs)) {
    for (const key of takeoff.owned[collection] ?? []) {
      if (!owners.has(key)) owners.set(key, takeoff.id);
    }
  }
  return owners;
}
/** Whether a takeoff owns a record. The first to list one is its owner, and
 * Main owns what nobody lists. */
export function ownership(
  project: Project,
  collection: (typeof ownedCollections)[number],
  id: string,
): (key: string) => boolean {
  const main = id === mainId(project);
  const own = new Set(project.takeoffs[id]?.owned[collection]);
  const others = new Set<string>();
  let earlier = true;
  for (const takeoff of Object.values(project.takeoffs)) {
    if (takeoff.id === id) earlier = false;
    else if (main || earlier)
      for (const key of takeoff.owned[collection] ?? [])
        if (earlier || !own.has(key)) others.add(key);
  }
  return (key) => (main || own.has(key)) && !others.has(key);
}
/** Plain-data view, shared by UI, CLI, calculations and renderers. Source sheets stay shared. */
export function takeoffProject(
  project: Project,
  id = project.takeoffId ?? mainId(project),
  shareMainMaps = false,
): Project {
  const takeoff = requireTakeoff(project, id);
  if (project.takeoffId === id) return project;
  const view = {
    ...project,
    takeoffId: id,
  };
  // A sole Main owns even unlisted records. Only read-only consumers and
  // drafts that already own their write set may share the collection maps.
  if (
    shareMainMaps &&
    takeoff.kind === 'main' &&
    Object.keys(project.takeoffs).length === 1
  )
    return view;
  const fallbackOwner = mainId(project);
  for (const collection of ownedCollections) {
    // Only Main can contain unlisted records. Skip the project scan for
    // empty phases, and copy Main directly when nobody lists any records.
    const listed = Object.values(project.takeoffs).some(
      (other) =>
        (id === fallbackOwner || other === takeoff) &&
        other.owned[collection]?.length,
    );
    const records: Record<string, unknown> = project[collection];
    if (!listed) {
      Object.assign(view, {
        [collection]: id === fallbackOwner ? { ...records } : {},
      });
      continue;
    }
    const owns = ownership(project, collection, id);
    // Every edit does this on every record, so make no pair for each.
    const own: Record<string, unknown> = {};
    for (const key of Object.keys(records))
      if (owns(key)) own[key] = records[key];
    Object.assign(view, { [collection]: own });
  }
  if (takeoff.kind !== 'main') {
    delete view.construction;
    delete view.review;
    if (takeoff.construction)
      view.construction = structuredClone(takeoff.construction);
    if (takeoff.review) view.review = structuredClone(takeoff.review);
  }
  return view;
}
/** A draft that a command on one takeoff can edit in place. It shares the other
 * takeoffs' records with a frozen project, where a stray write throws. So are
 * the takeoff's own in the collections that the command only replaces. */
export function takeoffDraft(
  project: Project,
  id = mainId(project),
  shared: readonly (typeof ownedCollections)[number][] = [],
): Project {
  const view = takeoffProject(project, id);
  const main = id === mainId(project);
  // Copy records are long, and no command on one takeoff writes them.
  const { copies, ...takeoff } = requireTakeoff(project, id);
  const draft = structuredClone({
    ...view,
    takeoffs: {},
    ...Object.fromEntries(shared.map((key) => [key, {}])),
  });
  delete draft.takeoffId;
  // A phase view has its own construction and review in place of Main's.
  if (!main) {
    delete draft.construction;
    delete draft.review;
    if (project.construction) draft.construction = project.construction;
    if (project.review) draft.review = project.review;
  }
  for (const key of ownedCollections)
    Object.assign(draft, { [key]: { ...project[key], ...draft[key] } });
  draft.takeoffs = {
    ...project.takeoffs,
    [id]: { ...structuredClone(takeoff), ...(copies ? { copies } : {}) },
  };
  return draft;
}
const separate = new Set<string>([
  ...ownedCollections,
  'takeoffs',
  'construction',
  'review',
  'name',
  'notes',
]);
/** Takeoffs that can differ from an accepted project. Its records are frozen,
 * so the same object is the same content. Undefined means any of them can. An
 * added or deleted record also counts as Main's, unless `ownersOnly` is set. */
export function changedTakeoffs(
  project: Project,
  accepted: Project,
  ownersOnly = false,
) {
  const differs = (key: string) =>
    !sameValue(Reflect.get(project, key), Reflect.get(accepted, key));
  const main = mainId(accepted);
  const ids = Object.keys(project.takeoffs);
  if (
    ids.length !== Object.keys(accepted.takeoffs).length ||
    ids.some(
      (id) =>
        !Object.hasOwn(accepted.takeoffs, id) ||
        accepted.takeoffs[id]?.kind !== project.takeoffs[id]?.kind,
    ) ||
    [...new Set([...Object.keys(project), ...Object.keys(accepted)])].some(
      (key) => !separate.has(key) && differs(key),
    )
  )
    return;
  const changed = new Set<string>();
  if (differs('construction') || differs('review')) changed.add(main);
  for (const [id, takeoff] of Object.entries(project.takeoffs)) {
    const saved = accepted.takeoffs[id];
    if (saved === takeoff) continue;
    changed.add(id);
    // Main owns whatever no other takeoff lists.
    for (const key of ownedCollections) {
      const before = saved?.owned[key] ?? [];
      const after = takeoff.owned[key] ?? [];
      if (sameValue(before, after)) continue;
      const kept = (one: string) =>
        Object.hasOwn(project[key], one) && Object.hasOwn(accepted[key], one);
      const [a, b] = [new Set(before), new Set(after)];
      if (
        before.some((one) => !b.has(one) && kept(one)) ||
        after.some((one) => !a.has(one) && kept(one))
      )
        changed.add(main);
    }
  }
  for (const key of ownedCollections) {
    const [next, saved] = [project[key], accepted[key]];
    if (next === saved) continue;
    const records = [
      ...Object.keys(next).filter(
        (id) => !Object.hasOwn(saved, id) || next[id] !== saved[id],
      ),
      ...Object.keys(saved).filter((id) => !Object.hasOwn(next, id)),
    ];
    if (!records.length) continue;
    for (const side of [project, accepted]) {
      const owners = collectionOwners(side, key);
      for (const id of records)
        if (!ownersOnly || Object.hasOwn(side[key], id))
          changed.add(owners.get(id) ?? main);
    }
  }
  return changed;
}
/** Takeoffs that calculate exactly as in the earlier state this project was
 * stepped from. Stepping shares every part it does not edit, so an equal copy
 * counts as an edit. No calculation reads the revision or annotations. */
export function untouchedTakeoffs(project: Project, earlier: Project) {
  const { revision, annotations } = project;
  const before = { ...earlier, revision, annotations };
  const replaced = (key: string) =>
    Reflect.get(project, key) !== Reflect.get(before, key);
  const changed = changedTakeoffs(project, before, true);
  if (
    !changed ||
    Object.keys({ ...before, ...project }).some(
      (key) => !separate.has(key) && replaced(key),
    )
  )
    return [];
  if (replaced('construction') || replaced('review'))
    changed.add(mainId(project));
  return Object.keys(project.takeoffs).filter((id) => !changed.has(id));
}
/** A valid project with one takeoff's records beside the shared sheets. The
 * others keep only their names, so read it but never save it. */
export function soloTakeoff(project: Project, id: string): Project {
  const { takeoffId, construction, review, ...view } = takeoffProject(
    project,
    id,
  );
  const main = mainId(project) === takeoffId;
  return {
    ...view,
    ...(main && construction ? { construction } : {}),
    ...(main && review ? { review } : {}),
    takeoffs: Object.fromEntries(
      Object.values(project.takeoffs).map((takeoff) => {
        const { copies, owned, mainTakeoffId, name, kind } = takeoff;
        const summary = {
          id: takeoff.id,
          name,
          kind,
          ...(mainTakeoffId ? { mainTakeoffId } : {}),
          owned: {},
        };
        if (takeoff.id !== id) return [takeoff.id, summary];
        return [id, copies ? { ...takeoff, owned, copies: [] } : takeoff];
      }),
    ),
  };
}
const mergedFields = new Set<string>([
  ...ownedCollections,
  'takeoffId',
  'construction',
  'review',
  'sheets',
]);

export function mergeTakeoff(project: Project, view: Project): void {
  // Shared fields must still match the root. Never silently discard a
  // new field or a replacement that this merge doesn't know how to apply.
  for (const key of new Set([...Object.keys(project), ...Object.keys(view)])) {
    if (
      !mergedFields.has(key) &&
      (Object.hasOwn(project, key) !== Object.hasOwn(view, key) ||
        !sameValue(Reflect.get(project, key), Reflect.get(view, key)))
    )
      throw new Error(`Unsupported takeoff field change: ${key}`);
  }
  const id = required(view.takeoffId);
  const takeoff = requireTakeoff(project, id);
  const fallbackOwner = mainId(project);
  const sole =
    id === fallbackOwner && Object.keys(project.takeoffs).length === 1;
  for (const collection of ownedCollections) {
    if (sole) {
      Object.assign(project, { [collection]: view[collection] });
      Reflect.deleteProperty(takeoff.owned, collection);
      continue;
    }
    const owners = collectionOwners(project, collection);
    for (const key of Object.keys(project[collection]))
      if ((owners.get(key) ?? fallbackOwner) === id && !view[collection][key])
        Reflect.deleteProperty(project[collection], key);
    for (const [key, value] of Object.entries(
      view[collection] as Record<string, object>,
    )) {
      if (project[collection][key] && (owners.get(key) ?? fallbackOwner) !== id)
        throw new Error('Entity belongs to another takeoff');
      if (project[collection][key] !== value)
        Object.assign(project[collection], { [key]: value });
    }
    // The absence of an owner already means Main. Listing every Main ID here
    // would turn one trace into a project-sized edit in history and on the wire.
    if (id === fallbackOwner) Reflect.deleteProperty(takeoff.owned, collection);
    else takeoff.owned[collection] = Object.keys(view[collection]);
  }
  mergeExtensions(project, view, takeoff);
}

function mergeExtensions(project: Project, view: Project, takeoff: Takeoff) {
  project.sheets = view.sheets;
  if (takeoff.kind === 'main') {
    if (view.construction) project.construction = view.construction;
    else delete project.construction;
    if (view.review) project.review = view.review;
    else delete project.review;
  } else {
    if (view.construction) takeoff.construction = view.construction;
    else delete takeoff.construction;
    if (view.review) takeoff.review = view.review;
    else delete takeoff.review;
  }
}

/** Only defer a merge when the command cannot delete records or introduce
 * an unchecked ID. Other commands merge at their own child index, preserving
 * collision errors and insertion order across deletes and recreations. */
export function canDeferMerge(
  project: Project,
  view: Project,
  call: CommandCall,
) {
  const put = (collection: (typeof ownedCollections)[number]) => {
    const { id } = call.payload as { id: string };
    return !project[collection][id] || Object.hasOwn(view[collection], id);
  };
  switch (call.name) {
    case 'geometry.copy': {
      const { newId } = call.payload as { newId?: string };
      return newId !== undefined && !project.geometries[newId];
    }
    case 'geometry.put':
      return put('geometries');
    case 'group.put':
      return put('groups');
    case 'recipe.put':
    case 'assembly.put':
      return put('recipes');
    case 'assignment.put':
      return put('assignments');
    case 'geometry.move':
    case 'group.members':
    case 'group.updateMembers':
    case 'sheet.calibrate':
    case 'sheet.scale':
    case 'construction.alignment.put':
    case 'construction.alignment.match':
    case 'construction.alignment.delete':
      return true;
    default:
      return false;
  }
}

const str = { type: 'string' as const };
type TakeoffExample = [
  name: string,
  description: string,
  properties: NonNullable<CommandDefinition['schema']['properties']>,
  required: string[],
  mutates: boolean,
  payload: object,
];
const definitions: TakeoffExample[] = [
  [
    'takeoff.list',
    'List takeoff IDs, names and kinds in this project.',
    {},
    [],
    false,
    {},
  ],
  [
    'takeoff.inspect',
    'Read the selected takeoff’s records. Set envelope takeoffId to inspect a different takeoff. An empty payload returns every record in full.',
    {
      compact: {
        type: 'boolean',
        description:
          'List sheets, groups, assemblies and assignments with geometryCount in place of drawings. Omits openings, levels, placements and review.',
      },
      sheetIds: {
        type: 'array',
        items: str,
        minItems: 1,
        description:
          'Return only these sheets and their drawings, plus each group’s members on them as sheetGeometryIds.',
      },
    },
    [],
    false,
    { compact: true },
  ],
  [
    'takeoff.create',
    'Create an empty phase or change order. New change orders reference Main.',
    {
      id: str,
      name: str,
      kind: { type: 'string', enum: ['phase', 'change-order'] },
    },
    ['name', 'kind'],
    true,
    { id: 'co-id', name: 'Wall replacement', kind: 'change-order' },
  ],
  [
    'takeoff.rename',
    'Rename a takeoff, including Main.',
    { id: str, name: str },
    ['id', 'name'],
    true,
    { id: 'co-id', name: 'CO 01 - Wall replacement' },
  ],
  [
    'takeoff.delete',
    'Delete a phase or change order and all its owned work. Main and shared sheets are retained.',
    { id: str },
    ['id'],
    true,
    { id: 'co-id' },
  ],
  [
    'takeoff.copyItems',
    'Copy independent drawing items and their related groups, assignments and construction into the destination takeoff. For this deduction example set envelope takeoffId to "co-id".',
    {
      sourceTakeoffId: {
        ...str,
        description: 'Takeoff to copy from. Must differ from the destination.',
      },
      geometryIds: {
        type: 'array',
        items: str,
        minItems: 1,
        description: 'IDs of source traces or markers to copy.',
      },
      direction: {
        type: 'string',
        enum: ['add', 'deduct'],
        description:
          'Contribution of copied assignments. Default add. Deduct requires a change-order destination.',
      },
    },
    ['sourceTakeoffId', 'geometryIds'],
    true,
    {
      sourceTakeoffId: 'main',
      geometryIds: ['original-wall-id'],
      direction: 'deduct',
    },
  ],
];
export const takeoffCommands: CommandDefinition[] = definitions.map(
  ([name, description, properties, required, mutates, payload]) => ({
    name,
    description,
    schema: {
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    },
    mutates,
    examples: [{ name, payload }],
  }),
);

export function inspectTakeoff(
  project: Project,
  { compact, sheetIds }: { compact?: boolean; sheetIds?: string[] } = {},
) {
  const { id: projectId, revision } = project;
  const takeoff = project.takeoffs[project.takeoffId ?? mainId(project)];
  if (!compact && !sheetIds)
    return {
      projectId,
      revision,
      takeoff,
      sheets: project.sheets,
      geometries: project.geometries,
      groups: project.groups,
      recipes: project.recipes,
      assignments: project.assignments,
      construction: project.construction,
      review: project.review,
    };
  const counts = new Map(
    (sheetIds ?? Object.keys(project.sheets)).map((id) => {
      if (!Object.hasOwn(project.sheets, id))
        throw new Error(`Unknown sheet ${id}`);
      return [id, 0];
    }),
  );
  const geometries: Project['geometries'] = {};
  for (const geometry of Object.values(project.geometries)) {
    const count = counts.get(geometry.sheetId);
    if (count === undefined) continue;
    counts.set(geometry.sheetId, count + 1);
    geometries[geometry.id] = geometry;
  }
  const groups = Object.values(project.groups).flatMap(
    ({ geometryIds, ...group }) => {
      const members = geometryIds.filter((id) => Object.hasOwn(geometries, id));
      if (sheetIds && !members.length) return [];
      return {
        ...group,
        geometryCount: geometryIds.length,
        ...(sheetIds ? { sheetGeometryIds: members } : {}),
      };
    },
  );
  const identity = {
    projectId,
    revision,
    takeoff: takeoff && {
      id: takeoff.id,
      name: takeoff.name,
      kind: takeoff.kind,
    },
  };
  if (!compact)
    return {
      ...identity,
      sheets: [...counts.keys()].map((id) => project.sheets[id]),
      geometries: Object.values(geometries),
      groups,
    };
  return {
    ...identity,
    sheets: [...counts].map(([id, geometryCount]) => ({
      id,
      name: project.sheets[id]?.name,
      calibration: project.sheets[id]?.calibration,
      geometryCount,
    })),
    groups,
    recipes: Object.values(project.recipes).map(
      ({ id, name, category, geometryKinds }) => ({
        id,
        name,
        category,
        geometryKinds,
      }),
    ),
    assignments: Object.values(project.assignments).map(
      ({ geometryInputs, geometryDetails, ...assignment }) => ({
        ...assignment,
        geometryOverrideCount: new Set([
          ...Object.keys(geometryInputs ?? {}),
          ...Object.keys(geometryDetails ?? {}),
        ]).size,
      }),
    ),
  };
}

export function manageTakeoff(project: Project, call: CommandCall): unknown {
  const p = (call.payload ?? {}) as Record<string, unknown>;
  if (call.name === 'takeoff.list')
    return Object.values(project.takeoffs).map(
      ({ id, name, kind, mainTakeoffId }) => ({
        id,
        name,
        kind,
        ...(mainTakeoffId ? { mainTakeoffId } : {}),
      }),
    );
  if (call.name === 'takeoff.create') {
    const id = (p.id as string | undefined) ?? newId();
    if (
      !id ||
      ['__proto__', 'constructor', 'prototype'].includes(id) ||
      Object.hasOwn(project.takeoffs, id)
    )
      throw new Error('Invalid or duplicate takeoff ID');
    if (!(p.name as string).trim()) throw new Error('Takeoff name is required');
    return (project.takeoffs[id] = {
      id,
      name: (p.name as string).trim(),
      kind: p.kind as Takeoff['kind'],
      ...(p.kind === 'change-order' ? { mainTakeoffId: mainId(project) } : {}),
      owned: {},
    });
  }
  const destination = requireTakeoff(
    project,
    call.name === 'takeoff.copyItems'
      ? required(call.takeoffId)
      : (p.id as string),
  );
  if (call.name === 'takeoff.rename') {
    if (!(p.name as string).trim()) throw new Error('Takeoff name is required');
    destination.name = (p.name as string).trim();
    return destination;
  }
  if (call.name === 'takeoff.delete') {
    if (destination.kind === 'main') throw new Error('Main cannot be deleted');
    for (const collection of ownedCollections)
      for (const id of destination.owned[collection] ?? [])
        Reflect.deleteProperty(project[collection], id);
    Reflect.deleteProperty(project.takeoffs, destination.id);
    return null;
  }
  const source = takeoffProject(project, p.sourceTakeoffId as string);
  if (source.takeoffId === destination.id)
    throw new Error('Copy requires a different destination takeoff');
  const target = takeoffProject(project, destination.id);
  const existingLevels = Object.values(target.construction?.levels ?? {});
  const direction = (p.direction ?? 'add') as 'add' | 'deduct';
  if (direction === 'deduct' && destination.kind !== 'change-order')
    throw new Error('Only change orders can deduct');
  const selected = new Set(p.geometryIds as string[]);
  const ids: Record<string, string> = {};
  const remap = (id: string) => (ids[id] ??= newId());
  const copyRecord = <T extends { id: string }>(record: T): T => ({
    ...structuredClone(record),
    id: remap(record.id),
  });
  for (const id of selected) {
    const geometry = source.geometries[id];
    if (!geometry) throw new Error(`Geometry not in source takeoff: ${id}`);
    target.geometries[remap(id)] = copyRecord(geometry);
  }
  const groups = Object.values(source.groups).filter((g) =>
    g.geometryIds.some((id) => selected.has(id)),
  );
  const assignments = Object.values(source.assignments).filter((a) =>
    groups.some((g) => g.id === a.groupId),
  );
  const { walls } = resolveConstruction(source);
  const openings = Object.values(source.construction?.openings ?? {}).filter(
    (o) => selected.has(required(walls[o.wallId]).geometryId),
  );
  const headers = Object.values(source.construction?.headers ?? {}).filter(
    (h) => openings.some((o) => o.headerId === h.id),
  );
  const sheets = new Set(
    [...selected].map((id) => required(source.geometries[id]).sheetId),
  );
  const placements = Object.values(
    source.construction?.placements ?? {},
  ).filter((p) => sheets.has(p.sheetId));
  const context = () => (target.construction ??= emptyConstructionContext());
  const reusedContextIds: Record<string, string> = {};
  const remapSettings = (settings?: {
    levelId?: string | null;
    conditions?: WallCondition[];
  }) => {
    if (settings?.levelId) {
      const level = required(source.construction?.levels[settings.levelId]);
      const levels = context().levels;
      const existing = existingLevels.find(
        (item) =>
          item.name === level.name && item.elevation === level.elevation,
      );
      const copy = existing ?? copyRecord(level);
      levels[copy.id] = copy;
      if (existing) reusedContextIds[level.id] = existing.id;
      settings.levelId = copy.id;
    }
    for (const condition of settings?.conditions ?? [])
      if (condition.ownerWallId)
        condition.ownerWallId = remap(condition.ownerWallId);
  };
  for (const group of groups) {
    const copy = copyRecord(group);
    copy.geometryIds = group.geometryIds
      .filter((id) => selected.has(id))
      .map(remap);
    target.groups[copy.id] = copy;
  }
  for (const a of assignments) {
    const copy = copyRecord(a);
    copy.groupId = remap(a.groupId);
    copy.recipeId = remap(a.recipeId);
    copy.direction = direction;
    remapSettings(copy.wallOverrides);
    remapSettings(copy.ceilingOverrides);
    remapSettings(copy.materialOverrides);
    if (copy.geometryInputs)
      copy.geometryInputs = Object.fromEntries(
        Object.entries(copy.geometryInputs)
          .filter(([id]) => selected.has(id))
          .map(([id, inputs]) => [remap(id), inputs]),
      );
    copy.geometryDetails = {};
    for (const id of required(source.groups[a.groupId]).geometryIds) {
      if (!selected.has(id)) continue;
      const detail = structuredClone(a.geometryDetails?.[id] ?? {});
      detail.id = remap(detail.id ?? `${a.id}/${id}`);
      remapSettings(detail.wall);
      remapSettings(detail.ceiling);
      remapSettings(detail.material);
      copy.geometryDetails[remap(id)] = detail;
    }
    target.assignments[copy.id] = copy;
    target.recipes[copy.recipeId] ??= copyRecord(
      required(source.recipes[a.recipeId]),
    );
  }
  for (const header of headers)
    context().headers[remap(header.id)] = copyRecord(header);
  for (const opening of openings) {
    const copy = copyRecord(opening);
    copy.wallId = remap(opening.wallId);
    if (opening.headerId) copy.headerId = remap(opening.headerId);
    context().openings[copy.id] = copy;
  }
  for (const placement of placements) {
    const records = context().placements;
    const existing = Object.values(records).find(
      (p) => p.sheetId === placement.sheetId,
    );
    if (existing) {
      if (
        JSON.stringify({ ...placement, id: existing.id }) !==
        JSON.stringify(existing)
      )
        throw new Error('Conflicting construction placement');
      reusedContextIds[placement.id] = existing.id;
    } else records[remap(placement.id)] = copyRecord(placement);
  }
  Object.assign(ids, reusedContextIds);
  mergeTakeoff(project, target);
  (destination.copies ??= []).push({
    sourceTakeoffId: required(source.takeoffId),
    sourceRevision: project.revision,
    ids,
  });
  return { ids, takeoffId: destination.id };
}
