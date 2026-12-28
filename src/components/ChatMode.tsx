import { createSignal, Show } from 'solid-js';
import type { CloudStorage } from '../cloud/storage';

export default function ChatMode(props: {
  cloud: CloudStorage;
  external: boolean;
  setup?: boolean;
}) {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  async function choose(chatOnly: boolean) {
    if (busy() || chatOnly === props.external) return;
    setError('');
    setBusy(true);
    try {
      await props.cloud.chat.switchChat(chatOnly);
    } catch {
      setError('Could not change chats. Try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div class="wingman-mode" role="group" aria-label="Where to talk">
        <button
          type="button"
          disabled={busy()}
          aria-pressed={props.external ? 'false' : 'true'}
          onClick={() => {
            void choose(false);
          }}
        >
          In Wingman
        </button>
        <button
          type="button"
          disabled={busy()}
          aria-pressed={props.external ? 'true' : 'false'}
          onClick={() => {
            void choose(true);
          }}
        >
          My AI chat
        </button>
      </div>
      <Show when={props.setup}>
        <p>
          {props.external
            ? 'Ask questions and get answers in your AI app. Your AI still has access to this project.'
            : 'Talk here while your AI session stays active. You can switch back to your AI chat anytime.'}
        </p>
      </Show>
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
    </>
  );
}
