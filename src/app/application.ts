import { takeoffProject, mainId } from '../core/takeoffs';
import { calculateSnapshot } from '../core/calculation-state';
import { invoke } from '@tauri-apps/api/core';
import {
  createProject,
  ProjectSession,
  BatchChildError,
  checkObservation,
  validatePayload,
  type BranchView,
} from '../core';
import { copyAssembly } from '../core/assemblies';
import { estiMakerTakeoff } from '../core/quantity-presentation';
import {
  AssemblyLibraryStore,
  libraryStorage,
} from '../platform/assembly-library';
import type {
  Assembly,
  AssemblyLibrary,
  BranchInfo,
  CommandCall,
  CommandResult,
  Project,
  Sheet,
} from '../core/types';
import { createStorage } from '../platform/storage';
import { NativeStorage } from '../platform/storage';
import type { AssetRange, ProjectStorage } from '../platform/storage-model';
import type { CloudStorage } from '../cloud/storage';
import { resolveConstruction } from '../core/applied-assemblies';
import type { CategoryFilter } from '../core/categories';
import {
  constructionSceneContext,
  prepareConstructionScene,
  sameConstructionSceneContext,
  defaultCamera,
  fitCamera,
  viewPresets,
  type ConstructionSceneContext,
  type DisplayMode,
  type Point3,
  type ViewPreset,
} from '../three/scene';
import { activateWebUpdate, installWebUpdate } from '../platform/updates';
import { PdfDocuments } from '../pdf/documents';
import { TextPrefetch } from '../pdf/text-prefetch';
import { pageNamingInstructions } from './page-naming';
import { estimatingSkill, projectFolder } from './estimating-skill';
import { PageImages, PAGE_RENDERER_VERSION } from '../pdf/page-images';
import { pageImageStore } from '../platform/page-image-store';
import {
  readNativeFile,
  releaseNativeFile,
  nativeFileSource,
  writeOutput,
} from './files';
import type { ImportedFile } from './files';
import { applicationCommands, cliCommandIndex, registry } from './registry';
import { renderImage, type RenderOptions } from './render';
import { Messaging, type Attachment, type ReplyView } from './messaging';
import {
  cliIntroduction,
  type CliConnection,
  type ConversationMode,
} from './cli-guide';
import { messagingStorage } from '../platform/messaging-storage';
import { activityCategory, changedTargets } from './wingman-activity';
import type {
  WingmanActivity,
  WingmanPresentation,
  WingmanVisual,
} from './wingman-types';
import type { acquireConstructionSnapshot } from '../three/renderer';
import { PerformanceRecorder } from '../performance/recorder';

export interface Observation {
  projectId: string;
  expectedRevision: number;
}
export interface ApplicationRequest extends CommandCall {
  projectId?: string;
  expectedRevision?: number;
  origin?: string;
  messagesAfter?: number;
  branch?: string;
}
export interface ApplicationResult {
  takeoff?: Pick<Project['takeoffs'][string], 'id' | 'name' | 'kind'>;
  data: unknown;
  projectId: string | null;
  revision: number | null;
  branch?: BranchInfo;
  mergedFromRevision?: number;
}

function isTakeoffScoped(request: ApplicationRequest) {
  return (
    !/^(project\.|takeoff\.(list|create|rename|delete|select)$|sheet\.(put|delete|naming\.)|library\.|messages\.|performance\.|wingman\.|help$|connect$|commands\.list$|history\.|web\.|branch\.(list|log|merge|rebase|discard)$)/.test(
      request.name,
    ) ||
    (request.name === 'sheet.put' &&
      typeof request.payload === 'object' &&
      request.payload !== null &&
      'calibration' in request.payload)
  );
}
/** Checks a takeoff like requireTakeoff, without copying the project. */
function requireTakeoffIn(
  session: Pick<ProjectSession, 'takeoffInfo'>,
  id: string,
) {
  const takeoff = session.takeoffInfo(id);
  if (!takeoff) throw new Error(`Unknown takeoff ${id}`);
  return takeoff;
}
/** Geometry on one construction level, resolved only when a render filters by level. */
function levelGeometryIds(project: Project, levelId: string): string[] {
  const resolved = resolveConstruction(project);
  return [
    ...Object.values(resolved.walls),
    ...Object.values(resolved.ceilings),
    ...Object.values(resolved.materials ?? {}),
  ]
    .filter((source) => source.levelId === levelId)
    .map((source) => source.geometryId);
}
/** These act on the project file, the app or the device library, so a branch cannot run them. */
const liveOnly =
  /^(project\.(create|open|close|import|backup)|web\.(stage|activate)|branch\.(start|list)|messages\.\w+|wingman\.\w+|performance\.\w+|library\.(put|delete|addStarters|sizes\.put))$/;

export class Application {
  readonly performance = new PerformanceRecorder();
  readonly messaging: Messaging;
  cliConnection: CliConnection | null = null;
  lastCliContact: number | null = null;
  /** The contact time listeners last received. */
  private publishedCliContact: number | null = null;
  private cliContactTimer: ReturnType<typeof setTimeout> | undefined;
  private runningCliCommands = 0;
  get cliExecuting(): boolean {
    return this.runningCliCommands > 0;
  }
  presentation?: WingmanPresentation | undefined;
  readonly storage: ProjectStorage;
  readonly pdf;
  readonly textPrefetch;
  readonly pageImages;
  readonly libraryStore;
  library: AssemblyLibrary | null = null;
  session: ProjectSession | null = null;
  draftPending = false;
  annotationsVisible = true;
  activeTakeoffId: string | null = null;
  /** CLI navigation is session state, independent of the user's visible workspace. */
  cliTakeoffId: string | null = null;
  selectTakeoff(id: string): void {
    if (!this.session) throw new Error('Open a project first');
    if (this.draftPending)
      throw new Error(
        'Finish or cancel the current input before switching takeoffs',
      );
    requireTakeoffIn(this.session, id);
    this.activeTakeoffId = id;
    this.disposeConstructionRenderer();
    this.publish();
  }
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private constructionRenderer: ReturnType<
    typeof acquireConstructionSnapshot
  > | null = null;
  private constructionRendererEpoch = 0;
  /** The last CLI 3D scene, reused while its inputs are identical. */
  private constructionScene: {
    key: string;
    model: Parameters<typeof prepareConstructionScene>[1];
    context: ConstructionSceneContext;
    prepared: ReturnType<typeof prepareConstructionScene>;
  } | null = null;
  /** Views an agent shared of revisions this tab has yet to load. */
  private sharedViews: {
    visual: WingmanVisual;
    command: string;
    startedAt: number;
    afterMessageId: number;
  }[] = [];
  private projectPath: string | null = null;
  private recentBrowserPath: string | null = null;

