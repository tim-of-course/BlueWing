import { onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';

export default function ModalForm(props: {
  children: JSX.Element;
  class?: string;
  label?: string;
  labelledBy?: string;
  opener: HTMLElement | undefined;
  busy: boolean;
  onClose: () => void;
  onShow?: (dialog: HTMLDialogElement) => undefined | (() => void);
}) {
  let dialog: HTMLDialogElement | undefined;
  onSettled(() => {
    const opener = props.opener;
    dialog?.showModal();
    const cleanup = dialog && props.onShow?.(dialog);
    return () => {
      cleanup?.();
      dialog?.close();
      opener?.focus({ preventScroll: true });
    };
  });

  return (
    <dialog
      ref={dialog}
      class={['dialog compact modal-form', props.class]}
      aria-label={props.label}
      aria-labelledby={props.labelledBy}
      onCancel={(event) => {
        event.preventDefault();
        if (!props.busy) props.onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Tab') return;
        const controls = event.currentTarget.querySelectorAll<HTMLElement>(
          'input:not(:disabled), button:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, a[href]',
        );
        const visible = Array.from(controls).filter(
          (el) => el.getClientRects().length,
        );
        const first = visible[0];
        const last = visible.at(-1);
        const edge = event.shiftKey ? first : last;
        if (!visible.length || document.activeElement === edge) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }}
    >
      {props.children}
    </dialog>
  );
}
