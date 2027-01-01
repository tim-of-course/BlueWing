import { commandRegistry } from '../core/commands';
import { ProjectConflictError, ProjectSession } from '../core/session';
import type {
  CommandCall,
  CommandRequest,
  CommandResult,
  Project,
  Sheet,
} from '../core/types';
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
import { sharedPreviews } from './previews';
import { smallFile } from '../pdf/seek-index';
import {
  assist,
  closeCalculator,
  type SerializedRequest,
} from './browser-compute';
import { Conversation } from './conversation';
import {
  catchUpHeader,
  complete,
  openProject,
  syncProject,
} from './open-project';
import { expandOwnership } from './ownership-delta';
import type { DeviceRequest, ReuseRequest } from './jobs';
import type {
  Directory,
  EditResult,
  HandoffInfo,
  LiveNotice,
  ProjectSync,
} from './protocol';

type Summary = Omit<CommandResult, 'project'>;
type Commit = EditResult & { sync: ProjectSync };
type Header =
  | 'Live'
  | 'Connecting'
  | 'Reconnecting'
  | 'Sign in again'
  | 'Project deleted'
  | 'Cloud';
export type Panel = 'projects' | 'agents' | 'skills' | 'team';
export type Signal =
  | { type: 'status' }
  | { type: 'panel'; panel: Panel }
  | { type: 'notice'; notice: LiveNotice };

/** Update the screen at most this often, in milliseconds, while edits arrive. */
const batchDelay = 50;
const maxArrived = 50;

/** Accept only what a fetch from the revision before would have returned. */
function oneEdit(revision: number, sync: Partial<ProjectSync> | undefined) {
  const { changes, history } = sync ?? {};
  if (
    !Array.isArray(changes) ||
    changes.length !== 1 ||
    changes[0]?.revision !== revision ||
    !Array.isArray(history?.undo) ||
    !Array.isArray(history.redo)
  )
    return;
  return { revision, changes, history };
}

/** A hidden tab may fall this many edits behind before it catches up. The
 * server merges an edit made up to 50 behind, so one made just after showing
 * the tab still saves. */
const hiddenLag = 25;
const hidden = () => document.visibilityState === 'hidden';

