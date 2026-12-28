import { commandRegistry } from '../core/commands';
import { ProjectConflictError, ProjectSession } from '../core/session';
import type { CommandRequest, CommandResult, Project } from '../core/types';
import type { LibraryStorage } from '../platform/assembly-library';
import type {
  Asset,
  AssetRange,
  ProjectStorage,
} from '../platform/storage-model';
import type { PdfDocuments } from '../pdf/documents';
import { api, CloudError, request, retry } from './api';
import { uploadSource } from './upload';
import { heartbeat } from './heartbeat';
import { smallFile } from '../pdf/seek-index';
import { assist } from './browser-compute';
import { Conversation } from './conversation';
import { reuseModel, type DeviceRequest, type ReuseRequest } from './jobs';
import type {
  Directory,
  EditResult,
  LiveNotice,
  ProjectSync,
} from './protocol';

type Summary = Omit<CommandResult, 'project'>;
type Commit = EditResult & { sync: ProjectSync };
type Header =
  'Live' | 'Connecting' | 'Reconnecting' | 'Sign in again' | 'Cloud';
export type Panel = 'projects' | 'agents' | 'team';
export type Signal =
  | { type: 'status' }
  | { type: 'panel'; panel: Panel }
  | { type: 'notice'; notice: LiveNotice };

