import { ProjectSession } from '../../../src/core/session';
import type { ModelTask } from '../../../src/cloud/jobs';
import type { Work } from './pool';

// A small project can expand to 90,000 pieces, so budget the calculated
// model. The newest one always stays, even if it exceeds this on its own.
const budget = 192 * 1024 * 1024;

/** Model pages, totals and diagnostics reuse the same immutable calculation.
 * Project ID and revision alone cannot distinguish parallel draft workspaces. */
export class Models {
  private readonly kept = new Map<
    string,
    { project: ModelTask['project']; session: ProjectSession; bytes: number }
  >();
  get ids() {
    return [...this.kept.keys()];
  }
  open({ model: id, project: text, takeoffId }: ModelWork) {
    let entry = this.kept.get(id);
    if (!entry) {
      // Make room first. The calculation needs memory of its own.
      let total = 0;
      for (const { bytes } of this.kept.values()) total += bytes;
      for (const [oldest, { bytes }] of this.kept) {
        if (this.kept.size < 8 && total <= budget) break;
        this.kept.delete(oldest);
        total -= bytes;
      }
      const project = JSON.parse(text) as ModelTask['project'];
      const session = new ProjectSession(project);
      const { pieces } = session.calculationFor(takeoffId).model;
      // Fits heap measurements of plain and steel projects, 200 to 20,000 drawings.
      const bytes = 1100 * pieces.length + 7 * text.length;
      entry = { project, session, bytes };
    }
    this.kept.delete(id);
    this.kept.set(id, entry);
    return entry;
  }
}
type ModelWork = Extract<Work, { kind: 'calculate' }>;
