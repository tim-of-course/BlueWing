import { ProjectSession, trustedProject } from '../../../src/core/session';
import { advance, readProject } from '../../../src/cloud/ownership-delta';
import type { ModelTask } from '../../../src/cloud/jobs';
import type { Work } from './pool';

// A small project can expand to 90,000 pieces, so budget the calculated
// model. The newest one always stays, even if it exceeds this on its own.
const budget = 192 * 1024 * 1024;
const most = 24;

interface Kept {
  project: ModelTask['project'];
  session: ProjectSession;
  /** The loaded project that this state's unedited records came from. */
  root: { bytes: number };
  /** Bytes of all edits since the root, and of this state's own step. */
  edits: number;
  step: number;
  /** Calculated pieces of each takeoff read so far. */
  pieces: Map<string, number>;
}
/** Edits are counted even where they replace each other. Load a project again
 * before that count stops describing its size. */
const drift = 32 * 1024 * 1024;
// Fits heap measurements of plain and steel projects, 200 to 20,000 drawings.
const textBytes = (length: number) => 7 * length;

/** Model pages, totals and diagnostics reuse the same immutable calculation.
 * Project ID and revision alone cannot distinguish parallel draft workspaces. */
export class Models {
  private readonly kept = new Map<string, Kept>();
  get ids() {
    return [...this.kept.keys()];
  }
  /** What the kept projects hold together. States share unedited records. */
  get bytes() {
    let total = 0;
    const roots = new Map<Kept['root'], number>();
    for (const { root, edits, step, pieces } of this.kept.values()) {
      total += step;
      for (const count of pieces.values()) total += 1100 * count;
      roots.set(root, Math.max(roots.get(root) ?? 0, edits));
    }
    for (const [{ bytes }, edits] of roots) total += bytes + edits;
    return total;
  }
  private keep(id: string, entry: Kept) {
    this.kept.delete(id);
    this.kept.set(id, entry);
  }
  /** Make room before new work, which needs memory of its own. */
  private trim() {
    for (const oldest of this.kept.keys()) {
      if (this.kept.size < most && this.bytes <= budget) break;
      this.kept.delete(oldest);
    }
  }
  private add(
    id: string,
    session: ProjectSession,
    root: Kept['root'],
    edits = 0,
    step = 0,
  ) {
    const project = session.accepted as ModelTask['project'];
    const entry = { project, session, root, edits, step, pieces: new Map() };
    this.keep(id, entry);
    return entry;
  }
  /** Open a named state for the calculations that follow. */
  async hold(id: string, lines: string[]) {
    this.trim();
    const project = await readProject(lines);
    const length = lines.reduce((sum, line) => sum + line.length, 0);
    const session = new ProjectSession(
      project,
      undefined,
      undefined,
      trustedProject,
    );
    this.add(id, session, { bytes: textBytes(length) });
  }
  /** Step from the nearest kept state. Anything unexpected is a miss. */
  private reach({ model: id, from }: ModelWork) {
    for (const { model, revision } of from?.held ?? []) {
      const base = this.kept.get(model);
      if (!base || !from) continue;
      if (base.edits > drift) return;
      // Drafts share one base, and each edit starts from the last.
      this.keep(model, base);
      try {
        const project = advance({ ...base.project, revision }, from.changes);
        const session = new ProjectSession(
          project,
          undefined,
          undefined,
          trustedProject,
        );
        const later = from.changes.filter((c) => c.revision > revision);
        const step = textBytes(JSON.stringify(later).length);
        this.trim();
        return this.add(id, session, base.root, base.edits + step, step);
      } catch {
        return;
      }
    }
    return;
  }
  /** Nothing is returned if this project has to be sent. */
  open(work: ModelWork) {
    const { model: id, project: text, takeoffId } = work;
    let entry = this.kept.get(id) ?? this.reach(work);
    if (!entry) {
      if (!text) return;
      this.trim();
      const session = new ProjectSession(
        JSON.parse(text) as ModelTask['project'],
      );
      entry = this.add(id, session, { bytes: textBytes(text.length) });
    }
    this.keep(id, entry);
    if (!entry.pieces.has(takeoffId)) {
      const { pieces } = entry.session.calculationFor(takeoffId).model;
      entry.pieces.set(takeoffId, pieces.length);
    }
    return entry;
  }
}
type ModelWork = Extract<Work, { kind: 'calculate' }>;