  constructor(
    readonly native: boolean,
    readonly cloud?: CloudStorage,
  ) {
    if (cloud) cloud.drafting = () => this.draftPending;
    this.messaging = new Messaging(cloud?.chat ?? messagingStorage(native));
    if (cloud) {
      cloud.chat.bind(this.messaging);
      cloud.subscribe((event) => {
        if (event.type !== 'notice' || event.notice.kind !== 'agent') return;
        this.recordCliContact();
        const { visual, command } = event.notice;
        const head = this.session?.observation;
        if (
          !visual ||
          visual.projectId !== head?.projectId ||
          visual.revision < head.expectedRevision
        )
          return;
        // A view can arrive before the edits it shows, above all in a hidden
        // tab. Keep as many as the activity log does until they are here.
        this.sharedViews = [
          ...this.sharedViews.slice(-499),
          {
            visual,
            command,
            startedAt: Date.now(),
            afterMessageId: this.messaging.lastMessageId,
          },
        ];
        this.showSharedViews();
      });
    }
    this.storage = cloud ?? createStorage(native);
    this.libraryStore = new AssemblyLibraryStore(
      cloud?.library ?? libraryStorage(native),
    );
    this.pdf = new PdfDocuments(
      (id) =>
        cloud
          ? cloud.openAsset(id)
          : this.storage instanceof NativeStorage
            ? this.storage.openAsset(id)
            : this.storage.readAsset(id),
      this.performance,
    );
    this.textPrefetch = new TextPrefetch((sheet, signal) =>
      this.pdf.text(sheet, signal),
    );
    this.pageImages = new PageImages(
      (sheet, dimension, signal, paused, priority) =>
        this.pdf.raster(sheet, dimension, signal, paused, priority),
      pageImageStore(native, cloud?.namespace),
      undefined,
      undefined,
      this.performance,
      cloud?.previews,
    );
  }
  get project(): Project | null {
    const project = this.session?.project;
    if (!project) return null;
    const id = this.activeTakeoffId ?? mainId(project);
    return takeoffProject(project, project.takeoffs[id] ? id : mainId(project));
  }
  /** Frozen accepted state for internal readers, even before UI signals flush. */
  workspaceView(
    id = this.activeTakeoffId ?? undefined,
  ): Readonly<Project> | null {
    return this.session?.workspaceView(id) ?? null;
  }
  private projectFor(id?: string, branch?: BranchView): Project | null {
    if (branch)
      return takeoffProject(branch.session.project, id ?? branch.takeoffId);
    if (!id) return this.project;
    const project = this.session?.project;
    return project ? takeoffProject(project, id) : null;
  }
  branchInfo(name: string): BranchInfo | undefined {
    return this.session?.branches.find((branch) => branch.name === name);
  }
  get recentBrowserProject(): string | null {
    if (this.recentBrowserPath) return this.recentBrowserPath;
    try {
      return localStorage.getItem('bluewing.lastProject');
    } catch {
      return null;
    }
  }
  calculate() {
    if (!this.session) throw new Error('Open or create a project first');
    const id =
      this.activeTakeoffId && this.session.hasTakeoff(this.activeTakeoffId)
        ? this.activeTakeoffId
        : this.session.mainTakeoffId;
    return this.session.calculationFor(id);
  }
  /** The open project's identity and revision, without copying it. */
  get observation(): Observation | null {
    return this.session?.observation ?? null;
  }
  observe(): Observation {
    const observation = this.session?.observation;
    if (!observation) throw new Error('Open or create a project first');
    return observation;
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  setCliConnection(connection: CliConnection): void {
    this.cliConnection = connection;
    this.publish();
  }
  disposeConstructionRenderer(): void {
    this.constructionRendererEpoch++;
    this.constructionRenderer?.dispose();
    this.constructionRenderer = null;
    this.constructionScene = null;
  }
  private publish() {
    this.publishedCliContact = this.lastCliContact;
    this.listeners.forEach((listener) => {
      listener();
    });
  }
  /** Publish a CLI render to Wingman and tell the caller when it was not shown. */
  private shown(data: object, visual: WingmanVisual): object {
    this.presentation?.publish(visual);
    if (visual.takeoffId === this.activeTakeoffId) return data;
    const viewed = this.session?.takeoffName(this.activeTakeoffId ?? '');
    const rendered = this.session?.takeoffName(visual.takeoffId);
    return {
      ...data,
      notShownToUser: `You rendered ${rendered ?? visual.takeoffId}. The estimator is viewing a different takeoff (${viewed ?? 'unknown'}). The view is logged under Rendered in Wingman and can be opened there.`,
    };
  }
  /**
   * Wingman shows contact to the second and refreshes every 5 seconds, so one
   * status update can carry several contacts. A command that starts or
   * finishes publishes the latest contact with its Working state.
   */
  recordCliContact(): void {
    if (!this.session) return;
    this.lastCliContact = Date.now();
    if (
      this.cliExecuting ||
      this.cliContactTimer ||
      (this.publishedCliContact !== null &&
        this.lastCliContact - this.publishedCliContact < 1000)
    )
      return;
    // Wait one task so a command that starts right away publishes once.
    this.cliContactTimer = setTimeout(() => {
      this.cliContactTimer = undefined;
      if (this.session && this.lastCliContact !== this.publishedCliContact)
        this.publish();
    });
  }
  private showSharedViews() {
    const { session } = this;
    if (!session) return;
    const revision = session.observation.expectedRevision;
    const ready = this.sharedViews.filter((v) => v.visual.revision <= revision);
    if (!ready.length) return;
    this.sharedViews = this.sharedViews.filter((v) => !ready.includes(v));
    const shown = ready.flatMap(({ visual, ...entry }) => {
      const takeoffName = session.takeoffName(visual.takeoffId);
      return takeoffName ? [{ visual, takeoffName, ...entry }] : [];
    });
    // Only the latest one can stay on screen.
    [...shown]
      .reverse()
      .some(({ visual }) => this.presentation?.publish(visual));
    for (const { visual, ...entry } of shown)
      this.messaging.startActivity({
        ...entry,
        id: crypto.randomUUID(),
        category: 'Rendered',
        outcome: 'succeeded',
        description: visual.caption ?? 'Shared a plan view',
        takeoffId: visual.takeoffId,
        visual,
      });
  }
  private attach(project: Project, branches: readonly unknown[] = []) {
    this.constructionScene = null;
    this.sharedViews = [];
    this.textPrefetch.clear();
    this.annotationsVisible = true;
    this.activeTakeoffId = mainId(project);
    this.cliTakeoffId = mainId(project);
    const session =
      this.cloud?.attach(project, this.pdf) ??
      new ProjectSession(project, this.storage);
    this.session = session;
    session.restoreBranches(branches);
    session.onChange(() => {
      if (this.session !== session) return;
      if (!this.activeTakeoffId || !session.hasTakeoff(this.activeTakeoffId)) {
        this.activeTakeoffId = session.mainTakeoffId;
        this.disposeConstructionRenderer();
      }
      if (!this.cliTakeoffId || !session.hasTakeoff(this.cliTakeoffId))
        this.cliTakeoffId = session.mainTakeoffId;
      this.publish();
      this.showSharedViews();
    });
    this.publish();
  }
  private schedule<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(operation);
    this.queue = pending.catch(() => undefined);
    return pending;
  }
  private check(
    request: ApplicationRequest,
    required = true,
    allowStale = false,
    observation = this.session?.observation,
  ) {
    checkObservation(observation, request, required, allowStale);
  }
  private checkWingmanProject(request: ApplicationRequest) {
    if (
      request.projectId !== undefined &&
      request.projectId !== this.session?.observation.projectId
    )
      throw new Error(
        'Project changed. The requested Wingman project is no longer open.',
      );
  }
  async dispatch(submitted: ApplicationRequest): Promise<ApplicationResult> {
    const request = structuredClone(submitted);
    // Branch work is private until it merges, so only the merge is logged.
    if (
      request.origin !== 'cli' ||
      ['messages.wait', 'messages.send'].includes(request.name) ||
      ((request.branch !== undefined || request.name.startsWith('branch.')) &&
        request.name !== 'branch.merge')
    )
      return this.execute(request);
    const definition = registry.find((entry) => entry.name === request.name);
    const payload = (request.payload ?? {}) as Record<string, unknown>;
    const category = activityCategory(request);
    const editsTakeoff = [
      'takeoff.create',
      'takeoff.rename',
      'takeoff.delete',
    ].includes(request.name);
    const context = () => {
      const id =
        editsTakeoff && typeof payload.id === 'string'
          ? payload.id
          : request.name.startsWith('wingman.')
            ? this.activeTakeoffId
            : isTakeoffScoped(request)
              ? (request.takeoffId ?? this.cliTakeoffId)
              : null;
      const name = id && this.session?.takeoffName(id);
      return id && name ? { takeoffId: id, takeoffName: name } : {};
    };
    const entry: WingmanActivity = {
      id: crypto.randomUUID(),
      startedAt: Date.now(),
      afterMessageId: this.messaging.lastMessageId,
      command: request.name,
      category,
      outcome: 'working',
      description: (
        (request.name === 'branch.merge'
          ? `Merged ${request.branch ?? ''}`
          : undefined) ??
        [payload.caption, payload.name, payload.id].find(
          (value): value is string => typeof value === 'string',
        ) ??
        definition?.description ??
        request.name
      ).slice(0, 240),
      ...context(),
    };
    let finish = this.messaging.startActivity(entry);
    let visual: WingmanVisual | undefined;
    let result: ApplicationResult;
    try {
      result = await this.execute(request, (next) => {
        visual = next;
      });
    } catch (error) {
      await finish?.({
        outcome: 'failed',
        description: (error instanceof Error
          ? error.message
          : String(error)
        ).slice(0, 480),
        ...context(),
      });
      throw error;
    }
    // Opening a project establishes its conversation during execution.
    if (!finish && result.projectId)
      finish = this.messaging.startActivity({
        ...entry,
        afterMessageId: this.messaging.lastMessageId,
      });
    if (finish) {
      const project =
        category === 'Changed' &&
        (!request.takeoffId || this.session?.takeoffName(request.takeoffId))
          ? this.workspaceView(request.takeoffId)
          : null;
      const targets = project
        ? changedTargets(request, result.data, project)
        : [];
      const changedTakeoff = targets.find(
        (target) => target.kind === 'takeoff',
      );
      const takeoff =
        editsTakeoff && changedTakeoff
          ? { id: changedTakeoff.id, name: changedTakeoff.label }
          : result.takeoff;
      await finish({
        outcome: 'succeeded',
        ...(takeoff
          ? { takeoffId: takeoff.id, takeoffName: takeoff.name }
          : {}),
        ...(targets.length ? { targets } : {}),
        ...(visual ? { visual } : {}),
      });
    }
    if (visual) result.data = { ...(result.data as object), viewId: entry.id };
    return result;
  }
  private execute(
    request: ApplicationRequest,
    onVisual?: (visual: WingmanVisual) => void,
  ): Promise<ApplicationResult> {
    const shown = (data: object, visual: WingmanVisual) => {
      const { width, height } = data as { width: number; height: number };
      visual.frame = { width, height };
      onVisual?.(visual);
      return this.shown(data, visual);
    };
    const branchName = request.branch;
    if (branchName !== undefined && liveOnly.test(request.name))
      return Promise.reject(
        new Error(
          `${request.name} does not run on a branch. Send it without the branch request field.`,
        ),
      );
    if (
      request.name === 'messages.read' ||
      request.name === 'messages.send' ||
      request.name === 'messages.wait'
    )
      return this.dispatchMessage(request);
    const session = this.session;
    // Performance commands can run alongside a queued render or import.
    const performance = request.name.startsWith('performance.');
    const enqueue = (operation: () => Promise<ApplicationResult>) =>
      performance ? operation() : this.schedule(operation);
    const schedule =
      request.origin === 'cli'
        ? async (operation: () => Promise<ApplicationResult>) => {
            if (!session) return this.messaging.scheduleCli(enqueue, operation);
            // Queued CLI work counts as Working, so overlapping requests
            // publish one start and one finish.
            if (this.runningCliCommands++ === 0) this.publish();
            try {
              return await this.messaging.scheduleCli(enqueue, operation);
            } finally {
              if (session === this.session && --this.runningCliCommands === 0)
                this.publish();
            }
          }
        : enqueue;
    if (performance) return schedule(() => this.dispatchPerformance(request));
    return schedule(async () => {
      if (request.name.startsWith('wingman.'))
        this.checkWingmanProject(request);
      const definition = registry.find((entry) => entry.name === request.name);
      if (!definition)
        throw new Error(`Unknown command ${request.name}. Use bluewing help.`);
      validatePayload(definition.schema, request.payload ?? {});
      const isApplication = applicationCommands.some(
        (entry) => entry.name === request.name,
      );
      if (branchName !== undefined && !this.session)
        throw new Error('Open or create a project first');
      const view =
        branchName !== undefined && this.session
          ? await this.session.branchView(branchName)
          : undefined;
      let branchTakeoffId = view?.takeoffId;
      const projectFor = (id?: string) => this.projectFor(id, view);
      const sharedSession = () => {
        const session = view?.session ?? this.session;
        const id = view
          ? (request.takeoffId ?? view.takeoffId)
          : request.takeoffId || undefined;
        if (session && id !== undefined) requireTakeoffIn(session, id);
        return session;
      };
      const calculationFor = (id: string) =>
        (view?.session ?? this.session)?.calculationFor(id);
      // Opening or creating a project chooses the project, so a guard left
      // over from the previous one does not apply.
      const opensProject =
        request.name === 'project.open' || request.name === 'project.create';
      if (
        !opensProject &&
        (!definition.mutates || !request.name.startsWith('library.'))
      )
        this.check(
          request,
          definition.mutates && this.session !== null,
          // The session merges a stale edit with later edits when it can.
          (!isApplication || request.name === 'assembly.import') &&
            definition.mutates &&
            !/^(history|branch)\./.test(request.name),
          view ? view.session.observation : this.session?.observation,
        );
      const scoped = isTakeoffScoped(request);
      if (scoped && this.session) {
        const target = view ? view.session : this.session;
        const selected = view
          ? view.takeoffId
          : request.origin === 'cli'
            ? this.cliTakeoffId
            : this.activeTakeoffId;
        request.takeoffId ??=
          selected && target.hasTakeoff(selected)
            ? selected
            : target.mainTakeoffId;
        requireTakeoffIn(target, request.takeoffId);
      }
      let branchInfo: BranchInfo | undefined;
      let mergedFromRevision: number | undefined;
      /** A branch render writes its file but is not published to Wingman. */
      const publish = (data: object, visual: WingmanVisual) =>
        view
          ? {
              ...data,
              notShownToUser: `Rendered from branch ${branchName ?? ''}. Wingman shows the live project, so this view was not published there. Merge first to show it.`,
            }
          : shown(data, visual);

      let data: unknown;
      const payload = (request.payload ?? {}) as Record<string, unknown>;
      if (request.name === 'commands.list')
        data = {
          commands: cliCommandIndex,
          protocol: {
            invocation: 'bluewing <command> <JSON request>',
            request: {
              payload: {},
              messagesAfter:
                'optional nonnegative message cursor; reads are nondestructive',
              takeoffId:
                'optional one-request override of CLI current takeoff; use takeoff.list and takeoff.select',
              projectId: 'required for active project mutations',
              expectedRevision: 'required for active project mutations',
              branch:
                'optional branch name from branch.start; the request reads and edits that branch',
            },
            coordinates:
              'Rotated PDF viewport at scale 1; top-left origin, x right, y down.',
            imageLimit: 4096,
            modelImageLimit: 8192,
          },
        };
      else if (!isApplication) {
        if (!this.session) throw new Error('Open or create a project first');
        const call = {
          ...(view ? view.session.observation : this.observe()),
          ...(await this.resolveLibraryImports(request, projectFor)),
        };
        // Only a preview that asks for its project needs a copy of one.
        const pending: Promise<
          Omit<CommandResult, 'project'> & { project?: Project }
        > =
          request.name === 'preview' && payload.includeProject === true
            ? this.session.dispatch(call)
            : this.session.dispatchWithoutProject(call);
        const result = await pending.catch((error: unknown) => {
          if (
            error instanceof BatchChildError &&
            applicationCommands.some((entry) => entry.name === error.command)
          )
            throw new BatchChildError(
              error.index,
              error.command,
              `Run ${error.command} on its own before the batch.`,
            );
          throw error;
        });
        branchInfo = result.branch;
        mergedFromRevision = result.mergedFromRevision;
        data = result.preview
          ? {
              preview: true,
              ...(payload.includeProject ? { project: result.project } : {}),
              data: result.data,
              quantityChanges: result.quantityChanges,
              ...result.previewStatus,
            }
          : result.data;
      } else
        switch (request.name) {
          case 'sheet.naming.start':
          case 'sheet.naming.read':
          case 'sheet.naming.cancel': {
            const shared = sharedSession()?.sheets;
            if (!shared) throw new Error('Open or create a project first');
            const ids = payload.sheetIds as string[] | undefined;
            if (ids && new Set(ids).size !== ids.length)
              throw new Error('Duplicate sheet IDs');
            const sheets = ids
              ? ids.map((id) => {
                  const sheet = shared[id];
                  if (!sheet || !Object.hasOwn(shared, id))
                    throw new Error(`Unknown sheet ${id}`);
                  return sheet;
                })
              : Object.values(shared).sort(
                  (a, b) => (a.order ?? a.pageIndex) - (b.order ?? b.pageIndex),
                );
            if (request.name === 'sheet.naming.cancel') {
              this.textPrefetch.cancel();
              data = this.textPrefetch.status(sheets);
            } else if (request.name === 'sheet.naming.start') {
              if (sheets.length > 2000)
                throw new Error('Prefetch at most 2000 sheetIds at a time');
              data = {
                workflow: 'page-naming',
                instructions: pageNamingInstructions,
                ...this.textPrefetch.prefetch(sheets),
                next: {
                  command: 'sheet.naming.read',
                  payload: { offset: 0, limit: 5 },
                },
              };
            } else {
              const offset = (payload.offset as number | undefined) ?? 0;
              const limit = (payload.limit as number | undefined) ?? 5;
              if (
                !Number.isSafeInteger(offset) ||
                !Number.isSafeInteger(limit) ||
                limit > 20
              )
                throw new Error(
                  'offset must be an integer and limit must be an integer from 1 to 20',
                );
              const end = Math.min(sheets.length, offset + limit);
              data = {
                ...this.textPrefetch.status(sheets),
                offset,
                nextOffset: end < sheets.length ? end : null,
                sheets: sheets
                  .slice(offset, end)
                  .map((sheet) => this.textPrefetch.get(sheet)),
              };
            }
            break;
          }
          case 'help': {
            const command = payload.command as string | undefined;
            if (command) {
              const found = registry.find((entry) => entry.name === command);
              if (!found)
                throw new Error(
                  `Unknown command ${command}. Use bluewing help.`,
                );
              data = found;
            } else data = cliIntroduction(sharedSession()?.projectInfo ?? null);
            break;
          }
          case 'connect':
            data = cliIntroduction(
              sharedSession()?.projectInfo ?? null,
              (payload.mode as ConversationMode | undefined) ?? 'chat',
            );
            break;
          case 'estimating.skill':
            data = {
              skill: estimatingSkill,
              projectFolder:
                this.native && this.session && this.projectPath
                  ? projectFolder(this.projectPath)
                  : null,
            };
            break;
          case 'wingman.inspect':
            data = this.presentation?.inspect() ?? null;
            break;
          case 'wingman.flash':
            if (!this.presentation)
              throw new Error('Wingman presentation unavailable');
            this.presentation.flash();
            data = { flashed: true };
            break;
          case 'project.backup':
            if (!(this.storage instanceof NativeStorage) || !this.session)
              throw new Error('File backups require an open desktop project');
            data = {
              path: await this.storage.backup(
                payload.path as string | undefined,
              ),
            };
            break;
          case 'takeoff.select': {
            if (!this.session) throw new Error('Open a project first');
            const selected = requireTakeoffIn(
              view ? view.session : this.session,
              payload.id as string,
            );
            if (branchName !== undefined) {
              await this.session.selectBranchTakeoff(branchName, selected.id);
              branchTakeoffId = selected.id;
            } else this.cliTakeoffId = selected.id;
            data = {
              id: selected.id,
              name: selected.name,
              kind: selected.kind,
            };
            break;
          }
          case 'quantities.exportEstiMaker': {
            const project = projectFor(request.takeoffId);
            if (!project) throw new Error('Open or create a project first');
            const path = payload.path as string | undefined;
            if (
              (request.origin === 'cli' && !path?.trim()) ||
              (path !== undefined && !path.trim())
            )
              throw new Error(
                'Supply an explicit output path for the EstiMaker export',
              );
            const calculation = calculationFor(
              project.takeoffId ?? mainId(project),
            );
            if (!calculation) throw new Error('Open a project first');
            const takeoff = estiMakerTakeoff(project, calculation);
            const text = JSON.stringify(takeoff, null, 2);
            data = {
              path: await writeOutput(
                this.native,
                `${project.name}-${project.takeoffId ?? 'main'}.estimaker.json`,
                new TextEncoder().encode(text),
                path,
              ),
              rowCount: takeoff.rows.length,
              missingQuantityRowCount: takeoff.rows.filter(
                (row) => row.provenance.originalAmount === null,
              ).length,
            };
            break;
          }
          case 'snippet.render': {
            const project = projectFor(request.takeoffId);
            const snippet = project?.review?.snippets[payload.id as string];
            if (!project || !snippet) throw new Error('Snippet not found');
            // The CLI waits on this render, so background preparation yields.
            this.pageImages.deferPreparation();
            const image = await renderImage(project, this.pdf, {
              ...snippet,
              highlightIds: snippet.geometryIds,
              maxDimension:
                (payload.maxDimension as number | undefined) ?? 2048,
              label: `${project.sheets[snippet.sheetId]?.name ?? ''} · ${snippet.name}`,
            });
            const path = await writeOutput(
              this.native,
              `${snippet.name}-${project.takeoffId ?? 'main'}.png`,
              image.bytes,
              payload.path as string,
            );
            data = { path, snippetId: snippet.id, ...image.metadata };
            if (request.origin === 'cli')
              data = publish(data as object, {
                projectId: project.id,
                takeoffId: project.takeoffId ?? mainId(project),
                revision: project.revision,
                view: {
                  kind: 'plan',
                  sheetId: snippet.sheetId,
                  bounds: snippet.bounds,
                  highlightIds: snippet.geometryIds,
                  annotations: snippet.annotations,
                },
                ...(payload.caption === undefined
                  ? {}
                  : { caption: payload.caption as string }),
              });
            break;
          }
          case 'construction.render': {
            const project = projectFor(request.takeoffId);
            if (!project) throw new Error('Open a project first');
            if (
              payload.view !== undefined &&
              (payload.azimuth !== undefined || payload.elevation !== undefined)
            )
              throw new Error(
                'Use a named view or explicit azimuth/elevation, not both',
              );
            if (payload.zoom !== undefined && (payload.zoom as number) > 10000)
              throw new Error('3D zoom must be between 0.01 and 10000');
            if (
              payload.elevation !== undefined &&
              (payload.elevation as number) > Math.PI / 2
            )
              throw new Error(
                '3D elevation must be between -π/2 and π/2 radians',
              );
            const width = (payload.width as number | undefined) ?? 1600;
            const height = (payload.height as number | undefined) ?? 1000;
            if (width > 8192 || height > 8192)
              throw new Error(
                '3D image width and height must not exceed 8192 pixels',
              );
            if (
              payload.levelId !== undefined &&
              !project.construction?.levels[payload.levelId as string]
            )
              throw new Error('Level not found');
            const result =
              calculationFor(project.takeoffId ?? mainId(project))?.model ??
              calculateSnapshot(project).model;
            const requestedSheets = payload.sheetIds as string[] | undefined;
            for (const id of requestedSheets ?? [])
              if (!Object.hasOwn(project.sheets, id))
                throw new Error(`Sheet not found: ${id}`);
            const sceneAlignment =
              (payload.alignment as 'saved' | 'none' | undefined) ?? 'saved';
            // Camera, size and display mode do not change the scene. Reusing
            // the object lets the renderer keep its GPU buffers.
            const sceneKey = JSON.stringify([
              project.id,
              branchName ?? null,
              project.takeoffId ?? mainId(project),
              project.revision,
              requestedSheets ?? null,
              sceneAlignment,
              payload.categories ?? null,
              payload.levelId ?? null,
              payload.geometryIds ?? null,
              payload.materialId ?? null,
              payload.role ?? null,
            ]);
            const sceneContext = constructionSceneContext(project);
            const cached = this.constructionScene;
            const prepared =
              cached?.key === sceneKey &&
              cached.model === result &&
              sameConstructionSceneContext(cached.context, sceneContext)
                ? cached.prepared
                : prepareConstructionScene(sceneContext, result, {
                    ...(requestedSheets === undefined
                      ? {}
                      : { sheetIds: requestedSheets }),
                    alignment: sceneAlignment,
                    categories: payload.categories as CategoryFilter,
                    ...(payload.levelId === undefined
                      ? {}
                      : {
                          levelGeometryIds: levelGeometryIds(
                            project,
                            payload.levelId as string,
                          ),
                        }),
                    ...(payload.geometryIds === undefined
                      ? {}
                      : { geometryIds: payload.geometryIds as string[] }),
                    ...(payload.materialId === undefined
                      ? {}
                      : { materialId: payload.materialId as string }),
                    ...(payload.role === undefined
                      ? {}
                      : { role: payload.role as string }),
                  });
            this.constructionScene = {
              key: sceneKey,
              model: result,
              context: sceneContext,
              prepared,
            };
            const { scene, sheetIds, alignment, appliedAlignments } = prepared;
            const camera = {
              ...fitCamera(scene, {
                ...defaultCamera,
                ...(payload.view === undefined
                  ? {}
                  : viewPresets[payload.view as ViewPreset]),
                ...(payload.azimuth === undefined
                  ? {}
                  : { yaw: payload.azimuth as number }),
                ...(payload.elevation === undefined
                  ? {}
                  : { pitch: payload.elevation as number }),
              }),
              ...(payload.zoom === undefined
                ? {}
                : { zoom: payload.zoom as number }),
              ...(payload.target === undefined
                ? {}
                : { target: payload.target as Point3 }),
              ...(payload.span === undefined
                ? {}
                : { span: payload.span as number }),
            };
            const displayMode =
              (payload.displayMode as DisplayMode | undefined) ?? 'solid';
            if (!this.constructionRenderer) {
              const epoch = this.constructionRendererEpoch;
              const { acquireConstructionSnapshot } =
                await import('../three/renderer');
              if (epoch !== this.constructionRendererEpoch)
                throw new Error(
                  '3D export was cancelled because the viewer closed',
                );
              this.constructionRenderer = acquireConstructionSnapshot();
            }
            const canvas = document.createElement('canvas');
            this.constructionRenderer.render(canvas, scene, {
              width,
              height,
              pixelRatio: 1,
              camera,
              displayMode,
            });
            const labelContext = canvas.getContext('2d');
            if (labelContext) {
              labelContext.fillStyle = '#ffffff';
              labelContext.fillRect(0, canvas.height - 26, canvas.width, 26);
              labelContext.fillStyle = '#111111';
              labelContext.font = '14px sans-serif';
              labelContext.fillText(
                `${project.takeoffs[project.takeoffId ?? mainId(project)]?.name ?? ''} · ${project.takeoffId ?? 'main'} · deductions hatched`,
                8,
                canvas.height - 8,
                canvas.width - 16,
              );
            }
            const blob = await new Promise<Blob>((resolve, reject) => {
              canvas.toBlob((value) => {
                if (value) resolve(value);
                else reject(new Error('PNG encoding failed'));
              }, 'image/png');
            });
            const path = await writeOutput(
              this.native,
              `construction-${project.takeoffId ?? 'main'}.png`,
              new Uint8Array(await blob.arrayBuffer()),
              payload.path as string,
            );
            data = {
              path,
              width: canvas.width,
              height: canvas.height,
              revision: project.revision,
              camera,
              projectId: project.id,
              takeoffId: project.takeoffId,
              takeoffName:
                project.takeoffs[project.takeoffId ?? mainId(project)]?.name,
              takeoffKind:
                project.takeoffs[project.takeoffId ?? mainId(project)]?.kind,
              contributionDirections: Object.fromEntries(
                Object.values(project.assignments).map((a) => [
                  a.id,
                  a.direction ?? 'add',
                ]),
              ),
              displayMode,
              complete: result.complete,
              categories: payload.categories,
              sheetIds,
              alignment,
              appliedAlignments,
              diagnostics: result.diagnostics,
              displayedObjects:
                scene.members.length +
                (displayMode === 'framing' ? 0 : scene.surfaces.length),
              omittedObjects: scene.omitted,
            };
            if (request.origin === 'cli')
              data = publish(data as object, {
                projectId: project.id,
                takeoffId: project.takeoffId ?? mainId(project),
                revision: project.revision,
                view: {
                  kind: '3d',
                  camera,
                  displayMode,
                  ...(payload.categories === undefined
                    ? {}
                    : { categories: payload.categories as (string | null)[] }),
                  sheetIds,
                  alignment,
                  pageMode: 'explicit',
                  showPlan: false,
                  ...(payload.geometryIds === undefined
                    ? {}
                    : { geometryIds: payload.geometryIds as string[] }),
                  ...(payload.levelId === undefined
                    ? {}
                    : { levelId: payload.levelId as string }),
                  ...(payload.materialId === undefined
                    ? {}
                    : { materialId: payload.materialId as string }),
                  ...(payload.role === undefined
                    ? {}
                    : { role: payload.role as string }),
                },
                ...(payload.caption === undefined
                  ? {}
                  : { caption: payload.caption as string }),
              });
            break;
          }
          case 'library.sizes.inspect':
            this.library = await this.libraryStore.read();
            data = structuredClone(this.library.standardSizes);
            this.publish();
            break;
          case 'library.sizes.put':
            this.library = await this.libraryStore.replaceSizes(
              payload.expectedLibraryRevision as number,
              payload.sizes as AssemblyLibrary['standardSizes'],
            );
            data = structuredClone(this.library.standardSizes);
            this.publish();
            break;
          case 'library.inspect':
            this.library = await this.libraryStore.read();
            data = structuredClone(this.library);
            this.publish();
            break;
          case 'library.put':
          case 'library.delete':
            this.library = await this.libraryStore.save(
              payload.expectedLibraryRevision as number,
              request.name === 'library.put'
                ? (payload.assembly as Assembly)
                : (payload.id as string),
            );
            data = structuredClone(this.library);
            this.publish();
            break;
          case 'library.addStarters':
            this.library = await this.libraryStore.addStarters(
              payload.expectedLibraryRevision as number,
            );
            data = structuredClone(this.library);
            this.publish();
            break;
          case 'assembly.import': {
            if (!this.session) throw new Error('Open a project first');
            const assembly = this.importedAssembly(
              await this.libraryStore.read(),
              payload,
              new Set(
                Object.keys(projectFor(request.takeoffId)?.recipes ?? {}),
              ),
            );
            const imported = await this.session.dispatch({
              ...(view ? view.session.observation : this.observe()),
              ...request,
              name: 'assembly.put',
              payload: assembly,
            });
            branchInfo = imported.branch;
            mergedFromRevision = imported.mergedFromRevision;
            data = assembly;
            break;
          }
          case 'project.create':
          case 'project.open': {
            if (this.session)
              throw new Error('Close the current project first');
            const path = payload.path as string;
            await this.storage.open(path, request.name === 'project.create');
            try {
              // A hosted project's path is its ID, so its chat loads beside it.
              if (this.cloud && request.name === 'project.open')
                void this.messaging.bindEarly(path);
              const project =
                request.name === 'project.create'
                  ? createProject(
                      payload.name as string,
                      this.cloud ? path : undefined,
                      (await this.libraryStore.read()).standardSizes,
                    )
                  : await this.storage.load();
              // Agent branches are secondary; they never block opening.
              const branches =
                request.name === 'project.open'
                  ? await this.storage
                      .loadBranches()
                      .catch((error: unknown) => {
                        console.error('Saved branches were not read', error);
                        return [];
                      })
                  : [];
              if (request.name === 'project.create')
                await this.storage.initialize(project);
              if (!this.cloud) await this.messaging.bind(project.id);
              else if (request.name === 'project.create')
                void this.messaging.bindEarly(project.id);
              this.attach(project, branches);
              this.projectPath = path;
              if (!this.native && !this.cloud) {
                this.recentBrowserPath = path;
                try {
                  localStorage.setItem('bluewing.lastProject', path);
                } catch {
                  // Device preferences are optional.
                }
              }
              data = project;
            } catch (error) {
              if (this.cloud) await this.messaging.bind(null);
              await this.storage.close();
              throw error;
            }
            break;
          }
          case 'project.close': {
            if (this.presentation?.hasMessageDraft())
              throw new Error('Send or discard your Wingman draft.');
            if (this.draftPending)
              throw new Error(
                'Finish or cancel the current drawing or editor draft before closing the project',
              );
            // Keep the project open rather than drop agent branch edits.
            await this.session?.flushBranches().catch((error: unknown) => {
              throw new Error(
                `${error instanceof Error ? error.message : String(error)}. The project stays open so those edits are kept. Try closing again, or quit Bluewing to drop them.`,
              );
            });
            // Capture workers before UI teardown aborts its renders, then detach
            // immediately so queued previews cannot reopen PDFs during cleanup.
            this.pageImages.clear();
            this.textPrefetch.clear();
            const clearing = this.pdf.clear();
            this.session = null;
            this.lastCliContact = null;
            this.runningCliCommands = 0;
            this.disposeConstructionRenderer();
            this.publish();
            await clearing;
            await this.storage.close();
            await this.messaging.bind(null);
            data = { closed: true };
            break;
          }
          case 'project.import': {
            this.check(request);
            if (!this.native)
              throw new Error('Use the PDF file picker in browser development');
            const file = await readNativeFile(payload.path as string);
            data = await this.importNow(file, request);
            break;
          }
          case 'sheet.render': {
            const project = projectFor(request.takeoffId);
            if (!project) throw new Error('Open a project first');
            // The CLI waits on this render, so background preparation yields.
            this.pageImages.deferPreparation();
            const rendered = await renderImage(project, this.pdf, {
              ...(payload as unknown as RenderOptions),
              showSheetAnnotations: this.annotationsVisible,
            });
            const path = await writeOutput(
              this.native,
              `sheet-${project.takeoffId ?? 'main'}.png`,
              rendered.bytes,
              payload.path as string,
            );
            data = { path, ...rendered.metadata };
            if (request.origin === 'cli')
              data = publish(data as object, {
                projectId: project.id,
                takeoffId: project.takeoffId ?? mainId(project),
                revision: project.revision,
                view: {
                  kind: 'plan',
                  sheetId: payload.sheetId as string,
                  bounds: rendered.metadata.bounds,
                  ...(payload.categories === undefined
                    ? {}
                    : { categories: payload.categories as (string | null)[] }),
                  ...(payload.mode === undefined
                    ? {}
                    : {
                        mode: payload.mode as NonNullable<
                          RenderOptions['mode']
                        >,
                      }),
                  ...(payload.highlightIds === undefined
                    ? {}
                    : { highlightIds: payload.highlightIds as string[] }),
                },
                ...(payload.caption === undefined
                  ? {}
                  : { caption: payload.caption as string }),
              });
            break;
          }
          case 'web.inspect':
            data = this.native
              ? await invoke('cache_info')
              : {
                  bridgeVersion: 0,
                  activeVersion: 'browser-development',
                  cachedVersions: [],
                };
            break;
          case 'web.stage':
            data = {
              version: await installWebUpdate(payload.manifestUrl as string),
            };
            break;
          case 'web.activate':
            if (this.draftPending)
              throw new Error(
                'Finish or cancel the current draft before activating a web update',
              );
            if (this.session)
              throw new Error(
                'Close the project before activating a web update',
              );
            await activateWebUpdate(payload.version as string);
            data = { activated: payload.version };
            break;
          default:
            throw new Error('Unknown application command');
        }
      const observation = this.session?.observation;
      // Merging or discarding closes the branch, so those report live.
      if (
        !branchInfo &&
        branchName !== undefined &&
        !['branch.merge', 'branch.discard'].includes(request.name)
      )
        branchInfo = this.branchInfo(branchName);
      const reportSelection = [
        'connect',
        'takeoff.list',
        'takeoff.select',
      ].includes(request.name);
      const onBranch = view && branchInfo;
      const target =
        reportSelection || scoped
          ? onBranch
            ? view.session
            : this.session
          : undefined;
      const selection = onBranch ? branchTakeoffId : this.cliTakeoffId;
      const contextTakeoff =
        reportSelection && target
          ? (target.takeoffInfo(selection ?? '') ??
            target.takeoffInfo(target.mainTakeoffId))
          : request.takeoffId
            ? target?.takeoffInfo(request.takeoffId)
            : undefined;
      return {
        data,
        ...(contextTakeoff ? { takeoff: contextTakeoff } : {}),
        projectId: observation?.projectId ?? null,
        revision: branchInfo?.revision ?? observation?.expectedRevision ?? null,
        ...(branchInfo ? { branch: branchInfo } : {}),
        ...(mergedFromRevision === undefined ? {} : { mergedFromRevision }),
      };
    });
  }

