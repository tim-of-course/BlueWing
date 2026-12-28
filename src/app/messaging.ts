import {
  validateAnnotationShape,
  type AnnotationShape,
} from '../core/annotations';
import type {
  WingmanVisual,
  ViewFrame,
  WingmanActivity,
} from './wingman-types';
import { boundActivity } from './wingman-activity';

export interface Attachment {
  id: string;
  name: string;
  dataUrl: string;
  width: number;
  height: number;
  path?: string;
  unavailable?: true;
}
export interface ReplyView {
  viewId: string;
  caption?: string;
  annotations?: AnnotationShape[];
}
export interface MessageView extends WingmanVisual {
  frame: ViewFrame;
  annotations: AnnotationShape[];
  image?: Attachment;
}
export interface Message {
  id: number;
  sender: 'user' | 'agent';
  text: string;
  createdAt: string;
  attachments: Attachment[];
  views?: MessageView[];
}
function wireImage({ id, name, width, height, path, unavailable }: Attachment) {
  return {
    id,
    name,
    width,
    height,
    ...(path === undefined ? {} : { path }),
    ...(unavailable ? { unavailable } : {}),
  };
}
export function wireMessage(message: Message) {
  return {
    id: message.id,
    sender: message.sender,
    text: message.text,
    createdAt: message.createdAt,
    attachments: message.attachments.map(wireImage),
    ...(message.views
      ? {
          views: message.views.map(({ image, ...view }) => ({
            ...structuredClone(view),
            ...(image ? { image: wireImage(image) } : {}),
          })),
        }
      : {}),
  };
}
/** 'load' fills a conversation that was bound before its messages arrived. */
type MessagingChange = 'bind' | 'load' | 'message' | 'status' | 'activity';
export interface MessagingStorage {
  readImage?(path: string): Promise<string>;
  unreadablePaths?(paths: string[]): Promise<string[]>;
  read(projectId: string): Promise<Message[]>;
  write(projectId: string, messages: Message[]): Promise<void>;
  readActivity(projectId: string): Promise<WingmanActivity[]>;
  writeActivity(projectId: string, entries: WingmanActivity[]): Promise<void>;
  exportAttachment(attachment: Attachment): Promise<Attachment>;
}
export interface MessageWait {
  status: 'messages' | 'timeout' | 'resumed' | 'ended' | 'project_changed';
  projectId: string | null;
  waitToken: string;
  messages: Message[];
}
const conversationError = (error: unknown) =>
  `Could not load Wingman conversation: ${error instanceof Error ? error.message : String(error)}`;
const historyError = (error: unknown) =>
  `Could not load Wingman activity: ${String(error)}`;
