import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { commandRegistry, validateCommand } from '../../src/core/commands.ts';
import { commandGuide } from '../src/command-guide.ts';

const registry = new Map(commandRegistry.map((c) => [c.name, c]));
const names = commandGuide().map((c) => c.name);
const size = (value) => JSON.stringify(value).length;

/** Resolve $ref the way a reader would, checking that every definition is used. */
function expand({ $defs = {}, ...schema }) {
  const used = new Set();
  const visit = (node) => {
    if (Array.isArray(node)) return node.map(visit);
    if (typeof node !== 'object' || node === null) return node;
    const { $ref, ...rest } = node;
    const own = Object.fromEntries(
      Object.entries(rest).map(([key, value]) => [key, visit(value)]),
    );
    if ($ref === undefined) return own;
    const name = $ref.replace('#/$defs/', '');
    assert.ok(Object.hasOwn($defs, name), $ref);
    used.add(name);
    return { ...visit($defs[name]), ...own };
  };
  const full = visit(schema);
  assert.deepEqual([...used].sort(), Object.keys($defs).sort());
  return full;
}
/** Follow only what the reply says, as an agent would. */
function follow(name) {
  const [entry, ...others] = commandGuide([name]);
  assert.equal(others.length, 0);
  const calls = [];
  const schema = expand(entry.schema);
  const top = schema.properties ?? {};
  for (const [key, field] of Object.entries(top)) {
    const call = /command_guide (\{.*\})$/.exec(field.description ?? '')?.[1];
    if (!call) continue;
    const [found, ...rest] = commandGuide(JSON.parse(call).names);
    assert.equal(rest.length, 0);
    calls.push(found.name);
    top[key] = expand(found.schema);
  }
  const visit = (node) => {
    if (Array.isArray(node)) return node.map(visit);
    if (typeof node !== 'object' || node === null) return node;
    const same = /^Same schema as (\w+)\.$/.exec(node.description ?? '')?.[1];
    if (same) {
      const shared = { ...top[same] };
      delete shared.description;
      return shared;
    }
    return Object.fromEntries(
      Object.entries(node).map(([key, value]) => [key, visit(value)]),
    );
  };
  return { entry, calls, schema: visit(schema) };
}

test('following each reply reproduces every command exactly', () => {
  assert.ok(names.length > 50);
  for (const name of names) {
    const { entry, schema } = follow(name);
    assert.deepEqual({ ...entry, schema }, registry.get(name), name);
    for (const example of entry.examples) validateCommand(example);
  }
});
test('any field can be read in full by name', () => {
  for (const name of names)
    for (const [key, field] of Object.entries(
      registry.get(name).schema.properties,
    )) {
      const path = `${name}.${key}`;
      const [found, ...rest] = commandGuide([path]);
      assert.equal(rest.length, 0);
      assert.equal(found.name, path);
      assert.deepEqual(expand(found.schema), field, path);
    }
});
test('large optional trees wait for a follow-up call', () => {
  const trio = commandGuide(['geometry.put', 'group.put', 'assignment.put']);
  assert.ok(size(trio) < 5000, String(size(trio)));
  assert.deepEqual(follow('assignment.put').calls, [
    'assignment.put.wallOverrides',
    'assignment.put.ceilingOverrides',
    'assignment.put.materialOverrides',
  ]);
  // Fields an agent must fill in are never deferred.
  for (const name of names) {
    const { calls } = follow(name);
    for (const field of registry.get(name).schema.required ?? [])
      assert.ok(!calls.includes(`${name}.${field}`));
    assert.ok(size(commandGuide([name])) < 6000, name);
  }
});
test('the index, search and unknown names behave as before', () => {
  assert.deepEqual(Object.keys(commandGuide()[0]), ['name', 'description']);
  assert.ok(!names.includes('batch') && !names.includes('history.undo'));
  assert.deepEqual(commandGuide(['batch', 'nope', 'assignment.put.nope']), []);
  assert.deepEqual(
    commandGuide(undefined, 'ASSIGNMENT.PUT').map((c) => c.name),
    ['assignment.put'],
  );
  assert.deepEqual(commandGuide(['group.put'], 'assignment'), []);
});
