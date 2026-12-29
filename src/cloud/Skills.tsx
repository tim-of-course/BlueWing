import { createEffect, createSignal, For, onSettled, Show } from 'solid-js';
import { api } from './api';
import type { Skill, SkillInfo } from './protocol';
import { formatSkill, parseSkill, skillLimits } from './skill-file';

type Draft = Pick<Skill, 'name' | 'description' | 'content' | 'revision'>;

/** Instructions every agent connected to this organization reads. */
export default function Skills(props: { owner: boolean }) {
  const [skills, setSkills] = createSignal<SkillInfo[]>();
  const [draft, setDraft] = createSignal<Draft>();
  const [busy, setBusy] = createSignal(false);
  const [confirm, setConfirm] = createSignal('');
  const [error, setError] = createSignal('');
  let picker: HTMLInputElement | undefined;
  let editorTitle: HTMLHeadingElement | undefined;
  let alert: HTMLDivElement | undefined;
  createEffect(
    draft,
    (current, previous) => {
      const target = current
        ? editorTitle
        : previous && document.getElementById('open-skill-' + previous.name);
      target?.scrollIntoView({ block: current ? 'start' : 'nearest' });
      target?.focus({ preventScroll: true });
    },
    { name: 'skills.showEditorOrRow' },
  );
  createEffect(
    error,
    (message) => {
      if (message) alert?.scrollIntoView({ block: 'nearest' });
    },
    { name: 'skills.showError' },
  );
  const run = (action: () => Promise<unknown>) => {
    if (busy()) return;
    setBusy(true);
    setError('');
    void action()
      .catch((e: unknown) =>
        setError(e instanceof Error ? e.message : 'Skill request failed'),
      )
      .finally(() => setBusy(false));
  };
  const refresh = async () => setSkills(await api<SkillInfo[]>('skills'));
  const load = async (name: string) =>
    setDraft(await api<Skill>('skills/' + name));
  const download = (skill: Draft) => {
    const url = URL.createObjectURL(
      new Blob([formatSkill(skill)], { type: 'text/markdown' }),
    );
    const link = document.createElement('a');
    link.href = url;
    link.download = skill.name + '.SKILL.md';
    link.click();
    URL.revokeObjectURL(url);
  };
  onSettled(() => {
    run(refresh);
  });
  return (
    <>
      <Show when={error()}>
        <div ref={alert} role="alert" class="cloud-error">
          {error()}
        </div>
      </Show>
      <Show
        when={draft()}
        keyed
        fallback={
          <>
            <h3>Organization skills</h3>
            <p>
              Connected agents read these instructions before a takeoff. Use
              them for scope, estimating rules and handoff requirements.{' '}
              {props.owner ? '' : 'Only owners can change skills.'}
            </p>
            <Show when={props.owner}>
              <div class="cloud-row cloud-copy-actions">
                <input
                  type="file"
                  hidden
                  ref={picker}
                  accept=".md,text/markdown"
                  aria-label="Skill file"
                  onChange={(e) => {
                    const input = e.currentTarget;
                    const file = input.files?.[0];
                    if (!file) return;
                    run(async () => {
                      const text = await file.text();
                      input.value = '';
                      const skill = parseSkill(text);
                      const existing = skills()?.find(
                        (s) => s.name === skill.name,
                      );
                      // Importing over an existing skill opens it as an edit.
                      setDraft({ ...skill, revision: existing?.revision ?? 0 });
                    });
                  }}
                />
                <button
                  type="button"
                  class="primary"
                  disabled={busy()}
                  onClick={() => {
                    setError('');
                    setDraft({
                      name: '',
                      description: '',
                      content: '',
                      revision: 0,
                    });
                  }}
                >
                  New skill
                </button>
                <button
                  type="button"
                  disabled={busy()}
                  onClick={() => picker?.click()}
                >
                  Import SKILL.md
                </button>
              </div>
            </Show>
            <Show
              when={skills()?.length}
              fallback={
                <small role="status">
                  {skills() ? 'No organization skills yet.' : 'Loading skills…'}
                </small>
              }
            >
              <div class="cloud-list">
                <For each={skills()}>
                  {(skill) => (
                    <div class="cloud-row">
                      <div>
                        <strong>{skill.name}</strong>
                        <small>{skill.description}</small>
                      </div>
                      <div class="cloud-actions">
                        <button
                          id={'open-skill-' + skill.name}
                          type="button"
                          disabled={busy()}
                          aria-label={
                            (props.owner ? 'Edit ' : 'View ') + skill.name
                          }
                          onClick={() => {
                            run(() => load(skill.name));
                          }}
                        >
                          {props.owner ? 'Edit' : 'View'}
                        </button>
                        <Show when={props.owner}>
                          <button
                            type="button"
                            class="danger"
                            disabled={busy()}
                            aria-label={
                              (confirm() === skill.name
                                ? 'Confirm delete '
                                : 'Delete ') + skill.name
                            }
                            onClick={() => {
                              if (confirm() !== skill.name) {
                                setConfirm(skill.name);
                                return;
                              }
                              run(async () => {
                                setConfirm('');
                                await api(
                                  `skills/${skill.name}?revision=${String(skill.revision)}`,
                                  'DELETE',
                                ).finally(refresh);
                              });
                            }}
                          >
                            {confirm() === skill.name
                              ? 'Confirm delete'
                              : 'Delete'}
                          </button>
                        </Show>
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </>
        }
      >
        {(skill) => {
          const [name, setName] = createSignal(skill.name);
          const [description, setDescription] = createSignal(skill.description);
          const [content, setContent] = createSignal(skill.content);
          return (
            <div class="skill-editor">
              <h3 ref={editorTitle} tabindex="-1">
                {!props.owner
                  ? skill.name
                  : skill.revision
                    ? 'Edit ' + skill.name
                    : 'New skill'}
              </h3>
              <Show when={props.owner && !skill.revision}>
                <label>
                  Name
                  <input
                    value={name()}
                    readonly={busy()}
                    maxlength={skillLimits.name}
                    autocapitalize="none"
                    spellcheck="false"
                    placeholder="company-estimating"
                    onInput={(e) => setName(e.currentTarget.value)}
                  />
                </label>
                <small>
                  Use lowercase letters, numbers and hyphens. The name is fixed
                  after saving.
                </small>
              </Show>
              <label>
                When agents should use it
                <textarea
                  rows={3}
                  value={description()}
                  readonly={busy() || !props.owner}
                  maxlength={skillLimits.description}
                  onInput={(e) => {
                    const field = e.currentTarget;
                    // SKILL.md stores its description on one line.
                    if (field.value.includes('\n'))
                      field.value = field.value.replaceAll('\n', ' ');
                    setDescription(field.value);
                  }}
                />
              </label>
              <label>
                Instructions
                <textarea
                  class="skill-instructions"
                  rows={12}
                  value={content()}
                  readonly={busy() || !props.owner}
                  maxlength={skillLimits.content}
                  onInput={(e) => setContent(e.currentTarget.value)}
                />
              </label>
              <div class="cloud-actions">
                <button
                  type="button"
                  disabled={busy()}
                  onClick={() => {
                    setError('');
                    setDraft(undefined);
                  }}
                >
                  {props.owner ? 'Cancel' : 'Back'}
                </button>
                <button
                  type="button"
                  disabled={!name() || !description()}
                  onClick={() => {
                    download({
                      name: name(),
                      description: description(),
                      content: content(),
                      revision: skill.revision,
                    });
                  }}
                >
                  Download
                </button>
                <Show when={props.owner}>
                  <button
                    type="button"
                    class="primary"
                    disabled={busy()}
                    onClick={() => {
                      run(async () => {
                        await api(
                          'skills/' + encodeURIComponent(name().trim()),
                          'PUT',
                          {
                            description: description(),
                            content: content(),
                            revision: skill.revision,
                          },
                        );
                        await refresh();
                        setDraft(undefined);
                      });
                    }}
                  >
                    Save skill
                  </button>
                </Show>
              </div>
            </div>
          );
        }}
      </Show>
    </>
  );
}
