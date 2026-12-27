import { createEffect, createSignal, createUniqueId } from 'solid-js';
import type { JSX } from '@solidjs/web';

// A disclosure with ordinary buttons, selects and checkboxes. Tab remains native.
export default function ActionMenu(props: {
  label: string;
  icon: JSX.Element;
  children: JSX.Element;
  class?: string;
  title?: string;
  disabled?: boolean;
  onOpenChange?: (open: boolean) => void;
  keepOpen?: boolean;
  triggerRef?: (button: HTMLButtonElement) => void;
}) {
  const id = createUniqueId();
  let trigger!: HTMLButtonElement;
  let panel!: HTMLDivElement;
  const [open, setOpen] = createSignal(false);
  function toggle(value: boolean) {
    setOpen(value);
    props.onOpenChange?.(value);
  }
  createEffect(
    open,
    (value) => {
      if (!value) return;
      function outside(event: Event) {
        if (
          event.target instanceof Node &&
          !trigger.contains(event.target) &&
          !panel.contains(event.target)
        )
          toggle(false);
      }
      function key(event: KeyboardEvent) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          toggle(false);
          trigger.focus();
          return;
        }
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        if (
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey ||
          !(event.target instanceof HTMLButtonElement)
        )
          return;
        // Leave native select, input and checkbox behavior alone.
        const controls = [
          ...panel.querySelectorAll<HTMLElement>(
            'button:enabled, input:enabled, select:enabled, summary',
          ),
        ].filter((el) => el.getClientRects().length);
        if (!controls.length) return;
        event.preventDefault();
        const index = controls.indexOf(event.target);
        const next =
          event.key === 'ArrowDown'
            ? (index + 1) % controls.length
            : index <= 0
              ? controls.length - 1
              : index - 1;
        controls[next]?.focus();
      }
      function choose(event: Event) {
        const target = event.target;
        if (!(target instanceof Element)) return;
        if (
          (target.closest('[data-dismiss]') &&
            (event.type === 'change' || target.closest('button'))) ||
          (!props.keepOpen && target.closest('button:not(:disabled)'))
        ) {
          toggle(false);
          if (panel.contains(document.activeElement))
            trigger.focus({ preventScroll: true });
        }
      }
      document.addEventListener('pointerdown', outside, true);
      document.addEventListener('focusin', outside);
      document.addEventListener('keydown', key, true);
      panel.addEventListener('click', choose);
      panel.addEventListener('change', choose);
      return () => {
        document.removeEventListener('pointerdown', outside, true);
        document.removeEventListener('focusin', outside);
        document.removeEventListener('keydown', key, true);
        panel.removeEventListener('click', choose);
        panel.removeEventListener('change', choose);
      };
    },
    { name: 'workspace.menu' },
  );
  return (
    <div class={['action-menu', props.class]}>
      <button
        type="button"
        ref={(element) => {
          trigger = element;
          props.triggerRef?.(element);
        }}
        class="action-trigger"
        aria-label={props.label}
        title={props.title ?? props.label}
        aria-expanded={open() ? 'true' : 'false'}
        aria-controls={id}
        disabled={props.disabled}
        onClick={() => {
          toggle(!open());
        }}
      >
        {props.icon}
      </button>
      <div
        hidden={!open()}
        id={id}
        ref={panel}
        class="action-panel"
        role="group"
        aria-label={props.label}
      >
        {props.children}
      </div>
    </div>
  );
}