export class Messaging {
  private projectId: string | null = null;
  private messages: Message[] = [];
  private history: { entries: WingmanActivity[]; replyIds: number[] } = {
    entries: [],
    replyIds: [],
  };
  private activityError: string | null = null;
  get activity(): readonly WingmanActivity[] {
    return this.history.entries;
  }
  startActivity(entry: WingmanActivity) {
    const projectId = this.projectId;
    if (!projectId) return;
    const history = this.history;
    const previous = history.entries.at(-1);
    if (previous && previous.afterMessageId >= (history.replyIds.at(-1) ?? 0))
      entry.turnStartedAt = previous.turnStartedAt ?? previous.startedAt;
    history.entries = boundActivity(
      [...history.entries, entry],
      history.replyIds,
    );
    this.publish('activity');
    return (changes: Partial<WingmanActivity>): Promise<void> => {
      // Closing a project can finish after it has unbound its transcript.
      const bound = this.projectId === projectId;
      const destination = bound ? this.history : history;
      const previous = destination.entries;
      const completed = { ...entry, ...changes };
      let updated = previous.map((item) =>
        item.id === entry.id ? completed : item,
      );
      if (
        destination !== history &&
        !updated.some((item) => item.id === entry.id)
      ) {
        updated = [...updated, completed].sort(
          (a, b) =>
            a.afterMessageId - b.afterMessageId || a.startedAt - b.startedAt,
        );
      }
      const entries = boundActivity(updated, destination.replyIds);
      destination.entries = entries;
      if (bound) this.publish('activity');
      this.saveActivity(
        projectId,
        entries.filter((item) => item.outcome !== 'working'),
      );
      return Promise.resolve();
    };
  }
  /** Latest finished activity per project that has not been handed to storage. */
  private unsavedActivity = new Map<string, WingmanActivity[]>();
  private activityWrites = new Map<string, Promise<void>>();
  /** CLI calls return without waiting for a durable activity log write. */
  private saveActivity(projectId: string, entries: WingmanActivity[]) {
    this.unsavedActivity.set(projectId, entries);
    if (!this.activityWrites.has(projectId))
      this.activityWrites.set(projectId, this.writeActivity(projectId));
  }
  private async writeActivity(projectId: string) {
    // Commands finishing in the same turn, or during a write, share one write.
    await Promise.resolve();
    let entries: WingmanActivity[] | undefined;
    while ((entries = this.unsavedActivity.get(projectId))) {
      this.unsavedActivity.delete(projectId);
      let activityError: string | null = null;
      try {
        await this.storage.writeActivity(projectId, entries);
      } catch (error) {
        activityError = `Could not save Wingman activity: ${String(error)}`;
      }
      if (
        this.projectId === projectId &&
        this.activityError !== activityError
      ) {
        this.activityError = activityError;
        this.publish('activity');
      }
    }
    // Deleted in the same turn as the final check, so no save is stranded.
    this.activityWrites.delete(projectId);
  }
  /** Waits until every finished activity entry has been written or has failed. */
  async flushActivity(): Promise<void> {
    while (this.activityWrites.size)
      await Promise.all(this.activityWrites.values());
  }
  private loadError: string | null = null;
  private loading = false;
  private abandonLoad = () => {
    /* Nothing is loading. */
  };
  private paused = false;
  private resumes = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private listeners = new Set<(change: MessagingChange) => void>();
  private conversationToken: string = crypto.randomUUID();
  private channel:
    { project: string; chatOnly: boolean; listening: boolean } | undefined;
  setChannel(project: string, chatOnly: boolean, listening: boolean) {
    this.channel = { project, chatOnly, listening };
    if (project === this.projectId) this.publish();
  }
  private waiters = new Set<symbol>();
  private get waitToken() {
    return `${this.conversationToken}.${String(this.resumes)}`;
  }
  constructor(private storage: MessagingStorage) {}

  async checkImages(rows: ReturnType<typeof wireMessage>[]) {
    if (!this.storage.unreadablePaths) return;
    const images = rows.flatMap((row) => [
      ...row.attachments,
      ...(row.views ?? []).flatMap((view) => (view.image ? [view.image] : [])),
    ]);
    const paths = new Set(
      images.flatMap((image) => (image.path ? [image.path] : [])),
    );
    if (!paths.size) return;
    const missing = new Set(await this.storage.unreadablePaths([...paths]));
    for (const image of images) {
      if (!image.path) continue;
      if (missing.has(image.path)) image.unavailable = true;
      else delete image.unavailable;
    }
  }

