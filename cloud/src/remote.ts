import { readLines, textStream } from '../../src/cloud/project-stream';
import type { Project } from '../../src/core/types';
import { diagnostic, Problem, requireThat } from './common';
import { room, type Env } from './env';
import { unwrap, type Accepted, type Ledger, type Outcome } from './ledger';
import type {
  Head,
  LoadHeader,
  Missing,
  OperationName,
  Operations,
  Outline,
  ServerReply,
  ServerRequest,
} from './project-server';

type Tail<T extends unknown[]> = T extends [unknown, ...infer R] ? R : never;
export type Arguments<N extends OperationName> = Tail<
  Parameters<Operations[N]>
>;
export type Result<N extends OperationName> = Awaited<
  ReturnType<Operations[N]>
>;
const unavailable =
  'The project server is not ready. Retry shortly with the same operation ID.';

/** One server per organization holds its large projects. It never writes. The
 * caller saves the rows it returns, and any difference makes it load again. */
export const engine = (env: Env, orgId: string) =>
  env.RENDER.getByName('engine-' + orgId);

function* requestLines(header: LoadHeader, lines: Iterable<string>) {
  yield JSON.stringify(header);
  yield* lines;
}

export class Remote {
  private readonly bases = new Map<number, Promise<void>>();
  readonly orgId: string;
  private readonly projectId: string;
  private readonly workId: string;
  constructor(
    private readonly env: Env,
    private readonly ledger: Ledger,
    /** Rooms are named by organization, project and workspace. */
    name = '',
  ) {
    const [orgId = '', projectId = '', workId = ''] = name.split(':');
    this.orgId = orgId;
    this.projectId = projectId;
    this.workId = workId;
  }
  private async post(path: string, body: BodyInit, seconds = 60) {
    try {
      const response = await engine(this.env, this.orgId).fetch(
        'http://engine' + path,
        {
          method: 'POST',
          body,
          signal: AbortSignal.timeout(seconds * 1000),
        },
      );
      if (response.ok || response.status === 404) return response;
      await response.body?.cancel();
    } catch (error) {
      console.warn('Project server unavailable', diagnostic(error));
    }
    throw new Problem(503, unavailable);
  }
  private get head(): Head {
    const { ledger, projectId, workId } = this;
    const base = ledger.baseRevision;
    return {
      projectId,
      workId,
      revision: ledger.head,
      token: ledger.kv.get<string>('model-token') ?? '',
      ...(base === undefined ? {} : { base }),
    };
  }
  private async send(header: LoadHeader, lines: Iterable<string>) {
    const stream = textStream(requestLines(header, lines), '\n');
    const reply = await this.post('/load', stream);
    unwrap(await reply.json<Outcome<unknown>>());
  }
  private async load(missing: Missing, head: Head) {
    const { ledger } = this;
    if (missing === 'project')
      await this.send(
        { kind: 'project', head },
        ledger.modelLines(head.revision),
      );
    else if (missing === 'draft')
      await this.send(
        { kind: 'draft', head },
        ledger.draftLines(head.revision),
      );
    else
      unwrap(
        await room(this.env, { orgId: this.orgId }, this.projectId).serveBase(
          head.base ?? 0,
        ),
      );
  }
  /** Many drafts can ask for the revision they share at the same moment. */
  serveBase(revision: number) {
    const loading = this.bases.get(revision);
    if (loading) return loading;
    const sending = this.send(
      { kind: 'base', projectId: this.projectId, revision },
      this.ledger.modelLines(revision, 0),
    ).finally(() => {
      this.bases.delete(revision);
    });
    this.bases.set(revision, sending);
    return sending;
  }
  async run<N extends OperationName>(
    name: N,
    ...args: Arguments<N>
  ): Promise<Accepted & { value: Result<N> }> {
    const { head } = this;
    const body = JSON.stringify({ head, name, args } satisfies ServerRequest);
    // A cold draft can need its base, and then its own edits.
    for (let i = 0; i < 4; i++) {
      const reply = await (
        await this.post('/project', body)
      ).json<ServerReply<Result<N>>>();
      if (!('missing' in reply)) {
        const { outcome, ...accepted } = reply;
        return { ...accepted, value: unwrap(outcome) };
      }
      await this.load(reply.missing, head);
    }
    throw new Problem(503, unavailable);
  }
  /** Ask for an exact live revision, or for this draft's head. */
  private async ask(path: '/read' | '/outline', revision: number) {
    const draft = this.workId ? this.head : undefined;
    const body = JSON.stringify({ projectId: this.projectId, revision, draft });
    for (let i = 0; i < 2; i++) {
      const reply = await this.post(path, body);
      if (reply.ok) return reply;
      await reply.body?.cancel();
      if (draft) await this.run('query', {});
      else await this.serveBase(revision);
    }
    throw new Problem(503, unavailable);
  }
  async read(revision: number): Promise<ReadableStream<Uint8Array>> {
    const { body } = await this.ask('/read', revision);
    requireThat(body, 503, unavailable);
    return body as ReadableStream<Uint8Array>;
  }
  async outline(revision: number) {
    return (await this.ask('/outline', revision)).json<Outline>();
  }
  /** Validate a new project on the server, straight from its upload. */
  async create(
    input: ReadableStream<Uint8Array>,
    identity: Pick<Project, 'id' | 'name'>,
  ) {
    const header = JSON.stringify({
      kind: 'new',
      identity,
    } satisfies LoadHeader);
    const start = new TransformStream<Uint8Array, Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(header + '\n'));
      },
    });
    // The upload runs at the speed of the user's connection.
    const reply = await this.post('/load', input.pipeThrough(start), 600);
    return unwrap(await reply.json<Outcome<{ assets: string[] }>>());
  }
  /** Save a copy to load from. Until it is complete, the previous one and the
   * edits since then serve the same purpose. */
  async checkpoint(revision: number) {
    let index = 0;
    let length = 0;
    for await (const line of readLines(await this.read(revision))) {
      this.ledger.saveLine(revision, index++, line);
      length += line.length;
    }
    this.ledger.saveLines(revision, index, length);
  }
}