class HostedSession extends ProjectSession {
  private timeline: ProjectSync['history'];
  private tail = Promise.resolve();
  private loading = false;
  private pending = false;
  closed = false;
  constructor(
    project: Project,
    private readonly store: CloudStorage,
    initial: ProjectSync,
  ) {
    super(project);
    this.timeline = initial.history;
  }
  override get canUndo() {
    return this.timeline.undo.length > 0;
  }
  override get canRedo() {
    return this.timeline.redo.length > 0;
  }
  override get history() {
    return structuredClone(this.timeline);
  }
  private async apply(sync: ProjectSync) {
    try {
      this.accept(sync);
    } catch (error) {
      if (!sync.changes || sync.snapshot) throw error;
      // A failed suffix is atomic. Recover the accepted head without
      // resubmitting an edit that the server already committed.
      const full = await api<ProjectSync>(
        'projects/' + this.observation.projectId,
      );
      if (!full.snapshot || full.revision < sync.revision) throw error;
      this.accept(full);
    }
  }
  private accept(sync: ProjectSync) {
    if (this.closed || sync.revision < this.observation.expectedRevision)
      return;
    if (
      !sync.snapshot &&
      sync.revision > this.observation.expectedRevision &&
      sync.changes?.at(-1)?.revision !== sync.revision
    )
      throw new Error('Incomplete project update');
    const previous = this.timeline;
    this.timeline = sync.history;
    try {
      this.synchronize(sync.snapshot ?? sync.changes ?? []);
    } catch (error) {
      this.timeline = previous;
      throw error;
    }
    this.store.synced(this);
    this.store.offerModel(this);
  }
  private queue<T>(operation: () => Promise<T>) {
    const result = this.tail.then(operation);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  refresh(onlyPending = false) {
    if (onlyPending && !this.pending) return;
    this.pending = true;
    if (this.loading || this.closed || this.store.drafting()) return;
    this.loading = true;
    void this.queue(async () => {
      try {
        while (this.pending && !this.closed && !this.store.drafting()) {
          this.pending = false;
          const { projectId, expectedRevision } = this.observation;
          const data = await api<ProjectSync>(
            `projects/${projectId}?after=${String(expectedRevision)}`,
          );
          if (!this.store.drafting()) await this.apply(data);
          else this.pending = true;
        }
      } catch (reason) {
        if (!this.closed) this.store.lost(reason);
      } finally {
        this.loading = false;
      }
    });
  }
  private mutation(call: CommandRequest) {
    return commandRegistry.some(
      (entry) => entry.name === call.name && entry.mutates,
    );
  }
  override dispatch(call: CommandRequest): Promise<CommandResult> {
    if (!this.mutation(call)) return super.dispatch(call);
    return this.dispatchWithoutProject(call).then((result) => ({
      ...result,
      project: this.project,
    }));
  }
  override dispatchWithoutProject(call: CommandRequest): Promise<Summary> {
    if (!this.mutation(call)) return super.dispatchWithoutProject(call);
    const { name, payload, takeoffId, expectedRevision, projectId } =
      structuredClone(call);
    const edit = {
      name,
      payload,
      takeoffId,
      expectedRevision,
      operationId: crypto.randomUUID(),
    };
    return this.queue(async () => {
      if (this.closed || projectId !== this.observation.projectId)
        throw new Error('Project is no longer active');
      if (this.store.directory.user.role === 'viewer')
        throw new Error('This project is read only.');
      try {
        await this.store.upload();
        const reply = await retry(() =>
          api<Commit>('projects/' + projectId + '/edit', 'POST', edit),
        );
        await this.apply(reply.sync);
        return reply.result;
      } catch (error) {
        if (error instanceof CloudError && error.status === 409) {
          this.refresh();
          throw new ProjectConflictError(
            projectId,
            this.observation.expectedRevision,
            error.message,
          );
        }
        throw error;
      }
    });
  }
}

/** Browser-side project adapter. Mutations send commands and get deltas back.
 * UI measurements, interactive previews and page preparation stay local. */
export class CloudStorage implements ProjectStorage {
  readonly chat = new Conversation();
  private projectId: string | null = null;
  private initial: ProjectSync | undefined;
  private staged = new Map<string, Asset & { blocks?: number[] }>();
  private current: HostedSession | undefined;
  private socket: WebSocket | undefined;
  private monitor: ReturnType<typeof heartbeat> | undefined;
  private retryTimer: number | undefined;
  private failures = 0;
  private limitedUntil = 0;
  private pdf: PdfDocuments | undefined;
  private listeners = new Set<(event: Signal) => void>();
  private device = false;
  private ready = false;
  readonly namespace: string;
  status: Header = 'Cloud';
  progress = '';
  drafting = () => false;
  constructor(public directory: Directory) {
    const { orgId, id } = directory.user;
    this.namespace = '-' + orgId + '-' + id;
    try {
      this.device =
        localStorage.getItem('bluewing.compute' + this.namespace) === 'on';
    } catch {
      /* Optional preference. */
    }
  }
  private publish(event: Signal = { type: 'status' }) {
    for (const listener of this.listeners) listener(event);
  }
  subscribe(listener: (event: Signal) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  show(panel: Panel = 'projects') {
    this.publish({ type: 'panel', panel });
  }
  get deviceEnabled() {
    return this.device;
  }
  setDevice(enabled: boolean) {
    this.device = enabled;
    try {
      localStorage.setItem(
        'bluewing.compute' + this.namespace,
        enabled ? 'on' : 'off',
      );
    } catch {
      /* Session only. */
    }
    this.publish();
    if (this.current) this.connect();
  }
  async list() {
    const directory = await api<Directory>('account');
    if (directory.user.id !== this.directory.user.id)
      throw new Error('Account changed. Reload the page.');
    this.directory = directory;
    this.publish();
    return directory;
  }
  get projects() {
    return this.directory.projects.map((p) => ({ path: p.id, name: p.name }));
  }
  readonly library: LibraryStorage = {
    read: async () => JSON.stringify(await api('library')),
    write: async (data) => {
      await api('library', 'PUT', JSON.parse(data) as unknown);
    },
  };
  open(path: string) {
    if (!/^[a-f0-9-]{36}$/.test(path))
      throw new Error('Choose a project in this organization');
    this.projectId = path;
    return Promise.resolve();
  }
  async load() {
    const sync = await api<ProjectSync>(this.path());
    if (!sync.snapshot) throw new Error('Project is unavailable');
    this.initial = sync;
    return sync.snapshot;
  }
  async initialize(project: Project) {
    const snapshot = await retry(() =>
      api<Project>('projects', 'POST', { id: project.id, name: project.name }),
    );
    Object.assign(project, snapshot);
    this.initial = {
      revision: project.revision,
      history: { undo: [], redo: [] },
    };
  }
  attach(project: Project, pdf: PdfDocuments) {
    if (!this.initial || project.id !== this.projectId)
      throw new Error('Open the project first.');
    this.pdf = pdf;
    this.failures = 0;
    this.current = new HostedSession(project, this, this.initial);
    this.initial = undefined;
    history.replaceState(
      null,
      '',
      '/?project=' + encodeURIComponent(project.id),
    );
    this.connect();
    document.addEventListener('visibilitychange', this.visibility);
    window.addEventListener('online', this.online);
    return this.current;
  }
  catchUp() {
    this.current?.refresh(true);
  }
  draftContext(id: string, revision: number) {
    const active = this.current;
    if (
      !active ||
      !this.pdf ||
      active.observation.projectId !== id ||
      active.observation.expectedRevision !== revision
    ) {
      this.refresh();
      throw new Error(
        'The project changed. Wait for the latest edits and review again.',
      );
    }
    return { project: active.project, pdf: this.pdf };
  }
  refresh() {
    this.current?.refresh();
  }
  private online = () => {
    if (!this.ready) this.connect();
    else this.refresh();
  };
  offerModel(session = this.current) {
    if (
      session &&
      session === this.current &&
      this.device &&
      this.socket?.readyState === WebSocket.OPEN
    ) {
      this.socket.send(
        'model::' + String(session.observation.expectedRevision),
      );
    }
  }
  private visibility = () => {
    if (this.socket?.readyState === WebSocket.OPEN && this.device)
      this.socket.send(
        document.visibilityState === 'visible' ? 'ready:1' : 'ready:0',
      );
    if (document.visibilityState === 'visible') {
      this.offerModel();
      this.online();
    }
  };
  private disconnect() {
    this.monitor?.stop();
    this.monitor = undefined;
    if (this.retryTimer !== undefined) window.clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.ready = false;
    const old = this.socket;
    this.socket = undefined;
    old?.close();
  }
  synced(session: HostedSession) {
    // Opening a socket does not establish that deltas can be applied.
    // Never clear the backoff on an old project's late response.
    if (session === this.current && this.ready) this.failures = 0;
  }
  private reconnect() {
    this.disconnect();
    if (!this.current) return;
    this.status = 'Reconnecting';
    this.publish();
    this.retryTimer = window.setTimeout(
      () => {
        this.connect();
      },
      Math.max(
        this.limitedUntil - Date.now(),
        Math.min(30000, 750 * 2 ** this.failures++),
      ),
    );
  }
  lost(error: unknown) {
    if (
      error instanceof CloudError &&
      (error.status === 401 || error.status === 403)
    ) {
      this.disconnect();
      this.status = 'Sign in again';
      this.publish();
      return;
    }
    if (error instanceof CloudError && error.status === 429)
      this.limitedUntil = Date.now() + 60000;
    // The failed read is already our probe. Do not run it again on close.
    this.reconnect();
  }
  private connect() {
    if (!this.current || !this.projectId) return;
    if (this.limitedUntil > Date.now()) {
      this.reconnect();
      return;
    }
    this.disconnect();
    const url = new URL('/api/' + this.path() + '/live', location.origin);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('member', this.directory.user.id);
    if (this.device) url.searchParams.set('compute', '1');
    this.status = this.failures ? 'Reconnecting' : 'Connecting';
    this.publish();
    const socket = new WebSocket(url);
    this.socket = socket;
    this.retryTimer = window.setTimeout(() => {
      if (this.socket === socket && socket.readyState === WebSocket.CONNECTING)
        this.connect();
    }, 15_000);
    socket.onopen = () => {
      if (this.socket !== socket) return;
      window.clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      this.monitor = heartbeat(
        () => {
          socket.send('ping');
        },
        () => {
          if (this.socket === socket) this.connect();
        },
      );
      this.ready = true;
      this.status = 'Live';
      socket.send('survey:1');
      this.publish();
      this.visibility();
      if (document.visibilityState !== 'visible') this.refresh();
      void this.chat.refresh();
    };
    socket.onmessage = (event) => {
      if (socket !== this.socket) return;
      this.monitor?.received();
      if (typeof event.data !== 'string' || event.data === 'pong') return;
      let message = JSON.parse(event.data) as
        LiveNotice | DeviceRequest | ReuseRequest;
      if (message.kind === 'model') {
        const head = this.current?.observation;
        if (
          !this.current ||
          message.job.workId ||
          head?.projectId !== message.job.projectId ||
          head.expectedRevision !== message.job.revision
        ) {
          socket.send('miss:' + message.jobId);
          this.offerModel();
          return;
        }
        message = reuseModel(message, this.current.project);
      }
      if (message.kind === 'compute') {
        if (this.device && this.pdf && this.projectId)
          void assist(this.pdf, this.projectId, socket, message);
        else socket.send(message.jobId);
        return;
      }
      this.publish({ type: 'notice', notice: message });
      if (message.kind === 'message' || message.kind === 'control')
        void this.chat.refresh();
      if (
        this.current &&
        message.revision > this.current.observation.expectedRevision
      )
        this.refresh();
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      // A failed handshake hides its status. Probe for revoked access.
      const probe = !this.ready;
      this.reconnect();
      if (probe) this.refresh();
    };
  }
  private path() {
    if (!this.projectId) throw new Error('No cloud project is open');
    return 'projects/' + this.projectId;
  }
  stageAsset(asset: Asset) {
    this.staged.set(asset.id, asset);
  }
  indexAsset(id: string, blocks: number[]) {
    const file = this.staged.get(id);
    if (file) file.blocks = blocks;
  }
  discardStagedAssets() {
    this.staged.clear();
  }
  async upload() {
    for (const [id, asset] of this.staged) {
      const { data, name } = asset;
      await uploadSource(
        this.path(),
        {
          id,
          name,
          length: data.length,
          ...(asset.blocks ? { blocks: asset.blocks } : {}),
          read: (offset, length) => data.subarray(offset, offset + length),
        },
        (status) => {
          this.progress = status;
          this.publish();
        },
      );
      this.staged.delete(id);
    }
  }
  async openAsset(id: string): Promise<AssetRange> {
    const path = this.path() + '/assets/' + encodeURIComponent(id);
    const head = await request(path, 'HEAD');
    const size = Number(head.headers.get('content-length'));
    if (!Number.isSafeInteger(size) || size <= 0)
      throw new Error('PDF length missing');
    const blocks = new Map<number, Promise<Uint8Array>>();
    const blockSize = smallFile;
    const fetchBlock = async (
      begin: number,
      end = Math.min(size, begin + blockSize),
    ) => {
      const response = await request(path, 'GET', undefined, {
        Range: `bytes=${String(begin)}-${String(end - 1)}`,
      });
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (response.status !== 206 || bytes.length !== end - begin)
        throw new Error('Incomplete PDF range');
      return bytes;
    };
    if (
      size > smallFile &&
      globalThis.crossOriginIsolated &&
      typeof SharedArrayBuffer === 'function'
    ) {
      const source = await request(path + '/directory').catch(() => undefined);
      if (source?.status === 200) {
        const directory = new Uint8Array(await source.arrayBuffer());
        if (directory.length)
          return {
            length: size,
            directory,
            read: (offset, length) =>
              retry(() => fetchBlock(offset, offset + length)),
          };
      }
    }
    return {
      length: size,
      read: async (offset, length) => {
        if (offset < 0 || length < 0 || offset + length > size)
          throw new Error('PDF range out of bounds');
        const result = new Uint8Array(length);
        let cursor = offset;
        while (cursor < offset + length) {
          const begin = Math.floor(cursor / blockSize) * blockSize;
          let pending = blocks.get(begin);
          if (!pending) {
            pending = retry(() => fetchBlock(begin));
            blocks.set(begin, pending);
            if (blocks.size > 4) blocks.delete(blocks.keys().next().value ?? 0);
          }
          const block = await pending;
          const amount = Math.min(
            length - (cursor - offset),
            block.length - (cursor - begin),
          );
          result.set(
            block.subarray(cursor - begin, cursor - begin + amount),
            cursor - offset,
          );
          cursor += amount;
        }
        return result;
      },
      close: () => {
        blocks.clear();
        return Promise.resolve();
      },
    };
  }
  async readAsset(id: string) {
    return new Uint8Array(
      await (
        await request(this.path() + '/assets/' + encodeURIComponent(id))
      ).arrayBuffer(),
    );
  }
  loadBranches(): Promise<unknown[]> {
    return Promise.resolve([]);
  }
  saveBranches(): Promise<void> {
    throw new Error('Use MCP workspaces for hosted branches');
  }
  save(): Promise<void> {
    throw new Error('Hosted edits must use the command API');
  }
  close() {
    if (this.current) history.replaceState(null, '', '/');
    if (this.current) this.current.closed = true;
    this.current = undefined;
    this.projectId = null;
    this.initial = undefined;
    this.pdf = undefined;
    this.disconnect();
    this.discardStagedAssets();
    this.status = 'Cloud';
    this.publish();
    document.removeEventListener('visibilitychange', this.visibility);
    window.removeEventListener('online', this.online);
    return Promise.resolve();
  }
}
