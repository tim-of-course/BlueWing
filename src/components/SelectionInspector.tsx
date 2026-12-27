import { formatLength } from '../core/length';
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { Observation } from '../app/application';
import type { WorkspaceController } from '../app/contracts';
import { convertQuantity, measureGeometry } from '../core/geometry';
import {
  buildObjectSummary,
  indexOutputsByGeometry,
  itemKindNames,
} from '../core/object-summary';
import type { GeometryKind, Measurement, Unit } from '../core/types';
import { ObjectMaterials } from './canvas/HoverPopover';

interface Props {
  controller: WorkspaceController;
  onError: (message: string) => void;
  onDraftChange?: (dirty: boolean) => void;
  navigationDisabled?: boolean;
}

interface NameDraft {
  id: string;
  name: string;
  expected: Observation;
}

const metrics: Record<
  GeometryKind,
  { key: Exclude<keyof Measurement, 'diagnostic'>; label: string; unit: Unit }[]
> = {
  path: [{ key: 'length', label: 'Length', unit: 'ft' }],
  area: [
    { key: 'area', label: 'Area', unit: 'ft2' },
    { key: 'perimeter', label: 'Perimeter', unit: 'ft' },
  ],
  count: [{ key: 'count', label: 'Count', unit: 'ea' }],
};
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });

