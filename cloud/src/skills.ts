import type { Skill, SkillInfo } from '../../src/cloud/protocol';
import { skillLimits, skillName } from '../../src/cloud/skill-file';
import {
  body,
  integer,
  json,
  Problem,
  requireThat,
  str,
  type Actor,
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
  // Every connected agent follows these, so agents and editors cannot change them.
  requireThat(
    actor.kind === 'session' && actor.role === 'owner',
    403,
    'Only owners can change skills.',
  );
  if (method === 'PUT') {
    const value = await body(request, 200_000);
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
    return json(await readSkill(env, actor, name));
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
