import { api } from './api';
import { catchUp } from './ownership-delta';
import type { ProjectSync } from './protocol';

/** A large project arrives as its last saved copy and the edits since then,
 * so opening one never waits for the project server to start. */
export const catchUpHeader = { 'x-bluewing-catch-up-v1': '1' };
export function complete(sync: ProjectSync): ProjectSync {
  const { snapshot, changes, ...rest } = sync;
  if (!snapshot || !changes) return sync;
  catchUp(snapshot, changes);
  return { ...rest, snapshot };
}
export async function syncProject(path: string) {
  return complete(await api(path, 'GET', undefined, catchUpHeader));
}
export async function openProject(path: string) {
  const { snapshot, ...sync } = await syncProject(path);
  if (!snapshot) throw new Error('Project is unavailable');
  return { ...sync, snapshot };
}
