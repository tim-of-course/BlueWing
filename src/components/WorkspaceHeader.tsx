import { createSignal, For, Show, untrack } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { WorkspaceController } from '../app/contracts';
import type { WorkspaceViewSnapshot } from '../app/wingman-types';
import StoredHandoffs from '../cloud/StoredHandoffs';
import type { CloudStorage } from '../cloud/storage';
import type { Takeoff } from '../core/types';
import ActionMenu from './ActionMenu';
import TakeoffControls from './TakeoffControls';
import Icon from './WorkspaceIcon';

export type Destination =
  WorkspaceViewSnapshot['mode'] | 'quantities' | 'wingman';

const labels = {
  plan: 'Plan',
  '3d': '3D',
  split: 'Split',
  quantities: 'Quantities',
  wingman: 'Wingman',
};

export function ViewSwitch(props: {
  review?: boolean;
  active: Destination;
  disabled: boolean;
  lockedView?: WorkspaceViewSnapshot['mode'] | undefined;
  onSelect(mode: Destination): void;
  unread?: number;
}) {
  return (
    <nav
      class={props.review ? 'review-tabs' : 'workspace-tabs'}
      aria-label="Workspace view"
    >
      <For
        each={
          props.review
            ? (['plan', '3d', 'wingman'] as const)
            : (['plan', '3d', 'split', 'quantities'] as const)
        }
      >
        {(mode) => (
          <button
            type="button"
            title={labels[mode]}
            aria-label={labels[mode]}
            aria-description={
              mode === 'wingman' && props.unread
                ? String(props.unread) +
                  (props.unread === 1 ? ' unread reply' : ' unread replies')
                : undefined
            }
            aria-pressed={props.active === mode ? 'true' : 'false'}
            disabled={
              props.disabled ||
              (!!props.lockedView &&
                mode !== props.lockedView &&
                mode !== 'quantities')
            }
            onClick={() => {
              props.onSelect(mode);
            }}
          >
            <Icon name={mode} size={props.review ? 22 : 16} />
            <span>{labels[mode]}</span>
            <Show when={mode === 'wingman' && props.unread}>
              <span class="view-badge" aria-label="Unread replies">
                {props.unread}
              </span>
            </Show>
          </button>
        )}
      </For>
    </nav>
  );
}

export function RecentProjects(props: {
  controller: WorkspaceController;
  disabled: boolean;
  landing?: boolean;
  run(action: () => Promise<unknown>): void;
}) {
  const c = untrack(() => props.controller);
  return (
    <Show when={c.recentProjects().length > 0}>
      <select
        class={props.landing ? 'landing-recent' : 'recent-projects'}
        aria-label="Recent projects"
        data-dismiss
        disabled={props.disabled}
        value=""
        onChange={(event) => {
          const path = event.currentTarget.value;
          event.currentTarget.value = '';
          if (path) props.run(() => c.openRecentProject(path));
        }}
      >
        <option value="">Recent projects</option>
        <For each={c.recentProjects()}>
          {(item) => (
            <option value={item.path}>
              {c.native ? item.name + ' (' + item.path + ')' : item.name}
            </option>
          )}
        </For>
      </select>
    </Show>
  );
}

interface HeaderProps {
  controller: WorkspaceController;
  onSetup(): void;
  onSettings(): void;
  cloudMenu: ((controller: WorkspaceController) => JSX.Element) | undefined;
  blocked: boolean;
  hasDraft: boolean;
  historyDisabled: boolean;
  viewDisabled: boolean;
  currentView: WorkspaceViewSnapshot['mode'];
  drawing: boolean;
  active: Destination;
  onSelect(mode: Destination): void;
  run(action: () => Promise<unknown>): void;
  onRename(opener: HTMLButtonElement): void;
  onUpdate(opener: HTMLButtonElement): void;
  handoffLoading: boolean;
  onHandoff(): void;
  cloud: CloudStorage | undefined;
  onStoredHandoff(takeoff: Takeoff): void;
  onRecipes(): void;
  onConstruction(): void;
  onReview(): void;
  compact: boolean;
  reviewing: boolean;
  onToggleEditor(): void;
  children: JSX.Element;
}

