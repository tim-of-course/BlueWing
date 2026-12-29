import { createMemo, createSignal, For, Show } from 'solid-js';
import type { WorkspaceController } from '../app/contracts';
import { formatScale } from '../core/scale';
import type { Sheet } from '../core/types';
import { TakeoffSelect } from './TakeoffControls';
import CategoryFilter from './CategoryFilter';
import Icon from './WorkspaceIcon';
import ModalForm from './ModalForm';

// Filing conventions vary. "A101" should also find "A1.01" or "A-101".
const searchable = (text: string) =>
  text.toLowerCase().replace(/[.\s_-]+/g, '');

export default function SheetPicker(props: {
  controller: WorkspaceController;
  opener: HTMLElement;
  reviewing: boolean;
  disabled: boolean;
  onClose(): void;
  onSelect(): void;
  onError(reason: string): void;
}) {
  const [query, setQuery] = createSignal('');
  let input!: HTMLInputElement;
  let list!: HTMLDivElement;
  const sheets = createMemo(() =>
    Object.values(props.controller.project()?.sheets ?? {}).sort(
      (a, b) => (a.order ?? a.pageIndex) - (b.order ?? b.pageIndex),
    ),
  );
  const filtered = createMemo(() => {
    const q = searchable(query());
    return q
      ? sheets().filter((s) => searchable(s.name).includes(q))
      : sheets();
  });
  function choose(sheet: Sheet | undefined) {
    if (!sheet || props.disabled) return;
    if (sheet.id !== props.controller.activeSheetId()) {
      props.controller.setActiveSheetId(sheet.id);
      props.controller.setActiveGroupId(null);
    }
    props.onSelect();
    props.onClose();
  }
  function focusPicker(): undefined {
    // Let the phone open with its keyboard out of the way.
    if (!props.reviewing) input.focus({ preventScroll: true });
    list
      .querySelector('[aria-current="page"]')
      ?.scrollIntoView({ block: 'nearest' });
  }
  return (
    <ModalForm
      class="review-sheets"
      onShow={focusPicker}
      label={props.reviewing ? 'Sheets and takeoffs' : 'Find a sheet'}
      busy={false}
      opener={props.opener}
      onClose={() => {
        props.onClose();
      }}
    >
      <div class="review-heading">
        <h2>{props.reviewing ? 'Sheets' : 'Find a sheet'}</h2>
        <button
          type="button"
          aria-label="Close sheets"
          onClick={() => {
            props.onClose();
          }}
        >
          <Icon name="close" size={22} />
        </button>
      </div>
      <Show when={props.reviewing}>
        <div class="review-takeoff">
          <span>Takeoff</span>
          <TakeoffSelect
            controller={props.controller}
            disabled={props.disabled}
            onSelect={(id) => {
              try {
                props.controller.selectTakeoff(id);
              } catch (e) {
                props.onError(e instanceof Error ? e.message : String(e));
                props.onClose();
              }
            }}
          />
        </div>
        <CategoryFilter controller={props.controller} />
      </Show>
      <label class="review-search">
        <Icon name="search" />
        <input
          ref={input}
          type="search"
          aria-label="Search sheets"
          placeholder="Sheet number or name"
          value={query()}
          onInput={(event) => {
            setQuery(event.currentTarget.value);
            list.scrollTop = 0;
          }}
          onKeyDown={(event) => {
            if (event.isComposing) return;
            if (event.key === 'Escape') {
              event.preventDefault();
              props.onClose();
            } else if (event.key === 'Enter') {
              event.preventDefault();
              choose(filtered()[0]);
            } else if (event.key === 'ArrowDown') {
              event.preventDefault();
              list.querySelector('button')?.focus();
            }
          }}
        />
      </label>
      <div class="review-sheet-list" ref={list}>
        <For
          each={filtered()}
          fallback={
            <p>
              {sheets().length
                ? 'No matching sheets'
                : 'This project has no sheets yet.'}
            </p>
          }
        >
          {(sheet) => (
            <button
              type="button"
              disabled={props.disabled}
              aria-current={
                props.controller.activeSheetId() === sheet.id
                  ? 'page'
                  : undefined
              }
              onKeyDown={(event) => {
                if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')
                  return;
                event.preventDefault();
                const button = event.currentTarget;
                const next =
                  event.key === 'ArrowDown'
                    ? button.nextElementSibling
                    : (button.previousElementSibling ?? input);
                if (next instanceof HTMLElement) next.focus();
              }}
              onClick={() => {
                choose(sheet);
              }}
            >
              <Icon name="plan" size={21} />
              <span>
                <strong>{sheet.name}</strong>
                <small>
                  {(sheet.calibration && formatScale(sheet.calibration)) ||
                    'Scale not set'}
                </small>
              </span>
              <Show when={props.controller.activeSheetId() === sheet.id}>
                <Icon name="check" />
              </Show>
            </button>
          )}
        </For>
      </div>
    </ModalForm>
  );
}