export default function SelectionInspector(props: Props) {
  const selected = createMemo(
    () => {
      const project = props.controller.project();
      return props.controller.selection().flatMap((id) => {
        const geometry = project?.geometries[id];
        return geometry ? [geometry] : [];
      });
    },
    { name: 'selectionInspector.objects' },
  );
  const single = () => (selected().length === 1 ? selected()[0] : undefined);
  const kind = createMemo(() => {
    const first = selected()[0];
    return first && selected().every((object) => object.kind === first.kind)
      ? first.kind
      : undefined;
  });
  const objectIndex = createMemo(
    () => indexOutputsByGeometry(props.controller.quantities()),
    { lazy: true, name: 'selectionInspector.objectIndex' },
  );
  const summary = createMemo(
    () => {
      const object = single();
      const project = props.controller.project();
      return object && project
        ? buildObjectSummary(project, objectIndex(), object.id)
        : null;
    },
    { name: 'selectionInspector.objectSummary' },
  );
  const measured = createMemo(
    () => {
      const current = summary();
      if (current) return [current.measurement];
      const project = props.controller.project();
      return project
        ? selected().map((object) => measureGeometry(project, object))
        : [];
    },
    { name: 'selectionInspector.measurements' },
  );
  const totals = createMemo(() => {
    const type = kind();
    return type
      ? metrics[type].map((metric) => {
          const values = measured().map((value) => value[metric.key]);
          const unavailable = values.some((value) => !value);
          const value = unavailable
            ? null
            : values.reduce(
                (sum, quantity) =>
                  sum +
                  (quantity ? convertQuantity(quantity, metric.unit).value : 0),
                0,
              );
          return { ...metric, value };
        })
      : [];
  });
  const diagnostics = createMemo(
    () => [
      ...new Set(
        measured().flatMap((value) =>
          value.diagnostic ? [value.diagnostic] : [],
        ),
      ),
    ],
    { name: 'selectionInspector.diagnostics' },
  );
  const unscaled = () => diagnostics().includes('Sheet is not calibrated');
  const groups = createMemo(() => {
    const object = single();
    // Count repeated selections, but each ID belongs to a group only once.
    const counts = new Map<string, number>();
    for (const { id } of selected()) counts.set(id, (counts.get(id) ?? 0) + 1);
    return Object.values(props.controller.project()?.groups ?? {}).map(
      (group) => {
        if (object)
          return {
            ...group,
            selectedMembers: group.geometryIds.includes(object.id) ? 1 : 0,
          };
        let selectedMembers = 0;
        for (const id of new Set(group.geometryIds))
          selectedMembers += counts.get(id) ?? 0;
        return { ...group, selectedMembers };
      },
    );
  });
  const [draft, setDraft] = createSignal<NameDraft | null>(null, {
    name: 'selectionInspector.nameDraft',
  });
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal('');
  const [groupId, setGroupId] = createSignal('');
  const disabled = () => pending() || props.controller.busy();
  createEffect(
    () => ({ dirty: !!draft(), notify: props.onDraftChange }),
    ({ dirty, notify }) => {
      notify?.(dirty);
    },
    { name: 'selectionInspector.draftStatus' },
  );
  const run = (action: () => Promise<unknown>) => {
    const report = props.onError;
    setPending(true);
    void action()
      .then(() => setError(''))
      .catch((cause: unknown) => {
        const message = cause instanceof Error ? cause.message : String(cause);
        setError(message);
        report(message);
      })
      .finally(() => setPending(false));
  };
  const changeMembership = (id: string, add: boolean) => {
    const controller = props.controller;
    const group = controller.project()?.groups[id];
    if (!group) return;
    const ids = selected().map((object) => object.id);
    run(() =>
      controller.setMembership(
        id,
        add
          ? [...new Set([...group.geometryIds, ...ids])]
          : group.geometryIds.filter((member) => !ids.includes(member)),
      ),
    );
  };

  return (
    <Show when={selected().length > 0}>
      <div class="stack">
        <section class="panel-section stack">
          <h3>
            <Show
              when={single()}
              fallback={<>{selected().length} items selected</>}
            >
              {(item) => <>{itemKindNames[item().kind]}</>}
            </Show>
          </h3>
          <Show when={single()}>
            {(object) => (
              <form
                class="stack"
                onSubmit={(event) => {
                  event.preventDefault();
                  const value = draft();
                  if (!value || disabled()) return;
                  run(async () => {
                    await props.controller.updateGeometry(
                      value.id,
                      { name: value.name },
                      value.expected,
                    );
                    setDraft(null);
                  });
                }}
              >
                <label class="field">
                  Item name
                  <input
                    value={
                      draft()?.id === object().id
                        ? draft()?.name
                        : object().name
                    }
                    disabled={disabled()}
                    onInput={(event) => {
                      const current = object();
                      const existing = draft();
                      setDraft({
                        id: current.id,
                        name: event.currentTarget.value,
                        expected:
                          existing?.id === current.id
                            ? existing.expected
                            : props.controller.observe(),
                      });
                    }}
                  />
                </label>
                <Show when={draft()}>
                  <div class="button-row">
                    <button class="primary" type="submit" disabled={disabled()}>
                      Save name
                    </button>
                    <button
                      type="button"
                      disabled={disabled()}
                      onClick={() => {
                        setDraft(null);
                        setError('');
                      }}
                    >
                      Cancel name edit
                    </button>
                  </div>
                </Show>
              </form>
            )}
          </Show>
          <Show when={selected().length > 1 && kind()}>
            {(type) => <p class="muted">Type: {itemKindNames[type()]}</p>}
          </Show>
          <Show
            when={kind()}
            fallback={
              <p class="hint">
                Mixed selection. Select items of one type to see combined
                measurements.
              </p>
            }
          >
            <For each={totals()}>
              {(metric) => (
                <div class="button-row">
                  <span>
                    {selected().length > 1
                      ? `Total ${metric.label.toLowerCase()}`
                      : metric.label}
                  </span>
                  <strong>
                    {metric.value === null
                      ? unscaled()
                        ? 'Scale not set'
                        : 'Unavailable'
                      : metric.unit === 'ft'
                        ? formatLength(metric.value)
                        : `${number.format(metric.value)} ${metric.unit === 'ft2' ? 'ft²' : metric.unit}`}
                  </strong>
                </div>
              )}
            </For>
          </Show>
          <For each={diagnostics()}>
            {(message) => (
              <p class="hint">
                {message === 'Sheet is not calibrated'
                  ? 'Scale not set. Set scale (R) to measure lengths and areas.'
                  : `${message}.`}
              </p>
            )}
          </For>
        </section>
        <section class="panel-section stack">
          <h3>Materials</h3>
          <Show
            when={summary()}
            fallback={
              <p class="muted">Select one item to see its materials.</p>
            }
          >
            {(item) => <ObjectMaterials summary={item()} />}
          </Show>
        </section>
        <section class="panel-section stack">
          <h3>Groups</h3>
          <Show
            when={groups().some((group) => group.selectedMembers > 0)}
            fallback={<p class="muted">Not in any group.</p>}
          >
            <For each={groups().filter((group) => group.selectedMembers > 0)}>
              {(group) => (
                <div class="stack">
                  <strong>{group.name}</strong>
                  <Show when={selected().length > 1}>
                    <span class="muted">
                      {group.selectedMembers} of {selected().length} selected
                      items
                    </span>
                  </Show>
                  <div class="button-row">
                    <Show when={group.selectedMembers < selected().length}>
                      <button
                        type="button"
                        disabled={disabled() || !!draft()}
                        onClick={() => {
                          changeMembership(group.id, true);
                        }}
                      >
                        Add the rest
                      </button>
                    </Show>
                    <button
                      type="button"
                      disabled={disabled() || !!draft()}
                      onClick={() => {
                        changeMembership(group.id, false);
                      }}
                    >
                      Remove from group
                    </button>
                    <button
                      type="button"
                      disabled={
                        disabled() || !!draft() || props.navigationDisabled
                      }
                      onClick={() => {
                        props.controller.setActiveGroupId(group.id);
                        props.controller.setSelection([]);
                      }}
                    >
                      Open group
                    </button>
                  </div>
                </div>
              )}
            </For>
          </Show>
          <Show
            when={groups().some(
              (group) => group.selectedMembers < selected().length,
            )}
            fallback={
              <p class="hint">
                {groups().length === 0
                  ? 'Create a group above to assign assemblies.'
                  : 'All selected items belong to every group.'}
              </p>
            }
          >
            <label class="field">
              Add selection to group
              <select
                value={groupId()}
                disabled={disabled() || !!draft()}
                onChange={(event) => setGroupId(event.currentTarget.value)}
              >
                <option value="">Choose group</option>
                <For
                  each={groups().filter(
                    (group) => group.selectedMembers < selected().length,
                  )}
                >
                  {(group) => <option value={group.id}>{group.name}</option>}
                </For>
              </select>
            </label>
            <button
              type="button"
              disabled={
                disabled() ||
                !!draft() ||
                !groups().some(
                  (group) =>
                    group.id === groupId() &&
                    group.selectedMembers < selected().length,
                )
              }
              onClick={() => {
                changeMembership(groupId(), true);
              }}
            >
              Add selection
            </button>
          </Show>
        </section>
        <Show when={pending()}>
          <p class="panel-section hint" role="status">
            Saving…
          </p>
        </Show>
        <Show when={error()}>
          <p class="panel-section warning" role="alert">
            {error()}
          </p>
        </Show>
      </div>
    </Show>
  );
}
