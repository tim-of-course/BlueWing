import {
  formatQuantityDerivation,
  quantityLabel,
  reviewAttentionLabel,
  reviewStatusLabel,
  reviewStatusOrder,
  type ReviewDisplayStatus,
} from './quantity-label';
import { formatLength } from '../core/length';
import PieceSchedule, { displayLength } from './PieceSchedule';
import { createMemo, createSignal, For, Show } from 'solid-js';
import { presentQuantities } from '../core/quantity-presentation';
import { inspectReview } from '../core/review';
import { starterMaterialName } from '../core/object-summary';
import type { WorkspaceController } from '../app/contracts';
import type { CalculationSnapshot } from '../core/calculation-state';
import type { Project } from '../core/types';
const formatter = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 3,
});
const number = (value: number) => formatter.format(value);
const coverageReasons = [
  ['ungroupedGeometry', 'No group'],
  ['geometryInUnassignedGroups', 'No assembly assigned to any group'],
  [
    'geometryWithIncompatibleRecipes',
    "Assigned assemblies don't apply to this kind of item",
  ],
  [
    'geometryWithoutOutputOrDiagnostic',
    'Assembly applies but calculated nothing',
  ],
] as const;
type PresentedEntry = ReturnType<typeof presentQuantities>[number];
type Output = CalculationSnapshot['outputs'][number];

function isIncomplete(entry: PresentedEntry): boolean {
  return !entry.output.complete || !!entry.issue || !!entry.missing;
}

function unscaledSheets(output: Output, project: Project | null) {
  const sheets = new Map<string, string>();
  for (const source of output.sources) {
    const geometry = project?.geometries[source.geometryId];
    if (!geometry || geometry.kind === 'count') continue;
    const sheet = project.sheets[geometry.sheetId];
    if (sheet && !sheet.calibration) sheets.set(sheet.id, sheet.name);
  }
  return sheets;
}

function quantityStatus(
  entry: PresentedEntry,
  project: Project | null,
): string {
  switch (entry.missing) {
    case 'input':
      return "Incomplete · Missing input (set on group's assembly)";
    case 'calibration':
      return `Incomplete · Scale not set on ${[...unscaledSheets(entry.output, project).values()].join(', ') || 'the source sheet'}`;
    case 'piece-length':
      return 'Incomplete · Missing cut or stock length (set on assembly)';
    case undefined:
      break;
  }
  if (isIncomplete(entry))
    return entry.issue ? `Incomplete · ${entry.issue.reason}` : 'Incomplete';
  return entry.output.modeling === 'estimate'
    ? 'Formula estimate · no 3D placement'
    : 'Measured from 3D';
}

