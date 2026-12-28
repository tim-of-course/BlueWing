import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  untrack,
  Show,
} from 'solid-js';
import type { WorkspaceController } from '../app/contracts';
import type { Observation } from '../app/application';
import type { PlanSnippet, SourceReference } from '../core/review';
import { inspectReview, sourceEntity } from '../core/review';
import { resolveConstruction } from '../core/applied-assemblies';
import {
  reviewStatusLabel,
  reviewStatusOrder,
  type ReviewDisplayStatus,
} from './quantity-label';

export type ReviewMemory = {
  target: SourceReference | null;
  statusFilter: ReviewDisplayStatus | null;
};

const sourceKinds = {
  geometry: 'Drawn item',
  path: 'Path',
  area: 'Area',
  count: 'Count',
  wall: 'Wall',
  opening: 'Opening',
  assembly: 'Assembly',
  header: 'Header',
  ceiling: 'Ceiling',
};

export default function ReviewPanel(props: {
  initialSnippetId?: string | undefined;
  controller: WorkspaceController;
  onClose: () => void;
  onShowOnPlan: (ids: string[], groupId?: string) => void;
  initialStatusFilter?: ReviewDisplayStatus | undefined;
  initialTarget?: SourceReference | undefined;
  onRemember?: (state: ReviewMemory) => void;
  onError: (message: string) => void;
  onDraftChange?: (dirty: boolean) => void;
}) {
  const initialSnippetId = untrack(() => props.initialSnippetId);
  const initialTarget = untrack(() => props.initialTarget ?? null);
  const [statusFilter, setStatusFilter] = createSignal(
    untrack(() => props.initialStatusFilter ?? null),
    { name: 'review.statusFilter' },
  );
  const [tab, setTab] = createSignal<'review' | 'snippets'>('review');
  const [target, setTarget] = createSignal(initialTarget, {
    name: 'review.target',
  });
  const [draft, setDraft] = createSignal<PlanSnippet | null>(null);
  const [dirty, setDirty] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal('');
  const [image, setImage] = createSignal<{
    src: string;
    bounds: PlanSnippet['bounds'];
    picking: boolean;
  }>();
  const [loading, setLoading] = createSignal(false);
  const [annotation, setAnnotation] = createSignal('');
  const [filter, setFilter] = createSignal('');
  const [linkSource, setLinkSource] = createSignal('');
  let expected: Observation | undefined = initialTarget
    ? untrack(() => props.controller.observe())
    : undefined;
  let imageRequest = 0;
  let corner: { x: number; y: number } | undefined;
  const construction = createMemo(() => {
    const project = props.controller.project();
    return project ? resolveConstruction(project, 'read') : undefined;
  });
  const review = createMemo(() => {
    const project = props.controller.project();
    return project ? inspectReview(project) : null;
  });
  function sourceMark(source: SourceReference) {
    return review()?.marks.find(
      (mark) =>
        mark.target.kind === source.kind && mark.target.id === source.id,
    );
  }
  const [note, setNote] = createSignal(
    untrack(() =>
      initialTarget ? (sourceMark(initialTarget)?.note ?? '') : '',
    ),
    { name: 'review.note' },
  );
  function sourceDetails(source: SourceReference) {
    const project = props.controller.project();
    const item = project
      ? (sourceEntity(project, source, construction()) as
          { name?: string; geometryId?: string; wallId?: string } | undefined)
      : undefined;
    const geometryId =
      source.kind === 'geometry'
        ? source.id
        : (item?.geometryId ??
          (item?.wallId
            ? construction()?.walls[item.wallId]?.geometryId
            : undefined));
    const geometry = geometryId ? project?.geometries[geometryId] : undefined;
    const kind =
      sourceKinds[
        source.kind === 'geometry'
          ? (geometry?.kind ?? 'geometry')
          : source.kind
      ];
    return {
      kind,
      name: item?.name || geometry?.name || (item ? kind : 'Deleted item'),
      geometry,
    };
  }
  function sourceLabel(source: SourceReference): string {
    const { kind, name } = sourceDetails(source);
    return `${kind} · ${name}`;
  }
  const selectedSource = createMemo(() => {
    const source = target();
    return source ? sourceDetails(source) : undefined;
  });
  const sourceChoices = createMemo(() => {
    const project = props.controller.project();
    const data = construction();
    return (
      [
        ['geometry', project?.geometries],
        ['wall', data?.walls],
        ['opening', data?.openings],
        ['header', data?.headers],
        ['assembly', project?.recipes],
        ['ceiling', data?.ceilings],
      ] as const
    ).flatMap(([kind, records]) =>
      Object.keys(records ?? {}).map((id) => ({ kind, id })),
    );
  });
  const reviewRows = createMemo(
    () => {
      const rows = reviewStatusOrder.map((status) => ({
        status,
        items: [] as {
          target: SourceReference;
          status: ReviewDisplayStatus;
          note: string;
        }[],
      }));
      const byStatus = new Map(
        rows.map(({ status, items }) => [status, items]),
      );
      for (const mark of review()?.marks ?? [])
        byStatus.get(mark.effectiveStatus)?.push({
          target: mark.target,
          status: mark.effectiveStatus,
          note: mark.note,
        });
      for (const target of review()?.unreviewed ?? [])
        byStatus
          .get('unreviewed')
          ?.push({ target, status: 'unreviewed', note: '' });
      return rows;
    },
    { name: 'review.statusGroups' },
  );
  const rows = createMemo(
    () => {
      const status = statusFilter();
      const query = filter().trim().toLowerCase();
      return reviewRows().flatMap((group) =>
        !status || group.status === status
          ? group.items.filter(
              (row) =>
                !query ||
                `${sourceLabel(row.target)} ${row.target.id} ${reviewStatusLabel(row.status)} ${row.note}`
                  .toLowerCase()
                  .includes(query),
            )
          : [],
      );
    },
    { name: 'review.filteredRows' },
  );
  createEffect(
    () => ({ dirty: dirty(), notify: props.onDraftChange }),
    (value) => {
      value.notify?.(value.dirty);
    },
  );
  function run(action: () => Promise<unknown>, shouldReport = () => true) {
    const report = props.onError;
    setError('');
    void action().catch((cause: unknown) => {
      if (!shouldReport()) return;
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      report(message);
    });
  }
  function runSave(action: () => Promise<unknown>) {
    if (saving()) return;
    run(async () => {
      setSaving(true);
      try {
        await action();
      } finally {
        setSaving(false);
      }
    });
  }
  function selectSource(source: SourceReference) {
    const project = props.controller.project();
    if (!project) return;
    setTarget(source);
    setNote(sourceMark(source)?.note ?? '');
    expected = props.controller.observe();
    setDirty(false);
  }
  function showSource(geometryId: string) {
    const project = props.controller.project();
    if (!project) return;
    const group = Object.values(project.groups).find((candidate) =>
      candidate.geometryIds.includes(geometryId),
    );
    props.onRemember?.({ target: target(), statusFilter: statusFilter() });
    props.onShowOnPlan([geometryId], group?.id);
    props.onClose();
  }
  const constructionProblems = createMemo(
    () =>
      (props.controller.construction()?.diagnostics ?? []).map((problem) => {
        const reference: SourceReference | undefined = problem.wallId
          ? { kind: 'wall', id: problem.wallId }
          : problem.ceilingId
            ? { kind: 'ceiling', id: problem.ceilingId }
            : undefined;
        const details = reference ? sourceDetails(reference) : undefined;
        const geometry = problem.geometryId
          ? props.controller.project()?.geometries[problem.geometryId]
          : details?.geometry;
        return {
          name: details?.name || geometry?.name || 'Project',
          geometryId: geometry?.id,
          message: problem.message,
        };
      }),
    { name: 'review.constructionProblems' },
  );
  async function mark(status: 'reviewed' | 'question' | 'needs-review') {
    const source = target();
    if (!source) return;
    const existing = sourceMark(source);
    await props.controller.execute(
      {
        name: 'review.mark',
        payload: {
          id: existing?.id ?? crypto.randomUUID(),
          target: source,
          status,
          note: note(),
        },
      },
      expected,
    );
    expected = props.controller.observe();
    setDirty(false);
  }
  function update(patch: Partial<PlanSnippet>) {
    setDraft((current) => (current ? { ...current, ...patch } : null));
    setDirty(true);
  }
  onSettled(() => {
    const snippet =
      initialSnippetId &&
      props.controller.project()?.review?.snippets[initialSnippetId];
    if (snippet) {
      setTab('snippets');
      begin(snippet);
    }
    return () => {
      imageRequest++;
    };
  });
  function invalidatePreview() {
    imageRequest++;
    setLoading(false);
    setImage(undefined);
    corner = undefined;
  }
  function begin(snippet?: PlanSnippet) {
    const project = props.controller.project();
    const sheet = project?.sheets[props.controller.activeSheetId() ?? ''];
    if (!project || (!sheet && !snippet)) return;
    const ids = props.controller
      .selection()
      .filter((id) => project.geometries[id]?.sheetId === sheet?.id);
    const points = ids.flatMap((id) => project.geometries[id]?.points ?? []);
    const x = Math.max(0, Math.min(...points.map((p) => p.x)) - 24);
    const y = Math.max(0, Math.min(...points.map((p) => p.y)) - 24);
    const bounds =
      sheet && points.length
        ? {
            x,
            y,
            width: Math.min(
              sheet.width - x,
              Math.max(...points.map((p) => p.x)) + 24 - x,
            ),
            height: Math.min(
              sheet.height - y,
              Math.max(...points.map((p) => p.y)) + 24 - y,
            ),
          }
        : { x: 0, y: 0, width: sheet?.width ?? 1, height: sheet?.height ?? 1 };
    setDraft(
      structuredClone(
        snippet ?? {
          id: crypto.randomUUID(),
          name: 'Plan detail',
          sheetId: sheet?.id ?? '',
          bounds,
          geometryIds: ids,
          sources: target()
            ? [target() as SourceReference]
            : ids.map((id) => ({ kind: 'geometry' as const, id })),
          annotations: [],
          note: '',
        },
      ),
    );
    expected = props.controller.observe();
    setDirty(!snippet);
    invalidatePreview();
  }
  function preview(full = false) {
    const controller = props.controller;
    const snippet = draft();
    const project = controller.project();
    if (!snippet || !project) return;
    invalidatePreview();
    const request = imageRequest;
    setLoading(true);
    run(
      async () => {
        try {
          if (full) {
            const sheet = project.sheets[snippet.sheetId];
            if (!sheet) throw new Error('Sheet not found');
            const bounds = {
              x: 0,
              y: 0,
              width: sheet.width,
              height: sheet.height,
            };
            const canvas = await controller.renderSheet(sheet, 1200);
            try {
              if (request === imageRequest) {
                setImage({
                  src: canvas.toDataURL('image/png'),
                  bounds,
                  picking: true,
                });
              }
            } finally {
              canvas.width = canvas.height = 0;
            }
          } else {
            const bounds = { ...snippet.bounds };
            const src = await controller.renderSnippet(snippet);
            if (request === imageRequest)
              setImage({ src, bounds, picking: false });
          }
        } finally {
          if (request === imageRequest) setLoading(false);
        }
      },
      () => request === imageRequest,
    );
  }
  function imagePoint(event: PointerEvent) {
    const element =
      event.currentTarget instanceof HTMLElement
        ? event.currentTarget.querySelector('img')
        : null;
    const rect = element?.getBoundingClientRect();
    const bounds = image()?.bounds;
    if (!rect?.width || !rect.height || !bounds) return undefined;
    return {
      x:
        bounds.x +
        Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) *
          bounds.width,
      y:
        bounds.y +
        Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)) *
          bounds.height,
    };
  }
  return (
    <fieldset class="stack panel-fieldset" disabled={saving()}>
      <div class="panel-heading">
        <div>
          <h2>Takeoff review</h2>
          <p>
            Mark items reviewed as you check them. Editing a reviewed item
            automatically flags it &quot;Changed since reviewed&quot;.
          </p>
        </div>
        <button
          type="button"
          disabled={dirty() || props.controller.busy()}
          onClick={() => {
            props.onClose();
          }}
        >
          Close
        </button>
      </div>
      <div class="button-row">
        <button
          type="button"
          disabled={dirty()}
          aria-pressed={tab() === 'review' ? 'true' : 'false'}
          class={{ active: tab() === 'review' }}
          onClick={() => setTab('review')}
        >
          Review status
        </button>
        <button
          type="button"
          disabled={dirty()}
          aria-pressed={tab() === 'snippets' ? 'true' : 'false'}
          class={{ active: tab() === 'snippets' }}
          onClick={() => setTab('snippets')}
        >
          Plan snippets
        </button>
      </div>
      <Show when={error()}>
        <p role="alert" class="error-banner">
          {error()}
        </p>
      </Show>
      <Show when={tab() === 'review'}>
        <div class="review-columns">
          <div>
            <label class="field">
              Filter review items
              <input
                type="search"
                value={filter()}
                onInput={(e) => setFilter(e.currentTarget.value)}
              />
            </label>
            <div
              class="button-row"
              role="group"
              aria-label="Filter by review status"
            >
              <For each={reviewRows()} keyed={(group) => group.status}>
                {(group) => (
                  <button
                    type="button"
                    aria-pressed={
                      statusFilter() === group().status ? 'true' : 'false'
                    }
                    class={{ active: statusFilter() === group().status }}
                    onClick={() => {
                      const status = group().status;
                      const next = statusFilter() === status ? null : status;
                      setStatusFilter(next);
                      props.onRemember?.({
                        target: target(),
                        statusFilter: next,
                      });
                    }}
                  >
                    {reviewStatusLabel(group().status)} {group().items.length}
                  </button>
                )}
              </For>
            </div>
            <Show when={review()?.complete}>
              <p>Everything is reviewed.</p>
            </Show>
            <div class="review-list">
              <For
                each={rows().slice(0, 300)}
                keyed={(row) => `${row.target.kind}:${row.target.id}`}
                fallback={
                  <Show when={statusFilter() || filter().trim()}>
                    <p>No items match this filter.</p>
                  </Show>
                }
              >
                {(row) => (
                  <div class="review-row">
                    <button
                      type="button"
                      disabled={dirty()}
                      aria-pressed={
                        target()?.kind === row().target.kind &&
                        target()?.id === row().target.id
                          ? 'true'
                          : 'false'
                      }
                      onClick={() => {
                        const next = row().target;
                        selectSource(next);
                        props.onRemember?.({
                          target: next,
                          statusFilter: statusFilter(),
                        });
                      }}
                    >
                      {sourceLabel(row().target)}
                    </button>
                    <span>{reviewStatusLabel(row().status)}</span>
                  </div>
                )}
              </For>
            </div>
            <Show when={rows().length > 300}>
              <p>Showing 300 items. Filter to narrow the list.</p>
            </Show>
          </div>
          <div class="stack">
            <Show when={target()} fallback={<p>Select an item to review.</p>}>
              {(source) => (
                <>
                  <h3>
                    {selectedSource()?.kind} · {selectedSource()?.name}
                  </h3>
                  <label class="field">
                    Review note
                    <textarea
                      value={note()}
                      onInput={(e) => {
                        setNote(e.currentTarget.value);
                        setDirty(true);
                      }}
                    />
                  </label>
                  <div class="button-row">
                    <button
                      type="button"
                      onClick={() => {
                        runSave(() => mark('reviewed'));
                      }}
                    >
                      Mark reviewed
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        runSave(() => mark('question'));
                      }}
                    >
                      Needs clarification
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        runSave(() => mark('needs-review'));
                      }}
                    >
                      Flag for review
                    </button>
                  </div>
                  <div class="button-row">
                    <Show when={selectedSource()?.geometry}>
                      {(geometry) => (
                        <button
                          type="button"
                          title="Show on plan"
                          disabled={dirty()}
                          onClick={() => {
                            showSource(geometry().id);
                          }}
                        >
                          Show on plan
                        </button>
                      )}
                    </Show>
                    <button
                      type="button"
                      disabled={dirty()}
                      onClick={() => {
                        setTab('snippets');
                        begin();
                      }}
                    >
                      Attach plan snippet
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        selectSource(source());
                      }}
                    >
                      Discard note edits
                    </button>
                  </div>
                </>
              )}
            </Show>
            <h3>Construction problems</h3>
            <For each={constructionProblems()}>
              {(item) => (
                <p class="warning">
                  <Show
                    when={item.geometryId}
                    fallback={`${item.name}: ${item.message}`}
                  >
                    {(geometryId) => (
                      <button
                        type="button"
                        title="Show on plan"
                        disabled={dirty()}
                        onClick={() => {
                          showSource(geometryId());
                        }}
                      >
                        {item.name}: {item.message}
                      </button>
                    )}
                  </Show>
                </p>
              )}
            </For>
            <Show when={!constructionProblems().length}>
              <p>No construction problems.</p>
            </Show>
          </div>
        </div>
      </Show>
      <Show when={tab() === 'snippets'}>
        <div class="review-columns">
          <div>
            <button
              type="button"
              disabled={dirty()}
              onClick={() => {
                begin();
              }}
            >
              New snippet from selection
            </button>
            <div class="review-list">
              <For each={review()?.snippets ?? []}>
                {(snippet) => (
                  <div class="review-row">
                    <button
                      type="button"
                      disabled={dirty()}
                      onClick={() => {
                        begin(snippet);
                      }}
                    >
                      {snippet.name}
                    </button>
                  </div>
                )}
              </For>
            </div>
          </div>
          <Show
            when={draft()}
            fallback={
              <p>
                Select drawing objects, then create a snippet, or open a saved
                snippet.
              </p>
            }
          >
            {(snippet) => (
              <div class="stack">
                <label class="field">
                  Snippet name
                  <input
                    value={snippet().name}
                    onInput={(e) => {
                      update({ name: e.currentTarget.value });
                    }}
                  />
                </label>
                <label class="field">
                  Source sheet
                  <select
                    value={snippet().sheetId}
                    onChange={(event) => {
                      const sheet =
                        props.controller.project()?.sheets[
                          event.currentTarget.value
                        ];
                      if (!sheet) return;
                      update({
                        sheetId: sheet.id,
                        bounds: {
                          x: 0,
                          y: 0,
                          width: sheet.width,
                          height: sheet.height,
                        },
                        geometryIds: [],
                        annotations: [],
                      });
                      invalidatePreview();
                    }}
                  >
                    <For
                      each={Object.values(
                        props.controller.project()?.sheets ?? {},
                      )}
                    >
                      {(sheet) => (
                        <option value={sheet.id}>{sheet.name}</option>
                      )}
                    </For>
                  </select>
                </label>
                <label class="field">
                  Detail note
                  <textarea
                    value={snippet().note}
                    onInput={(e) => {
                      update({ note: e.currentTarget.value });
                    }}
                  />
                </label>
                <details>
                  <summary>Exact crop (page units)</summary>
                  <div class="snippet-fields">
                    <For each={['x', 'y', 'width', 'height'] as const}>
                      {(field) => (
                        <label class="field">
                          {field} (page units)
                          <input
                            type="number"
                            step="any"
                            value={snippet().bounds[field]}
                            onInput={(e) => {
                              update({
                                bounds: {
                                  ...snippet().bounds,
                                  [field]: e.currentTarget.valueAsNumber,
                                },
                              });
                            }}
                          />
                        </label>
                      )}
                    </For>
                  </div>
                </details>
                <fieldset class="construction-section">
                  <legend>Linked takeoff items</legend>
                  <For each={snippet().sources}>
                    {(source) => (
                      <div class="button-row">
                        <span>{sourceLabel(source)}</span>
                        <button
                          type="button"
                          onClick={() => {
                            update({
                              sources: snippet().sources.filter(
                                (item) =>
                                  item.kind !== source.kind ||
                                  item.id !== source.id,
                              ),
                            });
                          }}
                        >
                          Remove link
                        </button>
                      </div>
                    )}
                  </For>
                  <label class="field">
                    Link source
                    <select
                      value={linkSource()}
                      onChange={(event) =>
                        setLinkSource(event.currentTarget.value)
                      }
                    >
                      <option value="">Choose a takeoff item</option>
                      <For each={sourceChoices()}>
                        {(source) => (
                          <option value={JSON.stringify(source)}>
                            {sourceLabel(source)}
                          </option>
                        )}
                      </For>
                    </select>
                  </label>
                  <button
                    type="button"
                    disabled={!linkSource()}
                    onClick={() => {
                      const source = JSON.parse(
                        linkSource(),
                      ) as SourceReference;
                      if (
                        !snippet().sources.some(
                          (item) =>
                            item.kind === source.kind && item.id === source.id,
                        )
                      )
                        update({ sources: [...snippet().sources, source] });
                      setLinkSource('');
                    }}
                  >
                    Add source link
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      update({
                        geometryIds: props.controller
                          .selection()
                          .filter(
                            (id) =>
                              props.controller.project()?.geometries[id]
                                ?.sheetId === snippet().sheetId,
                          ),
                      });
                    }}
                  >
                    Highlight selected drawing
                  </button>
                </fieldset>
                <div class="button-row">
                  <button
                    type="button"
                    disabled={loading()}
                    onClick={() => {
                      preview(true);
                    }}
                  >
                    Pick region on sheet
                  </button>
                  <button
                    type="button"
                    disabled={loading()}
                    onClick={() => {
                      preview();
                    }}
                  >
                    Preview snippet
                  </button>
                </div>
                <Show when={loading()}>
                  <p role="status">Rendering plan…</p>
                </Show>
                <Show when={image()}>
                  <p class="hint">
                    {image()?.picking
                      ? 'Drag across the plan to choose a crop. You can also enter bounds above.'
                      : 'Enter a callout below, then click its position in the preview.'}
                  </p>
                  <button
                    type="button"
                    class="snippet-picker"
                    aria-label="Plan snippet crop and callout position"
                    onPointerDown={(event) => {
                      if (saving()) return;
                      corner = imagePoint(event);
                      event.currentTarget.setPointerCapture(event.pointerId);
                    }}
                    onPointerUp={(event) => {
                      const end = imagePoint(event);
                      const start = corner;
                      corner = undefined;
                      if (saving() || !end || !start) return;
                      if (image()?.picking) {
                        const width = Math.abs(end.x - start.x),
                          height = Math.abs(end.y - start.y);
                        if (width > 1 && height > 1) {
                          update({
                            bounds: {
                              x: Math.min(start.x, end.x),
                              y: Math.min(start.y, end.y),
                              width,
                              height,
                            },
                            annotations: [],
                          });
                          invalidatePreview();
                        }
                      } else if (annotation().trim()) {
                        update({
                          annotations: [
                            ...snippet().annotations,
                            {
                              points: [end],
                              label: annotation(),
                              color: '#ef4444',
                            },
                          ],
                        });
                        setAnnotation('');
                      }
                    }}
                  >
                    <img
                      class="snippet-image"
                      src={image()?.src}
                      alt="Highlighted plan snippet preview"
                      draggable="false"
                    />
                  </button>
                </Show>
                <label class="field">
                  Callout text
                  <input
                    value={annotation()}
                    onInput={(e) => setAnnotation(e.currentTarget.value)}
                  />
                </label>
                <For each={snippet().annotations}>
                  {(item, index) => (
                    <div class="button-row">
                      <span>{item.label}</span>
                      <button
                        type="button"
                        onClick={() => {
                          update({
                            annotations: snippet().annotations.filter(
                              (_, i) => i !== index(),
                            ),
                          });
                        }}
                      >
                        Remove callout
                      </button>
                    </div>
                  )}
                </For>
                <div class="button-row">
                  <button
                    type="button"
                    disabled={props.controller.busy()}
                    onClick={() => {
                      runSave(async () => {
                        await props.controller.execute(
                          { name: 'snippet.put', payload: snippet() },
                          expected,
                        );
                        expected = props.controller.observe();
                        setDirty(false);
                      });
                    }}
                  >
                    Save snippet
                  </button>
                  <button
                    type="button"
                    disabled={
                      dirty() ||
                      !props.controller.project()?.review?.snippets[
                        snippet().id
                      ]
                    }
                    onClick={() => {
                      run(() => props.controller.exportSnippet(snippet().id));
                    }}
                  >
                    Export PNG
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setDraft(null);
                      setDirty(false);
                      invalidatePreview();
                    }}
                  >
                    Cancel edits
                  </button>
                  <button
                    type="button"
                    disabled={
                      dirty() ||
                      !props.controller.project()?.review?.snippets[
                        snippet().id
                      ]
                    }
                    onClick={() => {
                      runSave(async () => {
                        invalidatePreview();
                        await props.controller.execute(
                          {
                            name: 'snippet.delete',
                            payload: { id: snippet().id },
                          },
                          expected,
                        );
                        setDraft(null);
                      });
                    }}
                  >
                    Delete snippet
                  </button>
                </div>
              </div>
            )}
          </Show>
        </div>
      </Show>
    </fieldset>
  );
}