class HostedSession extends ProjectSession {
  private timeline: ProjectSync['history'];
  private tail = Promise.resolve();
  private loading = false;
  private pending = false;
  private serialized: { revision: number; text: string } | undefined;
  /** An update did not fit this tab's copy. Replace it with a snapshot. */
  private stale = false;
  /** Consecutive edits that came with their notices, not yet applied. */
  private arrived: ProjectSync[] = [];
  private batch: ReturnType<typeof setTimeout> | undefined;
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
  private apply(sync: ProjectSync) {
    if (this.closed || sync.revision < this.observation.expectedRevision)
      return;
    let update;
    try {
      update =
        sync.snapshot ??
        expandOwnership(sync.changes ?? [], () => this.workspaceView());
    } catch {
      // The server already saved these edits, so do not report one as failed.
      this.stale = true;
      this.refresh();
      return;
    }
    if (sync.snapshot) this.stale = false;
    this.timeline = sync.history;
    this.synchronize(update);
    this.arrived = this.arrived.filter(
      ({ revision }) => revision > this.observation.expectedRevision,
    );
    this.store.synced(this);
    this.store.offerModel(this);
  }
  /** Each page of an estimate asks for this. Only the server's commits, which
   * always raise the revision, can change a hosted project. */
  override serializeProject() {
    const revision = this.observation.expectedRevision;
    if (this.serialized?.revision !== revision)
      this.serialized = { revision, text: super.serializeProject() };
    return this.serialized.text;
  }
  private queue<T>(operation: () => Promise<T>) {
    const result = this.tail.then(operation);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  private latest() {
    const { projectId, expectedRevision } = this.observation;
    return syncProject(
      `projects/${projectId}?after=${String(this.stale ? -1 : expectedRevision)}`,
    );
  }
  /** A saved edit was announced, usually with the edit itself. */
  announced(revision: number, edit: LiveNotice['sync']) {
    const { expectedRevision } = this.observation;
    if (revision <= expectedRevision) return;
    const last = this.arrived.at(-1)?.revision ?? expectedRevision;
    const sync = oneEdit(revision, edit);
    // Without this edit, or one before it, only the server can fill the gap.
    if (!sync || revision > last + 1) {
      this.refresh();
      return;
    }
    if (revision <= last) return;
    this.arrived.push(sync);
    // A long draft or a sleeping tab asks once instead of keeping them all.
    if (this.arrived.length > maxArrived) {
      this.arrived = [];
      this.refresh();
      return;
    }
    // A burst of edits is one update on screen, as it is when fetched.
    this.batch ??= setTimeout(() => {
      this.batch = undefined;
      this.catchUp();
    }, batchDelay);
  }
  refresh() {
    this.pending = true;
    this.catchUp();
  }
  /** Bring this copy up to date once no draft or request is in the way. */
  catchUp() {
    const behind = () => this.pending || this.arrived.length > 0;
    if (!behind() || this.loading || this.closed || this.store.drafting())
      return;
    this.loading = true;
    void this.queue(async () => {
      try {
        while (behind() && !this.closed && !this.store.drafting()) {
          const last = this.arrived.at(-1);
          const next = this.observation.expectedRevision + 1;
          if (
            last &&
            !this.pending &&
            !this.stale &&
            this.arrived[0]?.revision === next
          ) {
            const changes = this.arrived.flatMap((sync) => sync.changes ?? []);
            this.arrived = [];
            try {
              this.apply({ ...last, changes });
            } catch {
              // Do not build on a copy this edit may have left in doubt.
              this.stale = true;
              this.pending = true;
            }
            continue;
          }
          // This reply includes every edit announced so far.
          this.pending = false;
          this.arrived = [];
          const data = await this.latest();
          if (!this.store.drafting()) this.apply(data);
          else this.pending = true;
        }
      } catch (reason) {
        // Reconnecting fetches whatever was announced in the meantime.
        clearTimeout(this.batch);
        this.batch = undefined;
        this.arrived = [];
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
  override async dispatchWithoutProject(
    call: CommandRequest,
  ): Promise<Summary> {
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
    const check = () => {
      if (this.closed || projectId !== this.observation.projectId)
        throw new Error('Project is no longer active');
      if (this.store.directory.user.role === 'viewer')
        throw new Error('This project is read only.');
    };
    check();
    const upload = this.store.upload({ name, payload });
    const pages = upload && (await upload);
    return this.queue(async () => {
      for (let attempt = 0; ; attempt++) {
        check();
        // Only a batch of new PDF pages is independent of intervening edits.
        if (pages) {
          const current = this.workspaceView().sheets;
          if (pages.some((sheet) => Object.hasOwn(current, sheet.id)))
            throw new Error('A sheet with this ID already exists.');
          if (edit.expectedRevision < this.observation.expectedRevision) {
            edit.expectedRevision = this.observation.expectedRevision;
            let order = Math.max(
              -1,
              ...Object.values(current).map((s) => s.order ?? s.pageIndex),
            );
            for (const sheet of pages) sheet.order = ++order;
          }
        }
        try {
          const reply = await retry(() =>
            api<Commit>(
              'projects/' + projectId + '/edit',
              'POST',
              edit,
              catchUpHeader,
            ),
          );
          this.apply(complete(reply.sync));
          return reply.result;
        } catch (error) {
          if (!(error instanceof CloudError) || error.status !== 409)
            throw error;
          // A teammate's sheet change can beat its socket notice. Catch up
          // here, ahead of other queued work, and add the pages after it. A
          // saved import applies the same changes, even during a draft.
          // Each retry needs a newer revision and a new operation ID.
          if (pages && attempt < 20) {
            this.apply(await retry(() => this.latest()));
            if (this.observation.expectedRevision > edit.expectedRevision) {
              edit.operationId = crypto.randomUUID();
              continue;
            }
          }
          this.refresh();
          throw new ProjectConflictError(
            projectId,
            this.observation.expectedRevision,
            error.message,
          );
        }
      }
    });
  }
}

/** Browser-side project adapter. Mutations send commands and get deltas back.
 * UI measurements, interactive previews and page preparation stay local. */
export class CloudStorage implements ProjectStorage {
  readonly previews = sharedPreviews(
    () => this.path(),
    () => this.directory.user.role !== 'viewer',
  );
  readonly chat = new Conversation();
  private projectId: string | null = null;
  private initial: ProjectSync | undefined;
  private staged = new Map<
    string,
    Asset & {
      blocks?: number[];
      upload?: Promise<void>;
      stop?: AbortController;
    }
  >();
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
    const sync = await openProject(this.path());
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
    this.current?.catchUp();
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
    if (error instanceof CloudError && [401, 403, 404].includes(error.status)) {
      this.disconnect();
      // Returning to this tab checks again, in case it was recovered.
      this.status = error.status === 404 ? 'Project deleted' : 'Sign in again';
      this.publish();
      return;
    }
    if (error instanceof CloudError && error.status === 429)
      this.limitedUntil = Date.now() + 60000;
    // The failed read is already our probe. Do not run it again on close.
    this.reconnect();
  }
  private connect(retrying = false) {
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
    this.status = retrying || this.failures ? 'Reconnecting' : 'Connecting';
    this.publish();
    const socket = new WebSocket(url);
    this.socket = socket;
    this.retryTimer = window.setTimeout(() => {
      if (this.socket === socket && socket.readyState === WebSocket.CONNECTING)
        this.connect(true);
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
          if (this.socket === socket) this.connect(true);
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
      let message:
        LiveNotice | DeviceRequest | ReuseRequest | SerializedRequest;
      try {
        message = JSON.parse(event.data) as typeof message;
      } catch {
        this.refresh();
        return;
      }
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
        const { jobId, job } = message;
        const project = this.current.serializeProject();
        message = {
          kind: 'compute',
          jobId,
          job: { ...job, task: { ...job.task, project } },
        };
      }
      if (message.kind === 'compute') {
        if (this.device && this.pdf && this.projectId)
          void assist(this.pdf, this.projectId, socket, message);
        else socket.send(message.jobId);
        return;
      }
      const { sync, ...notice } = message;
      this.publish({ type: 'notice', notice });
      if (message.kind === 'message' || message.kind === 'control')
        void this.chat.refresh();
      if (
        this.current &&
        message.revision >
          this.current.observation.expectedRevision + (hidden() ? hiddenLag : 0)
      )
        this.current.announced(message.revision, sync);
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      // A failed handshake hides its status. Probe for revoked access.
      const probe = !this.ready;
      this.reconnect();
      if (probe) this.refresh();
    };
  }
  handoffs() {
    return api<HandoffInfo[]>(this.path() + '/handoffs');
  }
  async readHandoff(takeoffId: string) {
    const query = new URLSearchParams({ takeoffId }).toString();
    return (await request(this.path() + '/handoffs?' + query)).text();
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
    for (const { stop } of this.staged.values()) stop?.abort();
    this.progress = '';
    this.staged.clear();
  }
  upload(edit: CommandCall) {
    if (!this.staged.size) return;
    const commands =
      edit.name === 'batch'
        ? (edit.payload as { commands: CommandCall[] }).commands
        : [edit];
    const pages = commands
      .filter((c) => c.name === 'sheet.put')
      .map((c) => c.payload as Sheet);
    const assets = new Set(pages.map((page) => page.assetId));
    const uploads = [...assets]
      .map((id) => this.uploadAsset(id))
      .filter((pending) => pending !== undefined);
    if (!uploads.length) return;
    const append =
      uploads.length === assets.size && pages.length === commands.length;
    return Promise.all(uploads).then(() => (append ? pages : undefined));
  }
  private uploadAsset(id: string) {
    const asset = this.staged.get(id);
    if (!asset) return;
    const { data, name } = asset;
    const stop = (asset.stop ??= new AbortController());
    return (asset.upload ??= uploadSource(
      this.path(),
      {
        id,
        name,
        length: data.length,
        ...(asset.blocks ? { blocks: asset.blocks } : {}),
        read: (offset, length) => data.subarray(offset, offset + length),
      },
      (status) => {
        if (this.staged.get(id) !== asset) return;
        this.progress = status;
        this.publish();
      },
      stop,
    ).then(() => {
      stop.signal.throwIfAborted();
      this.staged.delete(id);
    }));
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
      from = path,
    ) => {
      const response = await request(from, 'GET', undefined, {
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
            pages: (offset, length) =>
              retry(() =>
                fetchBlock(offset, offset + length, path + '/directory'),
              ),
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
    closeCalculator();
    this.disconnect();
    this.discardStagedAssets();
    this.status = 'Cloud';
    this.publish();
    document.removeEventListener('visibilitychange', this.visibility);
    window.removeEventListener('online', this.online);
    return Promise.resolve();
  }
}