export default function WorkspaceHeader(props: HeaderProps) {
  const c = untrack(() => props.controller);
  let projectButton!: HTMLButtonElement;
  const [menuOpen, setMenuOpen] = createSignal(false);
  const locked = () => c.busy() || props.hasDraft;
  return (
    <header class="workspace-header" inert={props.blocked}>
      <ActionMenu
        class="project-menu"
        label={props.reviewing ? 'More' : 'Project menu'}
        title={c.project()?.name ?? 'Project menu'}
        onOpenChange={setMenuOpen}
        triggerRef={(button) => {
          projectButton = button;
        }}
        icon={
          <Show
            when={!props.reviewing}
            fallback={<Icon name="more" size={21} />}
          >
            <img src="/brand/bluewing.svg" alt="" width="27" height="27" />
            <span class={c.project() ? 'project-title' : 'brand'}>
              {c.project()?.name ?? 'Bluewing'}
            </span>
            <Icon name="down" size={15} />
          </Show>
        }
      >
        <div class="menu-heading">{c.project()?.name ?? 'Bluewing'}</div>
        <Show when={props.cloudMenu}>
          <button
            type="button"
            onClick={() => {
              props.onSettings();
            }}
          >
            <Icon name="gear" />
            {c.project() ? 'Project settings' : 'Workspace settings'}
          </button>
        </Show>
        <Show when={props.cloudMenu && c.project()}>
          <button
            type="button"
            onClick={() => {
              props.onSetup();
            }}
          >
            <Icon name="wingman" />
            Connect AI app
          </button>
        </Show>
        <Show when={props.compact && c.project()}>
          <button
            type="button"
            disabled={props.hasDraft}
            onClick={() => {
              props.onToggleEditor();
            }}
          >
            <Icon name={props.reviewing ? 'edit' : 'review'} />
            {props.reviewing ? 'Open full editor' : 'Return to review'}
          </button>
        </Show>
        <Show when={props.reviewing}>
          <button
            type="button"
            onClick={() => {
              props.onSelect('quantities');
            }}
          >
            <Icon name="quantities" />
            Quantities
          </button>
          <label>
            <input
              type="checkbox"
              checked={c.annotationsVisible()}
              onChange={(e) => {
                c.setAnnotationsVisible(e.currentTarget.checked);
              }}
            />
            Show annotations
          </label>
          <hr />
        </Show>
        <Show when={c.project()}>
          <button
            type="button"
            disabled={locked()}
            onClick={() => {
              props.run(() => c.openProject());
            }}
          >
            <Icon name="open" />
            Open project
          </button>
          <RecentProjects
            controller={c}
            disabled={locked()}
            run={(action) => {
              props.run(action);
            }}
          />
          <Show when={!props.reviewing}>
            <button
              type="button"
              disabled={locked()}
              title="Rename project"
              onClick={() => {
                props.onRename(projectButton);
              }}
            >
              <Icon name="edit" />
              Rename project
            </button>
          </Show>
          <button
            type="button"
            disabled={locked()}
            onClick={() => {
              props.run(() => c.closeProject());
            }}
          >
            <Icon name="close" />
            Close project
          </button>
          <hr />
        </Show>
        <Show when={props.cloud && c.project()?.id} keyed>
          <StoredHandoffs
            open={menuOpen()}
            takeoffs={Object.values(c.project()?.takeoffs ?? {})}
            disabled={props.handoffLoading}
            load={() => props.cloud?.handoffs() ?? Promise.resolve([])}
            onOpen={(takeoff) => {
              props.onStoredHandoff(takeoff);
            }}
          />
        </Show>
        <button
          type="button"
          disabled={props.handoffLoading}
          onClick={() => {
            props.onHandoff();
          }}
        >
          <Icon name="handoff" />
          {props.handoffLoading
            ? 'Opening handoff document…'
            : props.cloud
              ? 'Open handoff from a file'
              : 'Open handoff document'}
        </button>
        <Show when={!props.cloudMenu}>
          <button
            type="button"
            onClick={() => {
              props.onUpdate(projectButton);
            }}
          >
            <Icon name="updates" />
            Updates
          </button>
        </Show>
        <button
          type="button"
          title="Record a performance trace to share with support"
          onClick={() => {
            props.run(() =>
              c.performanceRecording()
                ? c.savePerformanceRecording()
                : c.startPerformanceRecording(),
            );
          }}
        >
          <Icon name="activity" />
          {c.performanceRecording()
            ? 'Save performance recording'
            : 'Record performance'}
        </button>
      </ActionMenu>
      <Show when={c.project() && !props.reviewing}>
        <TakeoffControls controller={c} disabled={locked()} />
        <ViewSwitch
          active={props.active}
          disabled={props.viewDisabled}
          lockedView={props.hasDraft ? props.currentView : undefined}
          onSelect={(mode) => {
            props.onSelect(mode);
          }}
        />
        <div class="edit-history">
          <button
            type="button"
            title="Undo"
            aria-label="Undo"
            disabled={!c.canUndo() || props.historyDisabled}
            onClick={() => {
              props.run(() => c.undo());
            }}
          >
            <Icon name="undo" />
          </button>
          <button
            type="button"
            title="Redo"
            aria-label="Redo"
            disabled={!c.canRedo() || props.historyDisabled}
            onClick={() => {
              props.run(() => c.redo());
            }}
          >
            <Icon name="redo" />
          </button>
        </div>
        <ActionMenu
          class="tools-menu"
          label="Tools"
          icon={
            <>
              <Icon name="tools" />
              <span>Tools</span>
              <Icon name="down" size={14} />
            </>
          }
        >
          <button
            type="button"
            onClick={() => {
              props.onRecipes();
            }}
          >
            <Icon name="sheets" />
            Assemblies
          </button>
          <button
            type="button"
            disabled={locked()}
            onClick={() => {
              props.onConstruction();
            }}
          >
            <Icon name="construction" />
            Construction
          </button>
          <button
            type="button"
            disabled={locked()}
            onClick={() => {
              props.onReview();
            }}
          >
            <Icon name="review" />
            Review
          </button>
          <hr />
          <label>
            <input
              aria-label="Show annotations"
              type="checkbox"
              checked={c.annotationsVisible()}
              disabled={props.drawing}
              onChange={(e) => {
                c.setAnnotationsVisible(e.currentTarget.checked);
              }}
            />
            Show annotations
          </label>
        </ActionMenu>
      </Show>
      {props.children}
      <Show when={props.cloudMenu}>{(menu) => menu()(c)}</Show>
    </header>
  );
}