  private imageQueue = Promise.resolve();
  private imageReads = new Map<
    string,
    { result: Promise<string>; consumers: (AbortSignal | undefined)[] }
  >();
  async loadImage(image: Attachment, signal?: AbortSignal): Promise<string> {
    const { path, dataUrl } = image;
    if (!path || !dataUrl.endsWith(',') || !this.storage.readImage)
      return dataUrl;
    const read = this.storage.readImage.bind(this.storage);
    const project = this.imageReads;
    const existing = project.get(path);
    if (existing) {
      existing.consumers.push(signal);
      return dataUrl + (await existing.result);
    }
    const consumers = [signal];
    // Recheck visibility when the previous read finishes. Fast scrolling can
    // move many thumbnails through the viewport during one disk read.
    const result = this.imageQueue.then(async () => {
      if (
        project !== this.imageReads ||
        consumers.every((item) => item?.aborted)
      ) {
        // A returning thumbnail must not join the skipped read before finish runs.
        project.delete(path);
        return '';
      }
      const data = await read(path);
      return project === this.imageReads ? data : '';
    });
    project.set(path, { result, consumers });
    const finish = () => {
      if (project.get(path)?.result === result) project.delete(path);
    };
    this.imageQueue = result.then(finish, finish);
    return dataUrl + (await result);
  }
  status() {
    return {
      projectId: this.projectId,
      paused: this.paused,
      waiting:
        this.waiters.size > 0 ||
        (this.channel?.project === this.projectId && this.channel.listening),
      chatOnly:
        this.channel?.project === this.projectId && this.channel.chatOnly,
      loading: this.loading,
      loadError: this.loadError,
      activityError: this.activityError,
    };
  }
  snapshot(after = 0) {
    return {
      ...this.status(),
      messages: structuredClone(
        this.messages.filter((message) => message.id > after),
      ),
    };
  }
  /** CLI delivery creates isolated metadata without copying screenshot contents. */
  delivery(after = 0, projectId?: string) {
    if (projectId !== undefined && projectId !== this.projectId)
      return { projectId, messages: [] };
    // Agents usually poll with the last ID they saw.
    if (after >= this.lastMessageId)
      return { projectId: this.projectId, messages: [] };
    return {
      projectId: this.projectId,
      messages: this.messages
        .filter((message) => message.id > after)
        .map(wireMessage),
    };
  }
  checkCursor(after: number, projectId?: string) {
    if (
      !this.projectId ||
      (projectId !== undefined && projectId !== this.projectId)
    )
      return;
    const lastId = this.lastMessageId;
    if (!this.loadError && after > lastId)
      throw new Error(
        `messagesAfter is ahead of the last message ID (${String(lastId)}) for this project.`,
      );
  }
  get lastMessageId(): number {
    return this.messages.at(-1)?.id ?? 0;
  }
  subscribe(fn: (change: MessagingChange) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
  private publish(change: MessagingChange = 'status') {
    this.listeners.forEach((fn) => {
      fn(change);
    });
  }
  private schedule<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn);
    this.queue = result.catch(() => undefined);
    return result;
  }
  bind(projectId: string | null): Promise<void> {
    this.abandonLoad();
    return this.schedule(async () => {
      let messages: Message[] = [];
      let loadError: string | null = null;
      try {
        if (projectId !== null) messages = await this.storage.read(projectId);
      } catch (error) {
        loadError = conversationError(error);
      }
      const history = {
        entries: [] as WingmanActivity[],
        replyIds: messages
          .filter((message) => message.sender === 'agent')
          .map((message) => message.id),
      };
      let activityError: string | null = null;
      // Persist the outgoing project, then read the incoming one after any
      // command finishing during the read has also been saved.
      do {
        await this.flushActivity();
        if (!projectId) break;
        try {
          history.entries = await this.storage.readActivity(projectId);
          activityError = null;
        } catch (error) {
          history.entries = [];
          activityError = historyError(error);
        }
      } while (this.activityWrites.has(projectId));
      // Commands finishing during these reads still see the outgoing project.
      this.history = history;
      this.activityError = activityError;
      this.loadError = loadError;
      this.loading = false;
      this.projectId = projectId;
      this.imageReads = new Map();
      this.messages = messages;
      this.conversationToken = crypto.randomUUID();
      this.waiters.clear();
      this.publish('bind');
    });
  }
  /** Bind now and fill the conversation in when storage answers, so a slow or
   * failed chat never holds up its project. Sends queue behind the load. The
   * next bind abandons it, and nothing it reads later is kept. */
  bindEarly(projectId: string): Promise<void> {
    this.abandonLoad();
    const abandoned = new Promise<null>((resolve) => {
      this.abandonLoad = () => {
        resolve(null);
      };
    });
    return this.schedule(async () => {
      this.history = { entries: [], replyIds: [] };
      this.activityError = null;
      this.loadError = null;
      this.loading = true;
      this.projectId = projectId;
      this.imageReads = new Map();
      this.messages = [];
      this.paused = false;
      this.conversationToken = crypto.randomUUID();
      this.waiters.clear();
      this.publish('bind');
      const results = await Promise.race([
        abandoned,
        Promise.allSettled([
          this.storage.read(projectId),
          this.storage.readActivity(projectId),
        ]),
      ]);
      if (!results) return;
      const [messages, activity] = results;
      if (messages.status === 'fulfilled') this.messages = messages.value;
      else this.loadError = conversationError(messages.reason);
      if (activity.status === 'rejected')
        this.activityError = historyError(activity.reason);
      const live = this.history.entries;
      // Work shown while loading belongs after the messages that just arrived.
      for (const entry of live) entry.afterMessageId = this.lastMessageId;
      const replyIds = this.messages
        .filter((message) => message.sender === 'agent')
        .map((message) => message.id);
      const saved = activity.status === 'fulfilled' ? activity.value : [];
      this.history = { entries: [...saved, ...live], replyIds };
      this.loading = false;
      this.publish('load');
    });
  }
  /** Resolves once the current load and any sends before it have finished. */
  async settled(): Promise<void> {
    await this.queue;
  }
  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (!paused) this.resumes++;
    this.publish();
  }
  /** Merge a remote delivery behind any in-progress send without resetting drafts. */
  receive(
    projectId: string,
    messages: Message[],
    paused: boolean,
  ): Promise<void> {
    return this.schedule(() => {
      if (projectId !== this.projectId) return Promise.resolve();
      this.setPaused(paused);
      const incoming = messages.filter(
        (message) => message.id > this.lastMessageId,
      );
      if (incoming.length) {
        this.messages.push(...incoming);
        for (const message of incoming)
          if (message.sender === 'agent')
            this.history.replyIds.push(message.id);
        this.publish('message');
      }
      return Promise.resolve();
    });
  }
  stopWaiting(): void {
    this.conversationToken = crypto.randomUUID();
    this.waiters.clear();
    this.publish();
  }
  /** A ticket stays invalid after any intervening pause, even after resume. */
  cliTicket(): () => void {
    const resumes = this.resumes;
    const paused = this.paused;
    return () => {
      if (paused || this.paused || resumes !== this.resumes)
        throw Object.assign(
          new Error(
            'Wingman is paused. Say so once in Wingman using messages.send, then call messages.wait for resume.',
          ),
          { code: 'WINGMAN_PAUSED' },
        );
    };
  }
  scheduleCli<T>(
    enqueue: (operation: () => Promise<T>) => Promise<T>,
    operation: () => Promise<T>,
  ): Promise<T> {
    const ticket = this.cliTicket();
    return new Promise<T>((resolve, reject) => {
      try {
        ticket();
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const unsubscribe = this.subscribe(() => {
        try {
          ticket();
        } catch (error) {
          unsubscribe();
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
      void enqueue(() => {
        unsubscribe();
        ticket();
        return operation();
      }).then(resolve, reject);
    });
  }
  resolveViews(requests: ReplyView[]): MessageView[] {
    return requests.map(({ viewId, caption, annotations = [] }) => {
      const visual = this.activity.find((entry) => entry.id === viewId)?.visual;
      if (!visual?.frame || visual.projectId !== this.projectId)
        throw new Error(`Unknown rendered view: ${viewId}`);
      for (const shape of annotations) {
        if (
          shape.kind === 'freehand' ||
          shape.points.some(
            ({ x, y }) =>
              ![x, y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1),
          )
        )
          throw new Error(
            'Reply annotations require normalized coordinates from 0 to 1 and an agent-supported shape',
          );
        validateAnnotationShape(shape);
      }
      return {
        ...visual,
        frame: visual.frame,
        ...(caption === undefined ? {} : { caption }),
        annotations,
      };
    });
  }
  send(
    text: string,
    attachments: Attachment[],
    sender: 'user' | 'agent',
    views: MessageView[] = [],
  ): Promise<Message> {
    const projectId = this.projectId;
    const copies = structuredClone(attachments);
    const savedViews = structuredClone(views);
    return this.schedule(async () => {
      // An abandoned load leaves nothing to number the message after.
      if (!projectId || projectId !== this.projectId || this.loading)
        throw new Error('Open a project before sending a message');
      if (this.loadError) throw new Error(this.loadError);
      if (savedViews.some((view) => view.projectId !== projectId))
        throw new Error('View belongs to another project');
      if (!text.trim() && copies.length === 0 && !savedViews.length)
        throw new Error('A message needs text or an attachment');
      const images = [
        ...copies,
        ...savedViews.flatMap((view) => (view.image ? [view.image] : [])),
      ];
      for (const image of images)
        if (image.path && image.dataUrl.endsWith(','))
          image.dataUrl = await this.loadImage(image);
      if (
        copies.length + savedViews.length > 8 ||
        images.reduce(
          (size, attachment) => size + attachment.dataUrl.length,
          0,
        ) >
          32 * 1024 * 1024
      )
        throw new Error(
          'A message supports up to 8 images and 32 MiB of encoded image data',
        );
      const exported = await Promise.all(
        copies.map((a) => this.storage.exportAttachment(a)),
      );
      for (const view of savedViews)
        if (view.image)
          view.image = await this.storage.exportAttachment(view.image);
      const message: Message = {
        id: (this.messages.at(-1)?.id ?? 0) + 1,
        sender,
        text,
        createdAt: new Date().toISOString(),
        attachments: exported,
        ...(savedViews.length ? { views: savedViews } : {}),
      };
      const messages = [...this.messages, message];
      await this.storage.write(projectId, messages);
      this.messages = messages;
      if (sender === 'agent') this.history.replyIds.push(message.id);
      this.publish('message');
      return structuredClone(message);
    });
  }
  async read(after = 0, waitMs = 0): Promise<Message[]> {
    if (this.loadError) throw new Error(this.loadError);
    const projectId = this.projectId;
    const available = () => this.messages.some((message) => message.id > after);
    const read = () =>
      structuredClone(this.messages.filter((message) => message.id > after));
    if (available() || !waitMs || !projectId) return read();
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        unsubscribe();
        resolve();
      };
      // Activity never changes the transcript or its project.
      const unsubscribe = this.subscribe((change) => {
        if (change === 'activity') return;
        if (this.projectId !== projectId || available()) finish();
      });
      const timer = setTimeout(finish, Math.min(25000, Math.max(0, waitMs)));
    });
    return this.projectId === projectId ? read() : [];
  }
  async wait(
    after = 0,
    timeoutMs = 25000,
    waitToken = this.waitToken,
  ): Promise<MessageWait> {
    if (this.loadError) throw new Error(this.loadError);
    const projectId = this.projectId;
    if (!projectId)
      throw new Error('Open a project before waiting for messages');
    const read = () => this.messages.filter((message) => message.id > after);
    const status = (): MessageWait['status'] => {
      if (projectId !== this.projectId) return 'project_changed';
      if (!waitToken.startsWith(this.conversationToken + '.')) return 'ended';
      if (waitToken !== this.waitToken) return 'resumed';
      return read().some((message) => message.sender === 'user')
        ? 'messages'
        : 'timeout';
    };
    if (status() === 'timeout' && timeoutMs > 0) {
      const waiter = Symbol();
      this.waiters.add(waiter);
      try {
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            unsubscribe();
            resolve();
          };
          const unsubscribe = this.subscribe((change) => {
            if (change !== 'activity' && status() !== 'timeout') finish();
          });
          const timer = setTimeout(finish, Math.min(25000, timeoutMs));
          this.publish();
        });
      } finally {
        this.waiters.delete(waiter);
        this.publish();
      }
    }
    const outcome = status();
    const messages =
      outcome === 'project_changed' ? [] : structuredClone(read());
    return {
      status: outcome,
      projectId,
      waitToken: outcome === 'resumed' ? this.waitToken : waitToken,
      messages,
    };
  }
}
