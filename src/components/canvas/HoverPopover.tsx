import { createMemo, For, onSettled, Show, untrack } from 'solid-js';
import { itemKindNames, type ObjectSummary } from '../../core/object-summary';
import type { Point, Quantity } from '../../core/types';
import { formatLength } from '../../core/length';
import { quantityLabel, reviewStatusLabel } from '../quantity-label';
import './hover-popover.css';

type Assembly = ObjectSummary['assemblies'][number];
type Material = Assembly['rows'][number];

function rowWarning(row: Material, unscaled: boolean) {
  const required = row.diagnostics.find((text) =>
    text.startsWith('Required input: '),
  );
  if (required) return required.replace('Required input:', 'Needs input:');
  if (
    row.diagnostics.includes('Sheet is not calibrated') ||
    (row.value === null && unscaled)
  )
    return 'Scale not set';
  const diagnostic = row.diagnostics[0];
  if (diagnostic)
    return `Not calculated: ${diagnostic.length > 60 ? diagnostic.slice(0, 59) + '…' : diagnostic}`;
  if (row.value === null || row.modeling === 'unresolved')
    return 'Not calculated';
}

export function ObjectMaterials(props: {
  summary: ObjectSummary;
  compact?: boolean;
}) {
  const unscaled = () =>
    props.summary.measurement.diagnostic === 'Sheet is not calibrated';
  const blocks = createMemo(
    () => {
      const all = props.summary.assemblies.map((assembly) => ({
        assembly,
        rows: assembly.rows.map((row) => ({
          row,
          warning: rowWarning(row, unscaled()),
        })),
      }));
      if (!props.compact) return all;

      const hasWarning = (block: (typeof all)[number]) =>
        block.rows.some((row) => row.warning);
      const firstThree = [
        ...all.filter(hasWarning),
        ...all.filter((block) => !hasWarning(block)),
      ].slice(0, 3);
      const visible = all.filter((block) => firstThree.includes(block));
      const chosen = new Set<(typeof all)[number]['rows'][number]>();
      const add = (rows: (typeof all)[number]['rows']) => {
        for (const row of rows) {
          if (chosen.size === 6) return;
          chosen.add(row);
        }
      };
      for (const block of visible) add(block.rows.filter((row) => row.warning));
      for (const block of visible) {
        if (block.rows.some((row) => chosen.has(row))) continue;
        add(block.rows.slice(0, 1));
      }
      for (const block of visible) add(block.rows);
      return visible.map(({ assembly, rows }) => ({
        assembly,
        rows: rows.filter((row) => chosen.has(row)),
      }));
    },
    { name: 'objectMaterials.blocks' },
  );
  const moreAssemblies = () =>
    props.summary.assemblies.length - blocks().length;
  const moreRows = () =>
    blocks().reduce(
      (sum, block) => sum + block.assembly.rows.length - block.rows.length,
      0,
    );
  return (
    <div class="object-materials">
      <Show
        when={!props.summary.emptyReason}
        fallback={
          <div class="object-material-empty">
            <strong>No materials attached</strong>
            <div>{props.summary.emptyReason}</div>
          </div>
        }
      >
        <For each={blocks()}>
          {({ assembly, rows }) => (
            <div class="object-material-assembly">
              <div class="object-material-heading">
                <span
                  class="object-material-swatch"
                  style={{ background: assembly.color }}
                />
                <strong>{assembly.name}</strong>
                <Show
                  when={
                    assembly.rows.length > 0 &&
                    assembly.rows.every((row) => row.modeling === 'estimate')
                  }
                >
                  <span class="muted">formula</span>
                </Show>
              </div>
              <Show when={!assembly.applies}>
                <div class="muted">
                  Doesn't apply to {props.summary.kindPlural}
                </div>
              </Show>
              <Show when={assembly.applies && !assembly.rows.length}>
                <div class="object-material-warning">
                  Not calculated for this item
                </div>
              </Show>
              <For each={rows}>
                {({ row, warning }) => (
                  <div class="object-material-row">
                    <span>{row.description}</span>
                    <Show
                      when={warning}
                      fallback={
                        <Show when={row.value !== null}>
                          <span class="object-material-quantity">
                            {quantityLabel(row.value ?? 0, row.unit)}
                            {row.cutLength === undefined
                              ? ''
                              : ` @ ${formatLength(row.cutLength)}`}
                          </span>
                        </Show>
                      }
                    >
                      <span
                        class="object-material-warning"
                        title={row.diagnostics.join('\n')}
                      >
                        {warning}
                      </span>
                    </Show>
                  </div>
                )}
              </For>
            </div>
          )}
        </For>
        <Show when={moreAssemblies() > 0}>
          <div class="muted">
            +{moreAssemblies()} more{' '}
            {moreAssemblies() === 1 ? 'assembly' : 'assemblies'}
          </div>
        </Show>
        <Show when={moreRows() > 0}>
          <div class="muted">+{moreRows()} more · select to see all</div>
        </Show>
        <Show when={blocks().some((block) => block.rows.length)}>
          <div class="object-material-footer">
            Base qty for this item · before waste &amp; rounding
          </div>
        </Show>
      </Show>
    </div>
  );
}

