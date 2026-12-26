/** The server answers these exact text frames without waking an idle room.
 * An open TCP connection can be silent after a network change. If no reply
 * or other traffic arrives in one interval, discard it and synchronize. */
export function heartbeat(sendPing: () => void, reconnect: () => void) {
  let heard = true;
  const timer = setInterval(() => {
    if (heard) {
      heard = false;
      try {
        sendPing();
        return;
      } catch {
        // A send during a network change can fail before the close event.
      }
    }
    clearInterval(timer);
    reconnect();
  }, 25_000);
  return {
    received() {
      heard = true;
    },
    stop() {
      clearInterval(timer);
    },
  };
}
