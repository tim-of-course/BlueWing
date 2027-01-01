import { createEffect, createSignal, For, onSettled, Show } from 'solid-js';
import Icon from '../components/WorkspaceIcon';
import { api } from './api';
import Markdown from './Markdown';
import type { Skill, SkillInfo } from './protocol';
import { formatSkill, parseSkill, skillLimits } from './skill-file';

type Draft = Pick<Skill, 'name' | 'description' | 'content' | 'revision'> & {
  saved: boolean;
};

/** Instructions every agent connected to this organization reads. */
export default function Skills(props: { owner: boolean }) {
  const [skills, setSkills] = createSignal<SkillInfo[]>();
  const [draft, setDraft] = createSignal<Draft>();
  const [busy, setBusy] = createSignal(false);
  const [confirm, setConfirm] = createSignal(false);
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
    setDraft({ ...(await api<Skill>('skills/' + name)), saved: true });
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
            <p>
              Agents read these before every takeoff.
              {props.owner
                ? ' An AI app you connect with live edit access can change them too.'
                : ' Only owners and their AI apps can change them.'}
            </p>
            <Show when={props.owner}>
              <div class="cloud-actions">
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
                      setDraft({
                        ...skill,
                        revision: existing?.revision ?? 0,
                        saved: false,
                      });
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
                      saved: false,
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
                    <button
                      id={'open-skill-' + skill.name}
                      type="button"
                      class="skill-row"
                      disabled={busy()}
                      aria-label={'Open ' + skill.name}
                      onClick={() => {
                        run(() => load(skill.name));
                      }}
                    >
                      <span>
                        <strong>{skill.name}</strong>
                        <small>{skill.description}</small>
                      </span>
                      <Icon name="forward" />
                    </button>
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
          // Imported files are drafts too, so they open ready to save.
          const [editing, setEditing] = createSignal(!skill.saved);
          const [preview, setPreview] = createSignal(false);
          const close = () => {
            setError('');
            setConfirm(false);
            setDraft(undefined);
          };
          return (
            <div class="skill-editor">
              <div class="skill-bar">
                <Show
                  when={editing()}
                  fallback={
                    <>
                      <button
                        type="button"
                        class="quiet"
                        disabled={busy()}
                        onClick={close}
                      >
                        <Icon name="back" />
                        All skills
                      </button>
                      <button
                        type="button"
                        class="quiet icon-only"
                        aria-label="Download"
                        title="Download SKILL.md"
                        onClick={() => {
                          download(skill);
                        }}
                      >
                        <Icon name="download" />
                      </button>
                      <Show when={props.owner}>
                        <button
                          type="button"
                          class={['danger quiet', { 'icon-only': !confirm() }]}
                          disabled={busy()}
                          aria-label={
                            (confirm() ? 'Confirm delete ' : 'Delete ') +
                            skill.name
                          }
                          title="Delete"
                          onClick={() => {
                            if (!confirm()) {
                              setConfirm(true);
                              return;
                            }
                            run(async () => {
                              setConfirm(false);
                              await api(
                                `skills/${skill.name}?revision=${String(skill.revision)}`,
                                'DELETE',
                              ).finally(refresh);
                              setDraft(undefined);
                            });
                          }}
                        >
                          {confirm() ? (
                            'Confirm delete'
                          ) : (
                            <Icon name="delete" />
                          )}
                        </button>
                        <button
                          type="button"
                          class="primary"
                          disabled={busy()}
                          onClick={() => {
                            setConfirm(false);
                            setEditing(true);
                          }}
                        >
                          Edit
                        </button>
                      </Show>
                    </>
                  }
                >
                  <button
                    type="button"
                    class="quiet"
                    disabled={busy()}
                    onClick={() => {
                      if (skill.saved) setDraft({ ...skill });
                      else close();
                      setError('');
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    aria-pressed={preview() ? 'true' : 'false'}
                    onClick={() => setPreview((shown) => !shown)}
                  >
                    Preview
                  </button>
                  <button
                    type="button"
                    class="primary"
                    aria-label="Save skill"
                    disabled={busy()}
                    onClick={() => {
                      run(async () => {
                        const saved = await api<Skill>(
                          'skills/' + encodeURIComponent(name().trim()),
                          'PUT',
                          {
                            description: description(),
                            content: content(),
                            revision: skill.revision,
                          },
                        );
                        setDraft({ ...saved, saved: true });
                        await refresh();
                      });
                    }}
                  >
                    Save
                  </button>
                </Show>
              </div>
              <h3 ref={editorTitle} tabindex="-1">
                {!editing()
                  ? skill.name
                  : skill.saved
                    ? 'Edit ' + skill.name
                    : skill.revision
                      ? 'Replace ' + skill.name
                      : 'New skill'}
              </h3>
              <Show
                when={editing()}
                fallback={
                  <>
                    <p class="skill-description">{skill.description}</p>
                    <Markdown text={skill.content} />
                  </>
                }
              >
                <Show when={!skill.revision}>
                  <label>
                    Name
                    <input
                      value={name()}
                      readonly={busy()}
                      maxlength={skillLimits.name}
                      autocapitalize="none"
                      spellcheck="false"
                      placeholder="company-estimating"
                      aria-describedby="skill-name-rules"
                      onInput={(e) => setName(e.currentTarget.value)}
                    />
                  </label>
                  <small id="skill-name-rules">
                    Lowercase letters, numbers and hyphens. Fixed after saving.
                  </small>
                </Show>
                <label>
                  When agents should use it
                  <textarea
                    class="skill-when"
                    rows={2}
                    value={description()}
                    readonly={busy()}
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
                <Show
                  when={!preview()}
                  fallback={<Markdown text={content()} />}
                >
                  <label>
                    Instructions
                    <textarea
                      class="skill-instructions"
                      rows={14}
                      value={content()}
                      readonly={busy()}
                      maxlength={skillLimits.content}
                      placeholder={
                        '# Heading\n\n- List item\n- **Bold** for what matters'
                      }
                      onInput={(e) => setContent(e.currentTarget.value)}
                    />
                  </label>
                </Show>
              </Show>
            </div>
          );
        }}
      </Show>
    </>
  );
}