  private importedAssembly(
    library: AssemblyLibrary,
    payload: Record<string, unknown>,
    projectIds: Set<string>,
  ): Assembly {
    const original = library.assemblies[payload.libraryId as string];
    if (!original) throw new Error('Library assembly not found');
    const id = payload.id as string;
    if (projectIds.has(id))
      throw new Error('Project assembly id already exists');
    projectIds.add(id);
    return copyAssembly(original, id);
  }

  /** The project session cannot read the device library, so batches receive the copies. */
  private async resolveLibraryImports(
    request: ApplicationRequest,
    projectFor: (id?: string) => Project | null,
  ): Promise<ApplicationRequest> {
    if (request.name !== 'batch' && request.name !== 'preview') return request;
    const payload = request.payload as { commands: CommandCall[] };
    if (!payload.commands.some((call) => call.name === 'assembly.import'))
      return request;
    const library = await this.libraryStore.read();
    const definition = applicationCommands.find(
      (entry) => entry.name === 'assembly.import',
    );
    if (!definition) throw new Error('Unknown command assembly.import');
    const ids = new Set(
      Object.keys(projectFor(request.takeoffId)?.recipes ?? {}),
    );
    const commands = payload.commands.map((call, index) => {
      if (call.name !== 'assembly.import') return call;
      try {
        validatePayload(definition.schema, call.payload ?? {});
        return {
          ...call,
          name: 'assembly.put',
          payload: this.importedAssembly(
            library,
            (call.payload ?? {}) as Record<string, unknown>,
            ids,
          ),
        };
      } catch (error) {
        throw new BatchChildError(
          index,
          call.name,
          error instanceof Error ? error.message : String(error),
        );
      }
    });
    return { ...request, payload: { ...payload, commands } };
  }

