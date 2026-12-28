import { applyChanges } from '../../../src/core/session';
import { unpackRevision } from '../../../src/core/membership-delta';
import { expandOwnership } from '../../../src/cloud/ownership-delta';
import type { Project } from '../../../src/core/types';
import type { ModelUpdate } from '../../../src/cloud/jobs';
import type { Prepared } from '../../../src/cloud/results';

export type WireJobs = Prepared & { update?: ModelUpdate };
export interface CachedModel {
  workId: string;
  project: Project;
  weight: number;
}

// One cache per authorized project process. Hold the exact base by reference
// throughout an HTTP round trip, even if other subagents advance or evict it.
export class LocalModels {
  private entries = new Map<string, CachedModel>();
  private used = 0;
  constructor(
    private readonly projectId: string,
    private readonly changed?: () => void,
  ) {}
  get(workId: string) {
    return this.entries.get(workId);
  }
  /** Cap the attachment independently of the cached project byte budget. */
  bases() {
    return Array.from(
      this.entries.values(),
      ({ workId, project }) => workId + ':' + String(project.revision),
    ).join(',');
  }
  offer(body: string) {
    if (!this.entries.size) return;
    let call: null | {
      method?: string;
      params?: {
        name?: string;
        arguments?: { workId?: string; projectId?: string };
      };
    };
    try {
      call = JSON.parse(body) as typeof call;
    } catch {
      return;
    }
    const args = call?.params?.arguments;
    if (
      call?.method !== 'tools/call' ||
      (args?.projectId !== undefined && args.projectId !== this.projectId) ||
      !['estimate', 'construction_render'].includes(call.params?.name ?? '')
    )
      return;
    return this.entries.get(args?.workId ?? '') ?? this.entries.get('');
  }
  private remember(workId: string, project: Project) {
    if (project.id !== this.projectId) throw new Error('Mismatched project');
    const previous = this.entries.get(workId);
    if (previous && previous.project.revision >= project.revision) return;
    if (previous) {
      this.used -= previous.weight;
      this.entries.delete(workId);
    }
    const weight = JSON.stringify(project).length;
    while (this.entries.size >= 16 || this.used + weight > 12_000_000) {
      const victim = this.entries.values().next().value;
      if (!victim) break;
      this.entries.delete(victim.workId);
      this.used -= victim.weight;
    }
    this.entries.set(workId, { project, weight, workId });
    this.used += weight;
    this.changed?.();
  }
  resolve(wire: WireJobs, base: CachedModel | undefined): Prepared {
    const workId = wire.workId ?? '';
    const delta = wire.update;
    if (!delta) {
      const job = wire.jobs[0];
      if (job?.task.kind === 'calculate') {
        if (job.task.project.revision !== job.revision)
          throw new Error('Mismatched snapshot');
        this.remember(workId, job.task.project);
        return { ...wire, modelSync: 'snapshot' };
      }
      return wire;
    }
    if (
      !base ||
      wire.jobs.length ||
      delta.projectId !== this.projectId ||
      (delta.task.kind as unknown) !== 'calculate' ||
      base.workId !== delta.from.workId ||
      base.project.revision !== delta.from.revision ||
      (base.workId && base.workId !== workId)
    )
      throw new Error('Wrong model base');
    const fork = workId !== base.workId;
    let project = base.project;
    if (delta.changes.length) {
      project = structuredClone(project);
      if (fork) project.revision = 0;
      let changes;
      try {
        changes = expandOwnership(delta.changes, () => project);
      } catch (error) {
        // Offer no base that cannot take updates. The next job sends a snapshot.
        if (this.entries.get(base.workId) === base) {
          this.entries.delete(base.workId);
          this.used -= base.weight;
          this.changed?.();
        }
        throw error;
      }
      for (const record of changes) {
        if (project.revision + 1 !== record.revision)
          throw new Error('Missing model revision');
        const change = unpackRevision(record, project.groups);
        applyChanges(project, change.changes, change.direction);
        project.revision = change.revision;
      }
    } else if (fork) project = { ...project, revision: 0 };
    if (delta.revision !== project.revision) throw new Error('Stale model');
    this.remember(workId, project);
    return {
      version: wire.version,
      deviceOnly: wire.deviceOnly,
      ...(workId ? { workId } : {}),
      modelSync: fork ? 'base' : delta.changes.length ? 'changes' : 'current',
      jobs: [
        {
          projectId: this.projectId,
          takeoffId: delta.takeoffId,
          revision: delta.revision,
          task: { ...delta.task, project },
        },
      ],
    };
  }
}