export default function Quantities(props: {
  controller: WorkspaceController;
  onError: (message: string) => void;
  onShowOnPlan: (ids: string[], groupId?: string) => void;
  onOpenReview: (status?: ReviewDisplayStatus) => void;
  reviewing?: boolean;
  navigationDisabled?: boolean;
}) {
  const [filter, setFilter] = createSignal('');
  const [coverageOpen, setCoverageOpen] = createSignal(false, {
    name: 'quantities.coverageOpen',
  });
  const [incompleteOnly, setIncompleteOnly] = createSignal(false, {
    name: 'quantities.incompleteOnly',
  });
  const project = () => props.controller.project();
  const changeOrder = () =>
    props.controller.quantities()?.context?.kind === 'change-order';
  const coverage = () => props.controller.quantities()?.sourceCoverage;
  const uncoveredCount = createMemo(() => {
    const current = coverage();
    return current
      ? coverageReasons.reduce((sum, [key]) => sum + current[key].count, 0)
      : 0;
  });
  const emptyCount = () => coverage()?.assignmentsWithEmptyGroups.count ?? 0;
  const review = createMemo(
    () => {
      const current = project();
      return current ? inspectReview(current) : undefined;
    },
    { name: 'quantities.review' },
  );
  const geometryStatuses = createMemo(
    () => {
      const statuses = new Map<string, ReviewDisplayStatus>();
      for (const { target, effectiveStatus } of review()?.marks ?? []) {
        if (target.kind === 'geometry')
          statuses.set(target.id, effectiveStatus);
      }
      return statuses;
    },
    { name: 'quantities.geometryStatuses' },
  );
  const reviewCounts = createMemo(
    () => {
      const counts = new Map<ReviewDisplayStatus, number>();
      counts.set('unreviewed', review()?.unreviewed.length ?? 0);
      for (const { effectiveStatus } of review()?.marks ?? [])
        counts.set(effectiveStatus, (counts.get(effectiveStatus) ?? 0) + 1);
      return reviewStatusOrder.flatMap((status) => {
        const count = counts.get(status);
        return status !== 'reviewed' && count ? [{ status, count }] : [];
      });
    },
    { name: 'quantities.reviewCounts' },
  );
  const entries = createMemo(() => {
    const project = props.controller.project();
    const result = props.controller.quantities();
    return project && result ? presentQuantities(project, result) : [];
  });
  const incompleteEntries = createMemo(() => entries().filter(isIncomplete), {
    name: 'quantities.incompleteEntries',
  });
  const problems = createMemo(
    () => {
      const sheets = new Set<string>();
      let missingInputs = 0;
      let otherIncomplete = 0;
      for (const entry of incompleteEntries()) {
        if (entry.missing === 'input') missingInputs++;
        else if (entry.missing !== 'calibration') otherIncomplete++;
        if (entry.missing === 'calibration' || entry.missing === 'input')
          for (const id of unscaledSheets(entry.output, project()).keys())
            sheets.add(id);
      }
      return { missingInputs, unscaledSheets: sheets.size, otherIncomplete };
    },
    { name: 'quantities.problems' },
  );
  const hasQuantityAttention = () =>
    uncoveredCount() || emptyCount() || incompleteEntries().length;
  const materialDescriptions = createMemo(
    () => {
      const labels = new Map<string, string>();
      for (const entry of entries()) {
        const output = entry.output;
        const key = JSON.stringify([
          output.materialId,
          output.orderDetail,
          output.category,
        ]);
        if (!labels.has(key)) labels.set(key, entry.description);
      }
      return labels;
    },
    { name: 'quantities.materialDescriptions' },
  );
  function reviewName(output: Output) {
    if (
      !props.reviewing ||
      output.modeling !== 'modeled' ||
      output.specialOrder
    )
      return;
    const name = starterMaterialName(output.materialId);
    if (name) return [name, output.orderDetail].filter(Boolean).join(' · ');
  }
  function showLine(output: Output) {
    const sources = output.sources.filter((source) => source.geometryId);
    const groupId = sources[0]?.groupId ?? output.groupId;
    props.onShowOnPlan(
      [...new Set(sources.map((source) => source.geometryId))],
      sources.every((source) => (source.groupId ?? output.groupId) === groupId)
        ? groupId || undefined
        : undefined,
    );
  }
  const exportFile = (format: 'csv' | 'json') => {
    const report = props.onError;
    void props.controller.exportQuantities(format).catch((cause: unknown) => {
      report(cause instanceof Error ? cause.message : String(cause));
    });
  };
  return (
    <section class="quantities">
      <div class="panel-heading">
        <div>
          <h1>
            Quantities ·{' '}
            {
              props.controller.project()?.takeoffs[
                props.controller.project()?.takeoffId ?? 'main'
              ]?.name
            }
          </h1>
          <p>Trace each output to its group and drawing sources.</p>
        </div>
        <details class="quantity-exports" open={!props.reviewing}>
          <summary>Export</summary>
          <div class="button-row">
            <button
              type="button"
              onClick={() => {
                const report = props.onError;
                void props.controller
                  .exportEstiMaker()
                  .catch((cause: unknown) => {
                    report(
                      cause instanceof Error ? cause.message : String(cause),
                    );
                  });
              }}
            >
              Export to EstiMaker
            </button>
            <button
              type="button"
              onClick={() => {
                const report = props.onError;
                void props.controller.exportPieces().catch((cause: unknown) => {
                  report(
                    cause instanceof Error ? cause.message : String(cause),
                  );
                });
              }}
            >
              Export piece CSV
            </button>
            <button
              type="button"
              onClick={() => {
                exportFile('csv');
              }}
            >
              Export CSV
            </button>
            <button
              type="button"
              onClick={() => {
                exportFile('json');
              }}
            >
              Export JSON
            </button>
          </div>
        </details>
      </div>
      <Show when={props.controller.quantities()}>
        {(result) => (
          <>
            <p class="muted" role="status">
              {result().coverage.modeledOutputs}{' '}
              {result().coverage.modeledOutputs === 1 ? 'line' : 'lines'}{' '}
              measured from the 3D model
              <Show when={result().coverage.estimateOutputs}>
                {' · '}
                {result().coverage.estimateOutputs} formula{' '}
                {result().coverage.estimateOutputs === 1
                  ? 'estimate'
                  : 'estimates'}{' '}
                (not shown in 3D)
              </Show>
              . Order qty includes waste and rounding.
            </p>
            <div
              class="button-row"
              role="group"
              aria-label={
                hasQuantityAttention() || reviewCounts().length
                  ? 'Needs attention'
                  : 'Quantity coverage'
              }
            >
              <Show
                when={hasQuantityAttention()}
                fallback={
                  <span class="muted">
                    All drawn items are covered and calculated.
                  </span>
                }
              >
                <strong>Needs attention</strong>
              </Show>
              <Show when={uncoveredCount()}>
                <button
                  type="button"
                  aria-expanded={coverageOpen() ? 'true' : 'false'}
                  onClick={() => setCoverageOpen((open) => !open)}
                >
                  {uncoveredCount()} drawn{' '}
                  {uncoveredCount() === 1 ? 'item is' : 'items are'} not in any
                  quantity
                </button>
              </Show>
              <Show when={emptyCount()}>
                <button
                  type="button"
                  aria-expanded={coverageOpen() ? 'true' : 'false'}
                  onClick={() => setCoverageOpen((open) => !open)}
                >
                  {emptyCount()}{' '}
                  {emptyCount() === 1
                    ? 'assignment has an empty group'
                    : 'assignments have empty groups'}
                </button>
              </Show>
              <Show when={problems().missingInputs}>
                <button
                  type="button"
                  title="Show only incomplete lines"
                  aria-pressed={incompleteOnly() ? 'true' : 'false'}
                  class={{ active: incompleteOnly() }}
                  onClick={() => setIncompleteOnly((active) => !active)}
                >
                  {problems().missingInputs} missing{' '}
                  {problems().missingInputs === 1 ? 'input' : 'inputs'}
                </button>
              </Show>
              <Show when={problems().unscaledSheets}>
                <button
                  type="button"
                  title="Show only incomplete lines"
                  aria-pressed={incompleteOnly() ? 'true' : 'false'}
                  class={{ active: incompleteOnly() }}
                  onClick={() => setIncompleteOnly((active) => !active)}
                >
                  {problems().unscaledSheets}{' '}
                  {problems().unscaledSheets === 1 ? 'sheet' : 'sheets'} without
                  scale
                </button>
              </Show>
              <Show when={problems().otherIncomplete}>
                <button
                  type="button"
                  title="Show only incomplete lines"
                  aria-pressed={incompleteOnly() ? 'true' : 'false'}
                  class={{ active: incompleteOnly() }}
                  onClick={() => setIncompleteOnly((active) => !active)}
                >
                  {problems().otherIncomplete}{' '}
                  {problems().otherIncomplete === 1
                    ? 'incomplete line'
                    : 'incomplete lines'}
                </button>
              </Show>
              <For each={reviewCounts()} keyed={(item) => item.status}>
                {(item) => (
                  <Show
                    when={!props.reviewing}
                    fallback={
                      <span>
                        {reviewAttentionLabel(item().status, item().count)}
                      </span>
                    }
                  >
                    <button
                      type="button"
                      disabled={props.navigationDisabled}
                      onClick={() => {
                        props.onOpenReview(item().status);
                      }}
                    >
                      {reviewAttentionLabel(item().status, item().count)}
                    </button>
                  </Show>
                )}
              </For>
            </div>
            <Show when={coverageOpen()}>
              <div>
                <For each={coverageReasons}>
                  {([key, reason]) => (
                    <Show when={result().sourceCoverage[key].count}>
                      <p>
                        {reason} ({result().sourceCoverage[key].count})
                      </p>
                      <ul>
                        <For each={result().sourceCoverage[key].items}>
                          {(item) => (
                            <li>
                              <button
                                type="button"
                                title="Show on plan"
                                disabled={props.navigationDisabled}
                                onClick={() => {
                                  props.onShowOnPlan(
                                    [item.geometryId],
                                    item.groupId,
                                  );
                                }}
                              >
                                {props.controller.project()?.geometries[
                                  item.geometryId
                                ]?.name ?? item.geometryId}
                              </button>{' '}
                              {props.controller.project()?.sheets[item.sheetId]
                                ?.name ?? item.sheetId}{' '}
                              · {item.kind}
                            </li>
                          )}
                        </For>
                      </ul>
                    </Show>
                  )}
                </For>
                <Show when={emptyCount()}>
                  <p>Assignments to empty groups ({emptyCount()})</p>
                  <ul>
                    <For
                      each={
                        result().sourceCoverage.assignmentsWithEmptyGroups.items
                      }
                    >
                      {(item) => (
                        <li>
                          {props.controller.project()?.groups[item.groupId]
                            ?.name ?? item.groupId}
                          {' / '}
                          {props.controller.project()?.recipes[item.recipeId]
                            ?.name ?? item.recipeId}
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              </div>
            </Show>
            <Show when={incompleteEntries().length}>
              {(count) => (
                <p class="warning" role="status">
                  Totals are incomplete. {count()}{' '}
                  {count() === 1 ? 'line needs' : 'lines need'} attention.
                </p>
              )}
            </Show>
            <Show
              when={entries().length}
              fallback={
                <div>
                  <h2>No quantities yet</h2>
                  <p>
                    Put drawn items in a group, then assign an assembly to that
                    group.
                  </p>
                </div>
              }
            >
              <table class="order-lines">
                <caption>Material totals</caption>
                <thead>
                  <tr>
                    <th>Material</th>
                    <th title="Includes waste and package or stock rounding. This is the number exported.">
                      Order qty
                    </th>
                    <th>Category</th>
                    <th>Order pieces</th>
                    <th>Status</th>
                    <th>Sources</th>
                  </tr>
                </thead>
                <tbody>
                  <For
                    each={incompleteOnly() ? incompleteEntries() : entries()}
                  >
                    {(entry) => (
                      <tr>
                        <td>
                          {reviewName(entry.output) ??
                            (entry.output.packedCount === undefined
                              ? (entry.row?.description ?? entry.description)
                              : entry.description)}
                          <br />
                          <small>
                            <Show when={changeOrder()}>
                              {entry.output.direction === 'deduct'
                                ? 'Deduct'
                                : 'Add'}{' '}
                              ·{' '}
                            </Show>
                            {entry.output.materialId} ·{' '}
                            {entry.output.packedCount !== undefined
                              ? 'Shared stock order (all groups)'
                              : props.controller.project()?.groups[
                                  entry.output.groupId
                                ]?.name}
                          </small>
                        </td>
                        <td data-label="Order qty">
                          {entry.row
                            ? quantityLabel(entry.row.quantity, entry.row.unit)
                            : entry.output.complete
                              ? quantityLabel(
                                  entry.output.purchasedAmount,
                                  entry.output.unit,
                                )
                              : 'Unavailable'}
                          <Show when={!isIncomplete(entry)}>
                            <br />
                            <small>
                              {formatQuantityDerivation(entry.output)}
                            </small>
                          </Show>
                          <Show when={entry.subItems.length}>
                            <details>
                              <summary>Split by group</summary>
                              <ul>
                                <For each={entry.subItems}>
                                  {(line) => (
                                    <li>
                                      {line.subItem.label} ·{' '}
                                      {quantityLabel(line.quantity, line.unit)}
                                      {line.packageQuantity === undefined
                                        ? ''
                                        : ' · ' +
                                          number(line.packageQuantity) +
                                          ' ' +
                                          (entry.output.packageKind ??
                                            'packages')}
                                    </li>
                                  )}
                                </For>
                              </ul>
                            </details>
                          </Show>
                        </td>
                        <td data-label="Category">{entry.category || '—'}</td>
                        <td data-label="Order pieces">
                          {entry.output.packageKind
                            ? number(entry.output.packageCount ?? 0) +
                              ' ' +
                              entry.output.packageKind
                            : entry.output.packedCount !== undefined
                              ? `${number(entry.output.purchasedAmount)} sticks × `
                              : entry.row?.pieceCount !== undefined
                                ? number(entry.row.pieceCount) +
                                  (entry.row.pieceLength
                                    ? ' pc × '
                                    : ' packages')
                                : ''}
                          {entry.output.stockLength || entry.output.cutLength
                            ? displayLength(
                                entry.output.stockLength ??
                                  entry.output.cutLength,
                              )
                            : !entry.output.packageKind &&
                                entry.row?.pieceCount === undefined
                              ? '—'
                              : ''}
                        </td>
                        <td data-label="Status">
                          {quantityStatus(entry, project())}
                        </td>
                        <td>
                          <button
                            type="button"
                            title={`Show ${entry.description} on plan`}
                            disabled={
                              props.navigationDisabled ||
                              !entry.output.sources.some(
                                (source) => source.geometryId,
                              )
                            }
                            onClick={() => {
                              showLine(entry.output);
                            }}
                          >
                            Show on plan
                          </button>
                        </td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </Show>
            <Show when={changeOrder()}>
              <table class="change-totals">
                <caption>Additions, deductions and net by material</caption>
                <thead>
                  <tr>
                    <th>Material</th>
                    <th>Additions</th>
                    <th>Deductions</th>
                    <th>Net</th>
                  </tr>
                </thead>
                <tbody>
                  <For each={result().totals}>
                    {(total) => (
                      <tr>
                        <td>
                          {materialDescriptions().get(
                            JSON.stringify([
                              total.materialId,
                              total.orderDetail,
                              total.category,
                            ]),
                          ) ?? total.materialId.replaceAll(/[-_]/g, ' ')}{' '}
                          ({total.unit === 'ft2' ? 'ft²' : total.unit})
                          {total.category && ` · ${total.category}`}
                        </td>
                        <For
                          each={[
                            total.additions,
                            total.deductions,
                            total.amount,
                          ]}
                        >
                          {(count, index) => (
                            <td
                              data-label={
                                ['Additions', 'Deductions', 'Net'][index()]
                              }
                            >
                              {quantityLabel(count, total.unit)}
                              <Show when={total.stockLength}>
                                {(stock) => (
                                  <>
                                    {' '}
                                    × {displayLength(stock())} ={' '}
                                    {formatLength(count * stock().value)}
                                  </>
                                )}
                              </Show>
                            </td>
                          )}
                        </For>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </Show>
            <Show when={entries().length}>
              <label class="field quantity-filter">
                Filter source breakdowns
                <input
                  type="search"
                  placeholder="Group, material or output…"
                  value={filter()}
                  onInput={(event) => setFilter(event.currentTarget.value)}
                />
              </label>
            </Show>
            <For
              keyed={(entry) =>
                entry.output.quantityKey ??
                JSON.stringify([
                  entry.output.assignmentId,
                  entry.output.outputId,
                ])
              }
              each={entries().filter(
                (entry) =>
                  !filter().trim() ||
                  [
                    entry.description,
                    entry.category,
                    entry.output.materialId,
                    ...(entry.output.installedByAssignment ?? []).map(
                      (item) =>
                        props.controller.project()?.groups[item.groupId]
                          ?.name ?? '',
                    ),
                    props.controller.project()?.groups[entry.output.groupId]
                      ?.name ?? '',
                  ]
                    .join(' ')
                    .toLowerCase()
                    .includes(filter().trim().toLowerCase()),
              )}
              fallback={
                <Show when={entries().length}>
                  <p class="muted">No lines match this filter.</p>
                </Show>
              }
            >
              {(entry) => {
                const output = () => entry().output;
                const [open, setOpen] = createSignal(false);
                return (
                  <details
                    class="quantity-output"
                    onToggle={(event) => setOpen(event.currentTarget.open)}
                  >
                    <summary>
                      <strong>
                        {output().packedCount !== undefined
                          ? 'Installed cuts'
                          : (props.controller.project()?.groups[
                              output().groupId
                            ]?.name ?? output().groupId)}{' '}
                        /{' '}
                        {reviewName(output()) ??
                          (output().packedCount !== undefined
                            ? entry().description
                            : (entry().row?.description ??
                              entry().description))}
                      </strong>{' '}
                      <button
                        type="button"
                        title={`Show ${entry().description} on plan`}
                        disabled={
                          props.navigationDisabled ||
                          !output().sources.some((source) => source.geometryId)
                        }
                        onClick={(event) => {
                          event.preventDefault();
                          showLine(output());
                        }}
                      >
                        Show on plan
                      </button>
                      <span>
                        <Show
                          when={output().packedCount === undefined}
                          fallback={<>{number(output().baseAmount)} cuts</>}
                        >
                          <Show
                            when={entry().row}
                            fallback={
                              <>
                                {output().complete
                                  ? quantityLabel(
                                      output().purchasedAmount,
                                      output().unit,
                                    )
                                  : 'Incomplete'}
                              </>
                            }
                          >
                            {(row) => (
                              <>{quantityLabel(row().quantity, row().unit)}</>
                            )}
                          </Show>
                        </Show>
                      </span>
                    </summary>
                    <Show when={entry().issue}>
                      {(issue) => (
                        <p class="warning">Not exported: {issue().reason}</p>
                      )}
                    </Show>
                    <Show
                      when={
                        output().packedCount === undefined &&
                        entry().row?.cutSchedule?.length
                      }
                    >
                      <p class="muted">
                        Required cuts (before waste/packages):{' '}
                        {entry()
                          .row?.cutSchedule?.map(
                            (cut) =>
                              `${number(cut.count)} pc × ${displayLength(cut.length)}`,
                          )
                          .join('; ')}
                        . Ordered as{' '}
                        {entry().row?.provenance.physicalLengthSource}-length
                        pieces.
                      </p>
                    </Show>
                    <p class="muted">
                      <Show when={output().recipeId}>
                        Assembly:{' '}
                        {props.controller.project()?.recipes[output().recipeId]
                          ?.name ?? output().recipeId}{' '}
                        ·{' '}
                      </Show>
                      Material: {output().materialId}
                      {' · '}
                      {output().modeling === 'modeled'
                        ? 'Measured from 3D'
                        : output().modeling === 'estimate'
                          ? 'Formula estimate · no 3D placement'
                          : 'Model incomplete'}
                    </p>
                    <Show when={output().cutLength}>
                      <p class="muted">
                        {output().role} · Cut:{' '}
                        {displayLength(output().cutLength)} · Stock:{' '}
                        {displayLength(output().stockLength)}
                      </p>
                    </Show>
                    <For each={output().installedByAssignment}>
                      {(item) => (
                        <p>
                          {props.controller.project()?.groups[item.groupId]
                            ?.name ?? item.groupId}{' '}
                          /{' '}
                          {props.controller.project()?.recipes[item.recipeId]
                            ?.name ?? item.recipeId}{' '}
                          · {number(item.pieceCount)} cuts ·{' '}
                          {formatLength(item.cutLength.value)} installed
                        </p>
                      )}
                    </For>
                    <Show when={output().packedCount === undefined}>
                      <dl class="quantity-breakdown">
                        <div>
                          <dt>Net / base</dt>
                          <dd>
                            {quantityLabel(output().baseAmount, output().unit)}
                          </dd>
                        </div>
                        <Show when={output().grossArea !== undefined}>
                          <div>
                            <dt>Openings ordered through</dt>
                            <dd>
                              {number(output().openingArea ?? 0)} ft² (
                              {number(
                                ((output().openingArea ?? 0) * 100) /
                                  (output().grossArea || 1),
                              )}
                              % of gross)
                            </dd>
                          </div>
                        </Show>
                        <div>
                          <dt>Waste ({number(output().wastePercent)}%)</dt>
                          <dd>
                            {quantityLabel(output().wasteAmount, output().unit)}
                          </dd>
                        </div>
                        <div>
                          <dt>With waste</dt>
                          <dd>
                            {quantityLabel(
                              output().adjustedAmount,
                              output().unit,
                            )}
                          </dd>
                        </div>
                        <Show when={output().orderArea !== undefined}>
                          <div>
                            <dt>Order area (before waste)</dt>
                            <dd>{number(output().orderArea ?? 0)} ft²</dd>
                          </div>
                        </Show>
                        <Show when={output().packageCount !== null}>
                          <div>
                            <dt>{output().packageKind ?? 'Packages'}</dt>
                            <dd>{output().packageCount}</dd>
                          </div>
                        </Show>
                        <div>
                          <dt>Order qty</dt>
                          <dd>
                            {quantityLabel(
                              output().purchasedAmount,
                              output().unit,
                            )}
                          </dd>
                        </div>
                      </dl>
                    </Show>
                    <For each={output().diagnostics}>
                      {(message) => <p class="warning">{message}</p>}
                    </For>
                    <Show when={open()}>
                      <table>
                        <caption>Drawing contributions</caption>
                        <thead>
                          <tr>
                            <th>Source</th>
                            <th>Inputs</th>
                            <th>Base contribution</th>
                          </tr>
                        </thead>
                        <tbody>
                          <For
                            each={output().sources.slice(0, 300)}
                            keyed={(source) =>
                              source.pieceId ??
                              source.surfaceId ??
                              JSON.stringify([
                                source.assignmentId,
                                source.outputId,
                                source.geometryId,
                              ])
                            }
                          >
                            {(source) => (
                              <tr>
                                <td>
                                  <button
                                    type="button"
                                    title="Show on plan"
                                    disabled={
                                      props.navigationDisabled ||
                                      !source().geometryId
                                    }
                                    onClick={() => {
                                      const geometry =
                                        props.controller.project()?.geometries[
                                          source().geometryId
                                        ];
                                      if (geometry) {
                                        props.onShowOnPlan(
                                          [geometry.id],
                                          (source().groupId ??
                                            output().groupId) ||
                                            undefined,
                                        );
                                      }
                                    }}
                                  >
                                    {props.controller.project()?.geometries[
                                      source().geometryId
                                    ]?.name ?? source().geometryId}
                                  </button>
                                  <Show
                                    when={geometryStatuses().get(
                                      source().geometryId,
                                    )}
                                  >
                                    {(status) => (
                                      <small>
                                        {' '}
                                        · {reviewStatusLabel(status())}
                                      </small>
                                    )}
                                  </Show>
                                </td>
                                <td>
                                  {Object.entries(source().inputs)
                                    .map(([key, value]) => {
                                      const unit =
                                        entry().inputDefinitions.find(
                                          (input) => input.name === key,
                                        )?.unit;
                                      const text =
                                        typeof value === 'number' &&
                                        (unit === 'ft' || unit === 'in')
                                          ? quantityLabel(value, unit)
                                          : String(value);
                                      return key + ': ' + text;
                                    })
                                    .join(', ') || '—'}
                                </td>
                                <td>
                                  {source().value === null
                                    ? (source().diagnostic ?? 'Unavailable')
                                    : quantityLabel(
                                        source().value ?? 0,
                                        output().unit,
                                      )}
                                  <Show when={source().cutLength}>
                                    {(cut) => <> × {displayLength(cut())}</>}
                                  </Show>
                                </td>
                              </tr>
                            )}
                          </For>
                        </tbody>
                      </table>
                    </Show>
                    <Show when={output().sources.length > 300}>
                      <p class="muted">
                        Showing 300 of {output().sources.length} contributions.
                        Exports include every contribution.
                      </p>
                    </Show>
                  </details>
                );
              }}
            </For>
            <Show when={project()}>
              {(current) => (
                <PieceSchedule project={current()} result={result()} />
              )}
            </Show>
          </>
        )}
      </Show>
    </section>
  );
}
