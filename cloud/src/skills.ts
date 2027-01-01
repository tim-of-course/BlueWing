import type { Skill, SkillInfo } from '../../src/cloud/protocol';
import { skillLimits, skillName } from '../../src/cloud/skill-file';
import {
  body,
  canWrite,
  integer,
  json,
  Problem,
  requireThat,
  str,
  type Actor,
  type Fields,
} from './common';
import type { Env } from './env';

function named(value: unknown) {
  const name = str(value, 'skill name', skillLimits.name);
  requireThat(
    skillName.test(name),
    400,
    'Use lowercase letters, numbers and hyphens in the skill name.',
  );
  return name;
}
export async function listSkills(env: Env, actor: Actor) {
  const { results } = await env.DIRECTORY.prepare(
    'SELECT name,description,revision,updated FROM skills WHERE org_id=? ORDER BY name',
  )
    .bind(actor.orgId)
    .all<SkillInfo>();
  return results;
}
export async function readSkill(env: Env, actor: Actor, value: unknown) {
  const skill = await env.DIRECTORY.prepare(
    'SELECT name,description,revision,updated,content FROM skills WHERE org_id=? AND name=?',
  )
    .bind(actor.orgId, named(value))
    .first<Skill>();
  requireThat(skill, 404, 'Skill not found');
  return skill;
}
async function saveSkill(env: Env, actor: Actor, name: string, value: Fields) {
  const description = str(
    value.description,
    'skill description',
    skillLimits.description,
  );
  const content = str(
    value.content,
    `skill. Use 1 to ${skillLimits.content.toLocaleString('en-US')} characters`,
    skillLimits.content,
  );
  // Zero creates. Any other revision must still be the current one.
  const revision = integer(value.revision, 'skill revision');
  const saved = await (
    revision
      ? env.DIRECTORY.prepare(
          'UPDATE skills SET description=?,content=?,revision=revision+1,updated=unixepoch() WHERE org_id=? AND name=? AND revision=?',
        ).bind(description, content, actor.orgId, name, revision)
      : env.DIRECTORY.prepare(
          // Starting at the clock keeps a recreated skill ahead of old drafts.
          `INSERT INTO skills(org_id,name,description,content,revision)
             SELECT ?1,?2,?3,?4,unixepoch() WHERE (SELECT count(*) FROM skills WHERE org_id=?1)<?5
             ON CONFLICT DO NOTHING`,
        ).bind(actor.orgId, name, description, content, skillLimits.count)
  ).run();
  requireThat(
    saved.meta.changes === 1,
    409,
    revision
      ? 'This skill changed. Reopen it and try again.'
      : `A skill with this name exists, or you have reached ${String(skillLimits.count)} skills.`,
  );
  return readSkill(env, actor, name);
}
/** Every connected agent follows the skills, so only an agent that an owner
 * lets edit the whole organization can change them. Its workers cannot. */
export function canEditSkills(actor: Actor) {
  return (
    actor.role === 'owner' &&
    canWrite(actor) &&
    !actor.projectId &&
    !actor.parentId
  );
}
/** Save an agent's change to one skill. What it leaves out stays as it is. */
export async function editSkill(env: Env, actor: Actor, args: Fields) {
  requireThat(
    canEditSkills(actor),
    403,
    'Changing skills needs an owner’s connection with live edit access.',
  );
  const name = named(args.name);
  const current = args.revision ? await readSkill(env, actor, name) : undefined;
  requireThat(
    !current || current.revision === args.revision,
    409,
    'This skill changed. Read it again with skill_read before editing it.',
  );
  const lines = (text: string) => text.replaceAll('\r\n', '\n');
  let content = lines(
    (args.content as string | undefined) ?? current?.content ?? '',
  );
  const replace = (args.replace ?? []) as { find: string; with: string }[];
  for (const [i, change] of replace.entries()) {
    const parts = content.split(lines(change.find));
    requireThat(
      parts.length === 2,
      400,
      `Replacement ${String(i + 1)} matches ${String(parts.length - 1)} places. Nothing was saved. Copy text that appears exactly once.`,
    );
    content = parts.join(lines(change.with));
  }
  const saved = await saveSkill(env, actor, name, {
    description: args.description ?? current?.description,
    content,
    revision: args.revision,
  });
  return {
    name,
    description: saved.description,
    revision: saved.revision,
    characters: saved.content.length,
  };
}
export async function skillApi(
  env: Env,
  actor: Actor,
  request: Request,
  path: string,
) {
  const method = request.method;
  if (path === '/api/skills' && method === 'GET')
    return json(await listSkills(env, actor));
  const name = named(path.slice('/api/skills/'.length));
  if (method === 'GET') return json(await readSkill(env, actor, name));
  requireThat(
    actor.kind === 'session' && actor.role === 'owner',
    403,
    'Only owners can change skills.',
  );
  if (method === 'PUT') {
    const value = await body(request, 200_000);
    return json(await saveSkill(env, actor, name, value));
  }
  if (method === 'DELETE') {
    const revision = integer(
      Number(new URL(request.url).searchParams.get('revision')),
      'skill revision',
    );
    const deleted = await env.DIRECTORY.prepare(
      'DELETE FROM skills WHERE org_id=? AND name=? AND revision=?',
    )
      .bind(actor.orgId, name, revision)
      .run();
    requireThat(
      deleted.meta.changes === 1,
      409,
      'This skill changed. Review it and try again.',
    );
    return json({ ok: true });
  }
  throw new Problem(405, 'Unknown skill operation');
}
