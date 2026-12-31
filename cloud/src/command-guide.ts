import {
  commandRegistry,
  type CommandDefinition,
  type PayloadSchema,
} from '../../src/core/commands';

interface GuideSchema extends PayloadSchema {
  $ref?: string;
  $defs?: Record<string, GuideSchema>;
}
const commands = commandRegistry.filter(
  (c) =>
    c.mutates &&
    !c.name.startsWith('history.') &&
    !c.name.startsWith('branch.') &&
    !['batch', 'sheet.put'].includes(c.name),
);
// A smaller field costs less to include than an extra call.
const large = 2000;

/** Copy a schema, replacing each direct child. Property names are data, never keywords. */
function mapChildren(
  schema: PayloadSchema,
  name: string,
  replace: (child: PayloadSchema, name: string) => PayloadSchema,
): PayloadSchema {
  const copy = { ...schema };
  if (schema.properties)
    copy.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([key, child]) => [
        key,
        replace(child, key),
      ]),
    );
  if (schema.items) copy.items = replace(schema.items, name);
  if (typeof schema.additionalProperties === 'object')
    copy.additionalProperties = replace(schema.additionalProperties, name);
  if (schema.anyOf)
    copy.anyOf = schema.anyOf.map((child) => replace(child, name));
  return copy;
}

/** A schema's identity. Uses of one shape differ only in their description. */
const body = (node: PayloadSchema) =>
  JSON.stringify({ ...node, description: undefined });

/** Move repeated subtrees into $defs. A use keeps its own description beside $ref. */
function shareRepeats(schema: PayloadSchema): GuideSchema {
  const uses = new Map<string, number>();
  const count = (node: PayloadSchema) => {
    const text = body(node);
    const seen = uses.get(text) ?? 0;
    uses.set(text, seen + 1);
    if (!seen) mapChildren(node, '', count);
    return node;
  };
  mapChildren(schema, '', count);
  const names = new Map<string, string>();
  const $defs: Record<string, GuideSchema> = {};
  const share = (node: PayloadSchema, key: string): GuideSchema => {
    const text = body(node);
    if (text.length < 100 || uses.get(text) === 1)
      return mapChildren(node, key, share);
    let name = names.get(text);
    if (!name) {
      name = key;
      for (let n = 2; Object.hasOwn($defs, name); n++) name = key + String(n);
      names.set(text, name);
      $defs[name] = {}; // Reserve the name before nested definitions claim it.
      const shared = mapChildren(node, key, share);
      delete shared.description;
      $defs[name] = shared;
    }
    return {
      $ref: '#/$defs/' + name,
      ...(node.description === undefined
        ? {}
        : { description: node.description }),
    };
  };
  const shared = mapChildren(schema, 'item', share);
  return names.size ? { ...shared, $defs } : shared;
}

/** Keep a large field's purpose and field names, and give the call that returns the rest. */
function stub(path: string, schema: PayloadSchema): PayloadSchema {
  const fields = schema.properties ?? schema.items?.properties ?? {};
  return {
    ...(schema.type ? { type: schema.type } : {}),
    description:
      (schema.description ? schema.description + ' ' : '') +
      `Fields: ${Object.keys(fields).join(', ')}. ` +
      `Schema: command_guide {"names":["${path}"]}`,
  };
}

function outline(command: CommandDefinition) {
  const { schema } = command;
  const fields = Object.entries(schema.properties ?? {});
  const isLarge = (key: string, field: PayloadSchema) =>
    !schema.required?.includes(key) && JSON.stringify(field).length > large;
  // Per-trace details repeat the group-wide trees, so they can point at them.
  const trees = new Map(
    fields
      .filter(([key, field]) => isLarge(key, field))
      .map(([key, field]) => [body(field), key]),
  );
  const point = (node: PayloadSchema): PayloadSchema => {
    const key = trees.get(body(node));
    return key
      ? {
          ...(node.type ? { type: node.type } : {}),
          description: `Same schema as ${key}.`,
        }
      : mapChildren(node, '', point);
  };
  const shorten = (key: string, field: PayloadSchema) => {
    if (!isLarge(key, field)) return field;
    const pointed = mapChildren(field, key, point);
    return isLarge(key, pointed)
      ? stub(`${command.name}.${key}`, field)
      : pointed;
  };
  return {
    ...command,
    schema: shareRepeats({
      ...schema,
      properties: Object.fromEntries(
        fields.map(([key, field]) => [key, shorten(key, field)]),
      ),
    }),
  };
}

/**
 * Index the edit commands, or describe the named ones. Large optional fields are
 * stubs. Naming one as command.field returns its full schema. This lives in
 * `names` so clients holding an older tool list can still ask for it.
 */
export function commandGuide(names?: string[], search = '') {
  const filter = search.toLowerCase();
  const list = commands.filter((c) =>
    (c.name + ' ' + c.description).toLowerCase().includes(filter),
  );
  if (!names)
    return list.map(({ name, description }) => ({ name, description }));
  return list.flatMap((command) => [
    ...(names.includes(command.name) ? [outline(command)] : []),
    ...Object.entries(command.schema.properties ?? {})
      .map(([key, field]) => ({ name: `${command.name}.${key}`, field }))
      .filter(({ name }) => names.includes(name))
      .map(({ name, field }) => ({ name, schema: shareRepeats(field) })),
  ]);
}
