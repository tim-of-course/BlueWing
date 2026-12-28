import type {
  Messaging,
  MessagingStorage,
  Message,
  Attachment,
} from '../app/messaging';
import type { WingmanActivity } from '../app/wingman-types';
import { api, retry } from './api';

interface Delivery {
  messages: Message[];
  paused: boolean;
  listening: boolean;
  chatOnly: boolean;
  last: number;
}

export class Conversation implements MessagingStorage {
  private messaging: Messaging | undefined;
  private tail = Promise.resolve();
  private reads = 0;
  bind(messaging: Messaging) {
    this.messaging = messaging;
  }
  private expiry: ReturnType<typeof setTimeout> | undefined;
  private channel(project: string, value: Delivery) {
    clearTimeout(this.expiry);
    this.messaging?.setChannel(project, value.chatOnly, value.listening);
    // An interrupted socket cannot leave a stale green indicator.
    if (value.listening)
      this.expiry = setTimeout(() => {
        if (this.messaging?.status().projectId === project) {
          this.messaging.setChannel(project, value.chatOnly, false);
          void this.refresh();
        }
      }, 30000);
  }
  async switchChat(chatOnly: boolean) {
    const project = this.messaging?.status().projectId;
    if (!project) throw new Error('Open a project first');
    await api('projects/' + project + '/chat-mode', 'POST', { chatOnly });
    if (this.messaging?.status().projectId === project) {
      this.messaging.setChannel(project, chatOnly, false);
      await this.refresh();
    }
  }
  async read(projectId: string) {
    const read = ++this.reads;
    const delivery = await api<Delivery>('projects/' + projectId + '/messages');
    if (read === this.reads) {
      this.channel(projectId, delivery);
      this.messaging?.setPaused(delivery.paused);
    }
    return delivery.messages;
  }
  refresh() {
    const messaging = this.messaging;
    const project = messaging?.status().projectId;
    if (!project) return Promise.resolve();
    this.tail = this.tail
      .then(async () => {
        await messaging.settled();
        let after = messaging.lastMessageId;
        while (messaging.status().projectId === project) {
          const value = await api<Delivery>(
            `projects/${project}/messages?after=${String(after)}`,
          );
          await messaging.receive(project, value.messages, value.paused);
          if (messaging.status().projectId === project)
            this.channel(project, value);
          if (
            messaging.lastMessageId <= after ||
            messaging.lastMessageId >= value.last
          )
            return;
          after = messaging.lastMessageId;
        }
      })
      .catch(() => {
        /* The next notification or reconnection will catch up. */
      });
    return this.tail;
  }
  async write(projectId: string, messages: Message[]) {
    const message = messages.at(-1);
    if (!message) throw new Error('Missing message');
    const operationId = crypto.randomUUID();
    try {
      await retry(() =>
        api('projects/' + projectId + '/messages', 'POST', {
          ...message,
          operationId,
        }),
      );
    } catch (error) {
      void this.refresh();
      throw error;
    }
  }
  async pause(paused: boolean) {
    const project = this.messaging?.status().projectId;
    if (!project) throw new Error('Open a project first');
    await api('projects/' + project + '/pause', 'POST', { paused });
    if (this.messaging?.status().projectId === project)
      this.messaging.setPaused(paused);
  }
  async exportAttachment(attachment: Attachment) {
    const project = this.messaging?.status().projectId;
    if (!project) throw new Error('Open a project first');
    if (!attachment.dataUrl.startsWith('data:image/'))
      throw new Error('Attach a local image');
    const blob = await (await fetch(attachment.dataUrl)).blob();
    const { id } = await api<{ id: string }>(
      'projects/' + project + '/images/new',
      'POST',
      blob,
    );
    return {
      ...attachment,
      id,
      dataUrl: `/api/projects/${project}/images/${id}`,
    };
  }
  async readActivity(projectId: string): Promise<WingmanActivity[]> {
    const { edits } = await api<{
      edits: {
        revision: number;
        at: number;
        command: string;
        source: string;
        by: string;
      }[];
    }>('projects/' + projectId + '/activity');
    return edits
      .filter((e) => e.source !== 'session')
      .map((e) => ({
        id: 'edit-' + String(e.revision),
        startedAt: e.at * 1000,
        afterMessageId: 0,
        command: e.command,
        category: 'Changed',
        description: `${e.by} · revision ${String(e.revision)}`,
        outcome: 'succeeded',
      }));
  }
  // The project journal is already authoritative for finished agent edits.
  writeActivity() {
    return Promise.resolve();
  }
}