  private async dispatchPerformance(
    request: ApplicationRequest,
  ): Promise<ApplicationResult> {
    const definition = applicationCommands.find(
      (entry) => entry.name === request.name,
    );
    if (!definition) throw new Error(`Unknown command ${request.name}`);
    validatePayload(definition.schema, request.payload ?? {});
    this.check(request, false);
    const payload = (request.payload ?? {}) as Record<string, unknown>;
    let data: unknown;
    switch (request.name) {
      case 'performance.start':
        this.performance.attachBrowser();
        data = this.performance.start({
          native: this.native,
          development: import.meta.env.DEV,
          hardwareConcurrency: navigator.hardwareConcurrency,
          sheetCount: this.session?.sheetCount ?? 0,
          rendererVersion: PAGE_RENDERER_VERSION,
        });
        break;
      case 'performance.status':
        data = {
          ...this.performance.status(),
          preparation: this.pageImages.status(),
        };
        break;
      case 'performance.stop':
        data = this.performance.stop();
        break;
      case 'performance.export':
        data = {
          path: await writeOutput(
            this.native,
            'bluewing-performance.json',
            new TextEncoder().encode(
              JSON.stringify(this.performance.report(), null, 2),
            ),
            payload.path as string | undefined,
          ),
        };
        break;
      default:
        throw new Error(`Unknown performance command ${request.name}`);
    }
    const observation = this.session?.observation;
    return {
      data,
      projectId: observation?.projectId ?? null,
      revision: observation?.expectedRevision ?? null,
    };
  }

