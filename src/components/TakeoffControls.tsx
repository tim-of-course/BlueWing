import ActionMenu from './ActionMenu';
import Icon from './WorkspaceIcon';
import { required, takeoffContext } from '../core/takeoffs';
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { WorkspaceController } from '../app/contracts';

export function TakeoffSelect(props: {
  controller: WorkspaceController;
  disabled: boolean;
  onSelect(id: string): void;
}) {
  return (
    <select
      aria-label="Active takeoff"
      title="Active takeoff — switching changes the plan, groups, quantities and review shown"
      value={required(props.controller.project() ?? undefined).takeoffId}
      disabled={props.disabled}
      onChange={(e) => {
        props.onSelect(e.currentTarget.value);
      }}
    >
      <For
        each={Object.values(
          required(props.controller.project() ?? undefined).takeoffs,
        )}
      >
        {(t) => (
          <option value={t.id}>
            {t.kind === 'main'
              ? 'Main'
              : `${t.name} · ${t.kind === 'phase' ? 'Phase' : 'Change order'}`}
          </option>
        )}
      </For>
    </select>
  );
}

export default function TakeoffControls(props: {
  controller: WorkspaceController;
  disabled: boolean;
}) {
  const [open, setOpen] = createSignal(false);
  const [deleteId, setDeleteId] = createSignal<string | null>(null, {
    name: 'takeoff.deleteConfirmation',
  });
  const [name, setName] = createSignal('');
  const [kind, setKind] = createSignal<'phase' | 'change-order'>('phase');
  const [sourceId, setSourceId] = createSignal('main');
  const [selected, setSelected] = createSignal<string[]>([]);
  const [direction, setDirection] = createSignal<'add' | 'deduct'>('add');
  const [error, setError] = createSignal('');
  const current = () => required(props.controller.project() ?? undefined);
  const takeoff = () => takeoffContext(current());
  const destinationId = createMemo(() => current().takeoffId);
  const sources = createMemo(
    () =>
      Object.values(current().takeoffs).filter((t) => t.id !== destinationId()),
    {
      name: 'takeoff.copySources',
      equals: (previous, next) =>
        previous.length === next.length &&
        previous.every(
          (t, index) => t.id === next[index]?.id && t.name === next[index].name,
        ),
    },
  );
  const effectiveSourceId = createMemo(
    () => sources().find((t) => t.id === sourceId())?.id ?? sources()[0]?.id,
  );
  const source = createMemo(() => {
    if (!open()) return null;
    const id = effectiveSourceId();
    return id ? props.controller.projectForTakeoff(id) : null;
  });
  createEffect(
    () => [effectiveSourceId(), destinationId()],
    () => {
      setSelected([]);
    },
    { name: 'takeoff.copySelection' },
  );
  const copyIds = createMemo(
    () => {
      const geometries = source()?.geometries;
      return geometries
        ? selected().filter((id) => Object.hasOwn(geometries, id))
        : [];
    },
    {
      name: 'takeoff.copyIds',
      equals: (previous, next) =>
        previous.length === next.length &&
        previous.every((id, index) => id === next[index]),
    },
  );
  const run = async (work: () => unknown) => {
    try {
      setError('');
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <div class="takeoff-switch">
      <TakeoffSelect
        controller={props.controller}
        disabled={props.disabled}
        onSelect={(id) => {
          setDeleteId(null);
          const controller = props.controller;
          void run(() => {
            controller.selectTakeoff(id);
          });
        }}
      />
      <ActionMenu
        label="Takeoffs"
        title="Manage phases and change orders"
        icon={<Icon name="settings" size={16} />}
        class="takeoff-options"
        disabled={props.disabled && !open()}
        keepOpen
        onOpenChange={(next) => {
          setDeleteId(null);
          setOpen(next);
        }}
      >
        <Show when={open()}>
          <section class="takeoff-controls" aria-label="Manage takeoffs">
            <p>
              Showing: {takeoff().name}. Phases and change orders share Main's
              sheets and scales.
            </p>
            <label>
              New takeoff name{' '}
              <input
                value={name()}
                onInput={(e) => setName(e.currentTarget.value)}
              />
            </label>
            <select
              aria-label="New takeoff kind"
              value={kind()}
              onChange={(e) =>
                setKind(e.currentTarget.value as 'phase' | 'change-order')
              }
            >
              <option value="phase">Phase</option>
              <option value="change-order">Change order</option>
            </select>
            <button
              type="button"
              disabled={props.disabled || !name().trim()}
              onClick={() => {
                void run(async () => {
                  const id = crypto.randomUUID();
                  await props.controller.execute({
                    name: 'takeoff.create',
                    payload: { id, name: name(), kind: kind() },
                  });
                  props.controller.selectTakeoff(id);
                });
              }}
            >
              Create takeoff
            </button>
            <button
              type="button"
              disabled={props.disabled || !name().trim()}
              onClick={() => {
                void run(() =>
                  props.controller.execute({
                    name: 'takeoff.rename',
                    payload: { id: takeoff().id, name: name() },
                  }),
                );
              }}
            >
              Rename takeoff
            </button>
            <Show when={takeoff().kind !== 'main'}>
              <Show
                when={deleteId() === takeoff().id}
                fallback={
                  <button
                    type="button"
                    disabled={props.disabled}
                    onClick={() => setDeleteId(takeoff().id)}
                  >
                    Delete “{takeoff().name}”…
                  </button>
                }
              >
                <div role="group" aria-label="Confirm takeoff deletion">
                  <p>
                    Delete “{takeoff().name}” and all its items, groups and
                    assemblies? You can undo this.
                  </p>
                  <button
                    type="button"
                    class="danger"
                    disabled={props.disabled}
                    onClick={() => {
                      const id = takeoff().id;
                      void run(async () => {
                        await props.controller.execute({
                          name: 'takeoff.delete',
                          payload: { id },
                        });
                        setDeleteId(null);
                        props.controller.selectTakeoff('main');
                      });
                    }}
                  >
                    Delete takeoff
                  </button>
                  <button type="button" onClick={() => setDeleteId(null)}>
                    Cancel
                  </button>
                </div>
              </Show>
            </Show>
            <label>
              Copy items from{' '}
              <select
                aria-label="Source takeoff"
                value={effectiveSourceId() ?? ''}
                onChange={(e) => setSourceId(e.currentTarget.value)}
              >
                <For each={sources()}>
                  {(t) => <option value={t.id}>{t.name}</option>}
                </For>
              </select>
            </label>
            <For each={Object.values(source()?.geometries ?? {})}>
              {(g) => (
                <label>
                  <input
                    type="checkbox"
                    checked={selected().includes(g.id)}
                    onChange={(e) =>
                      setSelected((ids) =>
                        e.currentTarget.checked
                          ? [...ids, g.id]
                          : ids.filter((id) => id !== g.id),
                      )
                    }
                  />
                  {g.name}
                </label>
              )}
            </For>
            <Show when={takeoff().kind === 'change-order'}>
              <select
                aria-label="Copy direction"
                value={direction()}
                onChange={(e) =>
                  setDirection(e.currentTarget.value as 'add' | 'deduct')
                }
              >
                <option value="add">Add</option>
                <option value="deduct">Deduct</option>
              </select>
            </Show>
            <button
              type="button"
              disabled={props.disabled || !copyIds().length}
              onClick={() => {
                const sourceTakeoffId = effectiveSourceId();
                const geometryIds = copyIds();
                if (!sourceTakeoffId || !geometryIds.length) return;
                void run(() =>
                  props.controller.execute({
                    name: 'takeoff.copyItems',
                    takeoffId: takeoff().id,
                    payload: {
                      sourceTakeoffId,
                      geometryIds,
                      direction:
                        takeoff().kind === 'change-order' ? direction() : 'add',
                    },
                  }),
                );
              }}
            >
              Copy selected items
            </button>
            <Show when={takeoff().kind === 'change-order'}>
              <p>
                For a changed wall, choose Deduct and copy the wall from Main.
                Then draw the replacement or copy it using Add.
              </p>
            </Show>
            <Show when={error()}>
              <p role="alert">{error()}</p>
            </Show>
            <button
              type="button"
              aria-label="Close takeoff controls"
              data-dismiss
            >
              Close
            </button>
          </section>
        </Show>
      </ActionMenu>
    </div>
  );
}