function quantity(value: Quantity) {
  return quantityLabel(value.value, value.unit);
}

function measurementText(
  measurement: ObjectSummary['measurement'],
  expanded?: boolean,
) {
  if (measurement.length) return quantity(measurement.length);
  if (measurement.area && measurement.perimeter)
    return `${quantity(measurement.area)} · perimeter ${quantity(measurement.perimeter)}`;
  if (measurement.count) return quantity(measurement.count);
  return measurement.diagnostic === 'Sheet is not calibrated'
    ? expanded
      ? 'Scale not set'
      : 'Scale not set — press R to set'
    : 'Measurement unavailable';
}

export default function HoverPopover(props: {
  summary: ObjectSummary;
  anchor: Point;
  onAvoid: (avoid: ((point: Point) => void) | null) => void;
}) {
  let card: HTMLDivElement | undefined;
  onSettled(() => {
    const element = card;
    const parent = element?.parentElement;
    if (!element || !parent) return;
    const { anchor, onAvoid } = untrack(() => ({
      anchor: props.anchor,
      onAvoid: props.onAvoid,
    }));
    // Use the first layout result instead of forcing a workspace reflow
    // inside the hover handler. The card stays hidden until it is placed.
    const observer = new ResizeObserver(() => {
      observer.disconnect();
      const width = element.offsetWidth;
      const height = element.offsetHeight;
      const right = parent.clientWidth - 8;
      const bottom = parent.clientHeight - 8;
      const clamp = (value: number, limit: number) =>
        Math.max(8, Math.min(value, limit));
      const leftSide = anchor.x + 14 + width > right;
      const above = anchor.y + 16 + height > bottom;
      const position = (left: boolean, top: boolean) => ({
        x: clamp(anchor.x + (left ? -width - 14 : 14), right - width),
        y: clamp(anchor.y + (top ? -height - 12 : 16), bottom - height),
      });
      const initial = position(leftSide, above);
      const place = ({ x, y }: Point) => {
        element.style.left = `${String(x)}px`;
        element.style.top = `${String(y)}px`;
        element.style.visibility = 'visible';
      };
      place(initial);
      onAvoid((point) => {
        if (
          point.x < initial.x ||
          point.x > initial.x + width ||
          point.y < initial.y ||
          point.y > initial.y + height
        )
          return;
        place(position(!leftSide, !above));
        onAvoid(null);
      });
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      onAvoid(null);
    };
  });

  return (
    <div
      class="hover-popover"
      aria-hidden="true"
      ref={(element) => {
        card = element;
      }}
    >
      <ObjectOverview summary={props.summary} />
    </div>
  );
}

export function ObjectOverview(props: {
  summary: ObjectSummary;
  expanded?: boolean;
}) {
  return (
    <>
      <div class="hover-popover-header">
        <strong>
          {props.summary.geometry.name ||
            `${itemKindNames[props.summary.geometry.kind]} (unnamed)`}
        </strong>
        <span class="hover-popover-chip">
          {itemKindNames[props.summary.geometry.kind]}
        </span>
        <Show when={props.summary.deduct}>
          <span class="hover-popover-chip">Deduct</span>
        </Show>
        <Show when={props.summary.reviewStatus}>
          {(status) => (
            <span class="hover-popover-chip">
              {reviewStatusLabel(status(), { short: true })}
            </span>
          )}
        </Show>
      </div>
      <div
        class={{
          'object-material-warning': !!props.summary.measurement.diagnostic,
        }}
      >
        {measurementText(props.summary.measurement, props.expanded)}
      </div>
      <Show
        when={props.summary.groups.length}
        fallback={<div class="object-material-warning">Not in a group</div>}
      >
        <div class="hover-popover-groups">
          <span>In:</span>
          <For each={props.summary.groups.slice(0, 2)}>
            {(group) => (
              <span class="hover-popover-group">
                <span style={{ background: group.color ?? '#94a3b8' }} />
                {group.name}
              </span>
            )}
          </For>
          <Show when={props.summary.groups.length > 2}>
            <span>+{props.summary.groups.length - 2}</span>
          </Show>
        </div>
      </Show>
      <ObjectMaterials summary={props.summary} compact={!props.expanded} />
    </>
  );
}