  private async dispatchMessage(
    request: ApplicationRequest,
  ): Promise<ApplicationResult> {
    const definition = registry.find((entry) => entry.name === request.name);
    if (!definition) throw new Error('Unknown messaging command');
    this.checkWingmanProject(request);
    validatePayload(definition.schema, request.payload ?? {});
    const payload = (request.payload ?? {}) as Record<string, unknown>;
    if (typeof payload.waitMs === 'number' && payload.waitMs > 25000)
      throw new Error('waitMs must be at most 25000');
    if (
      payload.timeoutMs !== undefined &&
      !Number.isSafeInteger(payload.timeoutMs)
    )
      throw new Error('timeoutMs must be a nonnegative integer');
    if (request.name === 'messages.wait') {
      const revision = this.session?.observation.expectedRevision ?? null;
      const data = await this.messaging.wait(
        request.messagesAfter,
        (payload.timeoutMs as number | undefined) ?? 25000,
        payload.waitToken as string | undefined,
      );
      return { data, projectId: data.projectId, revision };
    }
    const data =
      request.name === 'messages.send'
        ? await this.messaging.send(
            (payload.text as string | undefined) ?? '',
            (payload.attachments as Attachment[] | undefined) ?? [],
            request.origin === 'cli' ? 'agent' : 'user',
            this.messaging.resolveViews((payload.views ?? []) as ReplyView[]),
          )
        : await this.messaging.read(
            request.messagesAfter,
            (payload.waitMs as number | undefined) ?? 0,
          );
    const observation = this.session?.observation;
    return {
      data,
      projectId: observation?.projectId ?? null,
      revision: observation?.expectedRevision ?? null,
    };
  }

