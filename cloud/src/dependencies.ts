import { dependencyProject } from '../../src/core/affected';
import { resolveConstruction } from '../../src/core/applied-assemblies';
import {
  reviewDependencies,
  type SourceReference,
} from '../../src/core/review';
import type { Changes } from '../../src/core/session';
import { takeoffProject } from '../../src/core/takeoffs';
import type { Project } from '../../src/core/types';
import { hash } from './common';

// Opening locations, reviewed marks and placed details can refer to a trace
// without changing the trace itself. Resolve both sides in their own takeoff.
export function referencedTargets(
  base: Project,
  head: Project,
  takeoffId: string,
  patch: Changes,
  sheets: Set<string>,
) {
  const references = new Map<string, SourceReference>();
  const add = (ref: SourceReference) =>
    references.set(ref.kind + ':' + ref.id, ref);
  for (const { collection, id, before } of patch.records)
    if (collection === 'geometries' && before) add({ kind: 'geometry', id });
  const nested =
    base.takeoffs[takeoffId]?.kind === 'main'
      ? patch
      : patch.records.find(
          (row) => row.collection === 'takeoffs' && row.id === takeoffId,
        )?.nested;
  if (nested?.construction || nested?.review) {
    // An opening leads only to its own wall. The rest can lead anywhere.
    const openings = nested.construction?.records ?? [];
    const narrow =
      !nested.review && openings.every((r) => r.collection === 'openings');
    for (const project of [base, head]) {
      if (!project.takeoffs[takeoffId]) continue;
      const view = takeoffProject(
        narrow
          ? dependencyProject(
              project,
              takeoffId,
              openings.map(({ id }) => ({ kind: 'opening', id })),
            )
          : project,
        takeoffId,
      );
      const model = resolveConstruction(view);
      const include = (ref: SourceReference) => {
        add(ref);
        const wallId =
          ref.kind === 'wall'
            ? ref.id
            : ref.kind === 'opening'
              ? model.openings[ref.id]?.wallId
              : undefined;
        const geometry = wallId
          ? model.walls[wallId]?.geometryId
          : ref.kind === 'geometry'
            ? ref.id
            : ref.kind === 'ceiling'
              ? model.ceilings[ref.id]?.geometryId
              : undefined;
        if (geometry && view.geometries[geometry]) {
          add({ kind: 'geometry', id: geometry });
          sheets.add(view.geometries[geometry].sheetId);
        }
      };
      for (const { collection, id } of nested.construction?.records ?? []) {
        if (collection === 'openings') {
          const opening = model.openings[id];
          if (opening) {
            include({ kind: 'wall', id: opening.wallId });
            if (opening.headerId) add({ kind: 'header', id: opening.headerId });
          }
        } else if (collection === 'headers') {
          for (const opening of Object.values(model.openings))
            if (opening.headerId === id)
              include({ kind: 'wall', id: opening.wallId });
        } else if (collection === 'levels') {
          for (const wall of Object.values(model.walls))
            if (wall.levelId === id) include({ kind: 'wall', id: wall.id });
          for (const ceiling of Object.values(model.ceilings))
            if (ceiling.levelId === id)
              include({ kind: 'ceiling', id: ceiling.id });
        } else if (collection === 'placements') {
          const sheet = model.placements[id]?.sheetId;
          if (sheet) sheets.add(sheet);
        }
      }
      for (const { collection, id } of nested.review?.records ?? []) {
        if (collection === 'marks') {
          const mark = view.review?.marks[id];
          if (mark) include(mark.target);
        } else if (collection === 'snippets') {
          const snippet = view.review?.snippets[id];
          if (!snippet) continue;
          sheets.add(snippet.sheetId);
          for (const geometry of snippet.geometryIds)
            include({ kind: 'geometry', id: geometry });
          for (const target of snippet.sources) include(target);
        }
      }
    }
  }
  return [...references.values()];
}

// Reuse the estimator's review dependencies (assignments, openings, stock,
// elevations, linked details and scale). Send one digest, not an expanded
// copy of every applied assembly. New traces alone need no model traversal.
export async function dependencySignature(
  project: Project,
  takeoffId: string,
  refs: SourceReference[],
  membershipGroups: string[] = [],
) {
  // Different agents may add different traces to one shared group. Preserve
  // those additions, but never silently apply a different group's settings
  // or a changed assembly to a new trace.
  let buffer = '';
  if (membershipGroups.length) {
    const ids = new Set(membershipGroups);
    const groups = membershipGroups.map((id) => {
      const group = Object.hasOwn(project.groups, id)
        ? project.groups[id]
        : undefined;
      return group ? [group.id, group.name, group.color] : null;
    });
    const assignments = Object.values(project.assignments).filter((a) =>
      ids.has(a.groupId),
    );
    buffer = await hash(JSON.stringify([groups, assignments]));
  }
  if (!refs.length) return buffer;
  const read = reviewDependencies(
    takeoffProject(dependencyProject(project, takeoffId, refs), takeoffId),
  );
  for (const ref of refs) {
    const value = read(ref) ?? '';
    buffer += String(value.length) + ':' + value;
    if (buffer.length > 256_000) buffer = await hash(buffer);
  }
  return hash(buffer);
}
