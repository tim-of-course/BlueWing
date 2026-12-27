import { createSignal, For, onCleanup, Show, untrack } from 'solid-js';
import { api, retry } from './api';
import { draftPreview } from './draft-preview';
import type { AgentDraft, DraftReview } from './protocol';
import type { CloudStorage } from './storage';

interface Loaded {
  data: DraftReview;
  preview?: Awaited<ReturnType<typeof draftPreview>>;
}

export default function AgentDrafts(props: {
  cloud: CloudStorage;
  projectId: string;
  liveRevision: number | undefined;
}) {
  const cloud = untrack(() => props.cloud);
  // The parent keys this panel by project. Each action belongs to that project,
  // even if the editor switches while an authorization check is in flight.
  const projectId = untrack(() => props.projectId);
  const [items, setItems] = createSignal<AgentDraft[]>([]);
  const [choice, setChoice] = createSignal('');
  const [loaded, setLoaded] = createSignal<Loaded | null>(null);
  const [confirm, setConfirm] = createSignal(false);
  const [warning, setWarning] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [message, setMessage] = createSignal('');
  const [error, setError] = createSignal('');
  const [sheet, setSheet] = createSignal(0);
  const [image, setImage] = createSignal('');
  const [proposed, setProposed] = createSignal(true);
  const [impact, setImpact] = createSignal<string[]>([]);
  const path = 'projects/' + projectId + '/proposals';
  let currentUrl = '';
  const abort = new AbortController();
  const active = () => !abort.signal.aborted;
  const clearImage = () => {
    if (currentUrl) URL.revokeObjectURL(currentUrl);
    currentUrl = '';
    setImage('');
  };
  onCleanup(() => {
    abort.abort();
    if (currentUrl) URL.revokeObjectURL(currentUrl);
  });
  const reset = (id: string) => {
    setChoice(id);
    setLoaded(null);
    setConfirm(false);
    setWarning(false);
    setError('');
    setMessage('');
    setSheet(0);
    setImpact([]);
    clearImage();
  };
  const run = (action: () => Promise<void>) => {
    if (busy()) return;
    setBusy(true);
    setError('');
    setMessage('');
    void action()
      .catch((e: unknown) => {
        if (active())
          setError(e instanceof Error ? e.message : 'Review failed');
      })
      .finally(() => {
        if (active()) setBusy(false);
      });
  };
  const list = async () => {
    const drafts = await retry(() => api<AgentDraft[]>(path));
    if (!active()) return;
    setItems(drafts);
    reset(drafts[0]?.id ?? '');
  };
  const inspect = () => {
    const id = choice();
    run(async () => {
      reset(id);
      const data = await retry(() => api<DraftReview>(path + '/' + id));
      if (!active()) return;
      // Keep a revision-bound discard available if the live project
      // advances while the browser prepares the comparison. Apply still
      // requires a current, successfully prepared preview.
      setLoaded({ data });
      if ('conflict' in data || !data.changed) return;
      const preview = await draftPreview(cloud, projectId, data);
      if (active()) setLoaded({ data, preview });
    });
  };
  const stale = (view: Loaded) =>
    'liveRevision' in view.data &&
    view.data.liveRevision !== props.liveRevision;
  const showImage = (view: Loaded, next: boolean) => {
    const index = sheet();
    run(async () => {
      const file = await view.preview?.image(index, next);
      if (!file || !active()) return;
      clearImage();
      currentUrl = URL.createObjectURL(file);
      setImage(currentUrl);
      setProposed(next);
    });
  };
  const decide = (view: Loaded, action: 'apply' | 'discard') => {
    const { data } = view;
    if (action === 'discard' && !confirm()) {
      setConfirm(true);
      return;
    }
    const target = path + '/' + data.work.id + '/' + action;
    const input = {
      operationId: crypto.randomUUID(),
      expectedRevision: data.revision,
      ...('liveRevision' in data
        ? { expectedLiveRevision: data.liveRevision }
        : {}),
      attempt: data.work.ticket?.attempt,
      acceptWarnings: warning(),
    };
    run(async () => {
      await retry(() => api(target, 'POST', input));
      cloud.refresh();
      reset('');
      await list();
      setMessage(action === 'apply' ? 'Draft applied.' : 'Draft discarded.');
    });
  };
  const save = (view: Loaded) => {
    if (!('patch' in view.data)) return;
    const link = document.createElement('a');
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(view.data.patch, null, 2)], {
        type: 'application/json',
      }),
    );
    link.href = url;
    link.download = 'proposal-' + view.data.work.id + '.json';
    link.click();
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 60000);
  };
  return (
    <details
      class="cloud-drafts"
      onToggle={(e) => {
        if (e.currentTarget.open) run(list);
      }}
    >
      <summary>Review agent drafts</summary>
      <div class="cloud-row">
        <select
          aria-label="Agent draft"
          disabled={busy() || !items().length}
          value={choice()}
          onChange={(e) => {
            reset(e.currentTarget.value);
          }}
        >
          <For
            each={items()}
            fallback={<option value="">No open drafts</option>}
          >
            {(item) => (
              <option value={item.id}>
                {item.agent} · {item.scope}
                {item.ticket ? ' · ' + item.ticket.state : ''}
              </option>
            )}
          </For>
        </select>
        <button
          type="button"
          disabled={busy()}
          onClick={() => {
            run(list);
          }}
        >
          Refresh
        </button>
        <button type="button" disabled={busy() || !choice()} onClick={inspect}>
          Review
        </button>
      </div>
      <Show when={loaded()}>
        {(view) => {
          const data = () => view().data;
          const warnings = () => {
            const d = data();
            return 'warnings' in d ? d.warnings : [];
          };
          const ready = () =>
            !data().work.ticket || data().work.ticket?.state === 'ready';
          const review = () => view().preview;
          return (
            <div class="draft-review">
              <strong>
                {data().work.agent} · {data().work.scope}
              </strong>
              <small>
                Draft {data().revision} · Started at revision{' '}
                {data().work.baseRevision} ·{' '}
                {ready() ? 'Private until applied' : 'Queue item is not ready'}
              </small>
              <Show when={data().work.ticket?.note}>
                {(note) => <p>{note()}</p>}
              </Show>
              <Show
                when={review()}
                fallback={
                  <p>
                    {(() => {
                      const d = data();
                      return 'conflict' in d
                        ? d.conflict
                        : d.changed
                          ? busy()
                            ? 'Preparing preview…'
                            : 'Preview unavailable. Review again or discard this draft.'
                          : 'No changes to apply.';
                    })()}
                  </p>
                }
              >
                {(preview) => (
                  <>
                    <ul aria-label="Proposed changes">
                      <For each={preview().changes.slice(0, 60)}>
                        {(change) => <li>{change}</li>}
                      </For>
                    </ul>
                    <Show when={preview().changes.length > 60}>
                      <small>
                        First 60 changes shown. Download the full list before
                        deciding.
                      </small>
                    </Show>
                    <Show when={preview().sheets.length}>
                      <div class="cloud-row">
                        <select
                          aria-label="Preview sheet"
                          disabled={busy()}
                          value={String(sheet())}
                          onChange={(e) => {
                            clearImage();
                            setSheet(Number(e.currentTarget.value));
                          }}
                        >
                          <For each={preview().sheets}>
                            {(item, index) => (
                              <option value={String(index())}>
                                {item.name}
                              </option>
                            )}
                          </For>
                        </select>
                        <button
                          type="button"
                          disabled={busy()}
                          onClick={() => {
                            showImage(view(), !image() || !proposed());
                          }}
                        >
                          {image() && proposed()
                            ? 'Show current'
                            : 'Show proposed'}
                        </button>
                      </div>
                      <Show when={image()}>
                        {(url) => (
                          <figure>
                            <img src={url()} alt="Draft comparison" />
                            <figcaption>
                              {proposed() ? 'Proposed' : 'Current at review'}
                            </figcaption>
                          </figure>
                        )}
                      </Show>
                    </Show>
                    <div class="cloud-row">
                      <button
                        type="button"
                        disabled={busy()}
                        onClick={() => {
                          save(view());
                        }}
                      >
                        Download changes
                      </button>
                      <Show when={preview().impact}>
                        {(calc) => (
                          <button
                            type="button"
                            disabled={busy()}
                            onClick={() => {
                              run(async () => {
                                setImpact(await calc()(abort.signal));
                              });
                            }}
                          >
                            Check quantities
                          </button>
                        )}
                      </Show>
                    </div>
                    <Show when={impact().length}>
                      <ul aria-label="Quantity impact">
                        <For each={impact()}>{(line) => <li>{line}</li>}</For>
                      </ul>
                    </Show>
                    <Show when={warnings().length}>
                      <ul class="draft-caution">
                        <For each={warnings()}>{(line) => <li>{line}</li>}</For>
                      </ul>
                      <label class="cloud-check">
                        <input
                          type="checkbox"
                          checked={warning()}
                          onChange={(e) => setWarning(e.currentTarget.checked)}
                        />
                        I reviewed the possible duplicates
                      </label>
                    </Show>
                    <Show when={stale(view())}>
                      <p>Live project changed. Review again.</p>
                    </Show>
                  </>
                )}
              </Show>
              <div class="cloud-row">
                <button
                  type="button"
                  class="danger"
                  disabled={busy()}
                  onClick={() => {
                    decide(view(), 'discard');
                  }}
                >
                  {confirm() ? 'Confirm discard' : 'Discard draft'}
                </button>
                <button
                  type="button"
                  disabled={
                    busy() ||
                    !review() ||
                    !ready() ||
                    stale(view()) ||
                    !!(warnings().length && !warning())
                  }
                  onClick={() => {
                    decide(view(), 'apply');
                  }}
                >
                  Apply draft
                </button>
              </div>
            </div>
          );
        }}
      </Show>
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
      <Show when={message()}>
        <p role="status">{message()}</p>
      </Show>
    </details>
  );
}
