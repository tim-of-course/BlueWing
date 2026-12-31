import { ProjectSession, trustedProject } from '../../../src/core/session';
import type { CalculationSnapshot } from '../../../src/core/calculation-state';
import { advance } from '../../../src/cloud/ownership-delta';
import type { ModelTask } from '../../../src/cloud/jobs';
import type { Work } from './pool';

// A small project can expand to 90,000 pieces, so budget the calculated
// model. The newest one always stays, even if it exceeds this on its own.
const budget = 192 * 1024 * 1024;
// Fits heap measurements of plain and steel projects, 200 to 20,000 drawings.
const textBytes = (length: number) => 7 * length;
const resultBytes = ({ model }: CalculationSnapshot) =>
  1100 * model.pieces.length;

interface Kept {
  project: ModelTask['project'];
  session: ProjectSession;
  /** The project that was sent, which later states share records with. */
  root: { bytes: number };
  /** Bytes of every edit since then. */
  edits: number;
}

/** Model pages, totals and diagnostics reuse the same immutable calculation.
 * Project ID and revision alone cannot distinguish parallel draft workspaces. */
export class Models {
  private readonly kept = new Map<string, Kept>();
  get ids() {
    return [...this.kept.keys()];
  }
  /** An upper estimate. States that share edits each count them, but a result
   * they share counts once. */
  get bytes() {
    let total = 0;
    const roots = new Set<Kept['root']>();
    const results = new Set<CalculationSnapshot>();
    for (const { root, edits, session } of this.kept.values()) {
      total += edits;
      roots.add(root);
      for (const result of session.finishedCalculations) results.add(result);
    }
    for (const result of results) total += resultBytes(result);
    for (const { bytes } of roots) total += bytes;
    return total;
  }
  /** Make room first. The calculation needs memory of its own. */
  private trim() {
    for (const oldest of this.kept.keys()) {
      if (this.kept.size < 8 && this.bytes <= budget) break;
      this.kept.delete(oldest);
    }
  }
  /** Step to this state from the nearest one kept. */
  private step({ from }: ModelWork): Kept {
    const start = from?.held.find(({ model }) => this.kept.has(model));
    const base = start && this.kept.get(start.model);
    if (!from || !base) throw new Error('Calculation is not open');
    // Drafts share one base, so keep it longer than its older neighbors.
    this.kept.delete(start.model);
    this.kept.set(start.model, base);
    this.trim();
    // A draft counts its edits from zero at any live revision.
    const { revision } = start;
    const project = advance({ ...base.project, revision }, from.changes);
    if (project.revision !== from.revision)
      throw new Error('Missing project revision');
    const later = from.changes.filter((change) => change.revision > revision);
    const edits = base.edits + textBytes(JSON.stringify(later).length);
    const session = new ProjectSession(
      project,
      undefined,
      undefined,
      trustedProject,
    );
    // The newest state always stays, so what it keeps must fit on its own.
    let room = budget - base.root.bytes - edits;
    session.keepCalculations(base.session, (result) => {
      const bytes = resultBytes(result);
      if (bytes > room) return false;
      room -= bytes;
      return true;
    });
    return { project, session, root: base.root, edits };
  }
  private parse(text: string): Kept {
    this.trim();
    const session = new ProjectSession(
      JSON.parse(text) as ModelTask['project'],
    );
    return {
      // Later states share these records, and results that depend on them.
      project: session.accepted,
      session,
      root: { bytes: textBytes(text.length) },
      edits: 0,
    };
  }
  open(work: ModelWork) {
    const { model: id, project: text, takeoffId } = work;
    const entry =
      this.kept.get(id) ?? (text ? this.parse(text) : this.step(work));
    // Finish it now, so the next request counts its memory.
    entry.session.calculationFor(takeoffId);
    this.kept.delete(id);
    this.kept.set(id, entry);
    return entry;
  }
}
type ModelWork = Extract<Work, { kind: 'calculate' }>;
