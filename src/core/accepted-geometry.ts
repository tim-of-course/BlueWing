import type { Project } from './types';

// Freezing an arbitrary object (possibly only shallowly) cannot opt it out
// of validation. Only the session registers validated, deeply frozen records.
const acceptedGeometry = new WeakSet();

export function isAcceptedGeometry(value: unknown): boolean {
  return (
    typeof value === 'object' && value !== null && acceptedGeometry.has(value)
  );
}

export function rememberGeometry(project: Project): void {
  for (const entry of Object.values(project.geometries))
    acceptedGeometry.add(entry);
}