  importBytes(file: ImportedFile, observation: Observation): Promise<Sheet[]> {
    return this.schedule(() =>
      this.importNow(file, {
        name: 'project.import',
        ...observation,
        origin: 'ui',
      }),
    );
  }
  private async importNow(
    file: ImportedFile,
    request: ApplicationRequest,
  ): Promise<Sheet[]> {
    const id = crypto.randomUUID();
    const finish = this.performance.span('project.pdf.import', {
      bytes: file.nativeSource?.length ?? file.data.byteLength,
    });
    try {
      this.check(request);
      const session = this.session;
      if (!session) throw new Error('Open a project first');
      this.storage.stageAsset({ id, ...file });
      let source: Uint8Array | AssetRange = file.data;
      let saved = false;
      if (file.nativeSource && this.storage instanceof NativeStorage) {
        const snapshot = nativeFileSource(file.nativeSource);
        const storage = this.storage;
        let stored: Promise<AssetRange> | undefined;
        source = {
          length: snapshot.length,
          read: (offset, length) =>
            saved
              ? (stored ??= storage.openAsset(id)).then((asset) =>
                  asset.read(offset, length),
                )
              : snapshot.read(offset, length),
          close: async () => {
            if (stored) await (await stored).close?.();
          },
        };
      }
      const sheets = await this.pdf.import(id, file.name, source, (blocks) =>
        this.cloud?.indexAsset(id, blocks),
      );
      const firstOrder =
        Math.max(
          -1,
          ...Object.values(session.project.sheets).map(
            (sheet) => sheet.order ?? sheet.pageIndex,
          ),
        ) + 1;
      sheets.forEach((sheet, index) => {
        sheet.order = firstOrder + index;
      });
      // Import has finished all snapshot reads. Keep its parsed document; any
      // later missing ranges come from the identical committed asset. Publish
      // happens only after dispatch saves, so viewers cannot read it too early.
      saved = true;
      await session.dispatch({
        name: 'batch',
        payload: {
          commands: sheets.map((sheet) => ({
            name: 'sheet.put',
            payload: sheet,
          })),
        },
        ...this.observe(),
        origin: request.origin ?? 'cli',
      });
      return sheets;
    } catch (error) {
      this.storage.discardStagedAssets();
      await this.pdf.release(id).catch(() => undefined);
      throw error;
    } finally {
      await releaseNativeFile(file);
      finish();
    }
  }
}
