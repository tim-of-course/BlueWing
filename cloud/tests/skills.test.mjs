import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { editSkill, skillApi, listSkills, readSkill } from '../src/skills.ts';
import {
  formatSkill,
  parseSkill,
  skillLimits,
} from '../../src/cloud/skill-file.ts';
import { directory, send } from './directory.mjs';

const path = '/api/skills/company-estimating';
const skill = {
  description: 'Our scopes',
  content: 'Use 5% waste.',
  revision: 0,
};
const call = ({ env }, actor, method, data, at = path) =>
  skillApi(env, actor, send(method, at, data), at.split('?')[0]);
const at = (revision) => path + '?revision=' + revision;

test('skills stay inside the organization that wrote them', async () => {
  const fixture = directory();
  const { env, actor } = fixture;
  await call(fixture, actor('owner'), 'PUT', skill);
  // The same name is free in another organization.
  assert.deepEqual(await listSkills(env, actor('other')), []);
  await assert.rejects(readSkill(env, actor('other'), 'company-estimating'), {
    status: 404,
  });
  const theirs = await (
    await call(fixture, actor('other'), 'PUT', { ...skill, content: 'Theirs' })
  ).json();
  await call(fixture, actor('other'), 'DELETE', undefined, at(theirs.revision));
  const kept = await readSkill(env, actor('editor'), 'company-estimating');
  assert.equal(kept.content, 'Use 5% waste.');
  assert.equal('content' in (await listSkills(env, actor('editor')))[0], false);
});
test('the web editor takes changes from a signed-in owner only', async () => {
  const fixture = directory();
  const { actor, env } = fixture;
  for (const caller of [
    actor('editor'),
    actor('owner', { kind: 'token' }),
    actor('owner', { kind: 'grant' }),
  ])
    for (const [method, data] of [['PUT', skill], ['DELETE']])
      await assert.rejects(call(fixture, caller, method, data), {
        status: 403,
      });
  assert.deepEqual(await listSkills(env, actor('owner')), []);
});
test('only an owner’s live, organization-wide agent can change skills', async () => {
  const { env, actor } = directory();
  const name = 'company-estimating';
  const agent = (id, extra) => actor(id, { kind: 'token', ...extra });
  for (const caller of [
    agent('editor'),
    agent('owner', { writable: false }),
    agent('owner', { writable: false, draftOnly: true }),
    agent('owner', { projectId: 'job' }),
    agent('owner', { parentId: 'lead' }),
  ])
    await assert.rejects(editSkill(env, caller, { name, ...skill }), {
      status: 403,
    });
  assert.deepEqual(await listSkills(env, actor('owner')), []);
  const saved = await editSkill(env, agent('owner'), { name, ...skill });
  assert.equal(saved.characters, skill.content.length);
  await assert.rejects(
    editSkill(env, agent('other'), {
      name,
      ...skill,
      revision: saved.revision,
    }),
    { status: 404 },
  );
});
test('an agent changes exact passages and nothing else', async () => {
  const { env, actor } = directory();
  const owner = actor('owner', { kind: 'token' });
  const name = 'company-estimating';
  const edit = (args) => editSkill(env, owner, { name, ...args });
  const content =
    '# Waste\n\n- Board 5%\n- Studs 5%\n\n# Sheets\n\nNames used.';
  const { revision } = await edit({ ...skill, content });
  for (const [find, places] of [
    ['5%', 2],
    ['Missing', 0],
  ])
    await assert.rejects(
      edit({
        revision,
        replace: [
          { find: 'Names used.', with: 'Every sheet.' },
          { find, with: '' },
        ],
      }),
      new RegExp(`Replacement 2 matches ${String(places)} places`),
    );
  assert.equal((await readSkill(env, owner, name)).content, content);

  const next = await edit({
    revision,
    replace: [
      {
        find: '- Board 5%\r\n- Studs 5%',
        with: '- Board 10%\r\n- Studs $& 5%',
      },
      { find: 'Names used.', with: 'Every sheet.' },
    ],
  });
  const saved = await readSkill(env, owner, name);
  assert.equal(
    saved.content,
    '# Waste\n\n- Board 10%\n- Studs $& 5%\n\n# Sheets\n\nEvery sheet.',
  );
  assert.equal(saved.description, skill.description);
  assert.equal(next.revision, revision + 1);

  await assert.rejects(edit({ revision, content: 'Stale' }), { status: 409 });
  await assert.rejects(edit({ ...skill, content: 'Again' }), { status: 409 });
  await edit({ revision: next.revision, description: 'New scopes' });
  const kept = await readSkill(env, owner, name);
  assert.deepEqual(
    [kept.description, kept.content],
    ['New scopes', saved.content],
  );
});
test('a stale edit or duplicate name never overwrites a skill', async () => {
  const fixture = directory();
  const { env, actor } = fixture;
  const owner = actor('owner');
  const { revision } = await (await call(fixture, owner, 'PUT', skill)).json();
  await assert.rejects(call(fixture, owner, 'PUT', skill), { status: 409 });
  await call(fixture, owner, 'PUT', { ...skill, content: 'v2', revision });
  await assert.rejects(
    call(fixture, owner, 'PUT', { ...skill, content: 'stale', revision }),
    { status: 409 },
  );
  await assert.rejects(
    call(fixture, owner, 'DELETE', undefined, at(revision)),
    { status: 409 },
  );
  const saved = await readSkill(env, owner, 'company-estimating');
  assert.deepEqual([saved.content, saved.revision], ['v2', revision + 1]);
});
test('names, sizes and the skill count are bounded', async () => {
  const fixture = directory();
  const owner = fixture.actor('owner');
  for (const name of ['../library', 'Upper', 'a--b', '-a', 'a%2Fb'])
    await assert.rejects(
      call(fixture, owner, 'PUT', skill, '/api/skills/' + name),
      { status: 400 },
    );
  await assert.rejects(
    call(fixture, owner, 'PUT', {
      ...skill,
      content: 'x'.repeat(skillLimits.content + 1),
    }),
    { status: 400 },
  );
  for (let i = 0; i < skillLimits.count; i++)
    await call(fixture, owner, 'PUT', skill, '/api/skills/s' + i);
  await assert.rejects(call(fixture, owner, 'PUT', skill), { status: 409 });
});
test('SKILL.md files survive a round trip and reject missing headers', () => {
  const value = {
    name: 'company-estimating',
    description: 'Scopes: "drywall", 5% waste\\',
    content: '# Standards\n\n---\n\n- 10 ft',
  };
  assert.deepEqual(parseSkill(formatSkill(value)), value);
  assert.deepEqual(
    parseSkill(
      "\uFEFF---\r\nname: a\r\ndescription: 'It''s ours'\r\n---\r\n\r\nOne\r\nTwo\r\n",
    ),
    { name: 'a', description: "It's ours", content: 'One\nTwo' },
  );
  for (const text of [
    '# No header',
    '---\nname: a\n---\nBody',
    '---\nname: a\ndescription: >\n  folded\n---\nBody',
  ])
    assert.throws(() => parseSkill(text), /SKILL\.md/);
});
