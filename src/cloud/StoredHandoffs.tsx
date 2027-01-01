import { createEffect, createSignal, For } from 'solid-js';
import type { Takeoff } from '../core/types';
import Icon from '../components/WorkspaceIcon';
import type { HandoffInfo } from './protocol';

/** The handoff documents stored with the open project, for its menu. Agents
 * replace them at any time, so each opening of the menu reads them again. */
export default function StoredHandoffs(props: {
  open: boolean;
  takeoffs: Takeoff[];
  disabled: boolean;
  load: () => Promise<HandoffInfo[]>;
  onOpen: (takeoff: Takeoff) => void;
}) {
  const [stored, setStored] = createSignal<HandoffInfo[]>();
  const [failed, setFailed] = createSignal(false);
  createEffect(
    () => props.open,
    (open) => {
      if (!open) return;
      let current = true;
      const show = (list?: HandoffInfo[]) => {
        if (!current) return;
        setStored(list);
        setFailed(!list);
      };
      void props.load().then(show, () => {
        show();
      });
      return () => {
        current = false;
      };
    },
    { name: 'handoffs.load' },
  );
  const rows = () =>
    props.takeoffs.flatMap((takeoff) => {
      const info = stored()?.find(({ takeoffId }) => takeoffId === takeoff.id);
      return info ? [{ takeoff, info }] : [];
    });
  return (
    <For
      each={rows()}
      keyed={(row) => row.takeoff.id}
      fallback={
        <p role="status">
          {failed()
            ? 'Stored handoffs could not be loaded'
            : stored()
              ? 'No handoff stored yet'
              : 'Checking for handoffs…'}
        </p>
      }
    >
      {(row) => (
        <button
          type="button"
          disabled={props.disabled}
          onClick={() => {
            props.onOpen(row().takeoff);
          }}
        >
          <Icon name="handoff" />
          <span>
            {row().takeoff.name} handoff
            <small>
              {row().info.draft ? 'Draft' : 'Complete'} ·{' '}
              {new Date(row().info.updated).toLocaleDateString()}
            </small>
          </span>
        </button>
      )}
    </For>
  );
}
