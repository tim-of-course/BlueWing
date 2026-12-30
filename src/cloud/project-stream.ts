import type { Project } from '../core/types';
import { collections } from '../platform/storage-model';

/** Largest saved takeoff, in serialized characters without its PDFs. */
export const projectLimit = 64_000_000;
/** Above this, a project is stored and sent in lines, and only the project
 * server ever parses it. Smaller projects keep the original journal format. */
export const textLimit = 8_000_000;

const tables = new Set<string>(collections);
interface Part {
  key: string;
  text: string;
  rows: boolean;
}
function* parts(project: Readonly<Project>, size = 400_000): Generator<Part> {
  for (const [key, value] of Object.entries(project) as [string, unknown][]) {
    if (value === undefined) continue;
    const rows = tables.has(key);
    if (!rows) {
      yield { key, text: JSON.stringify(value), rows };
      continue;
    }
    let text = '';
    for (const [id, row] of Object.entries(value as object)) {
      const entry = JSON.stringify(id) + ':' + JSON.stringify(row);
      if (text && text.length + entry.length > size) {
        yield { key, text, rows };
        text = '';
      }
      text += (text ? ',' : '') + entry;
    }
    yield { key, text, rows };
  }
}
/** Each line is a JSON object with some of the project's fields or rows. */
export function* projectLines(project: Readonly<Project>) {
  for (const { key, text, rows } of parts(project))
    yield `{${JSON.stringify(key)}:${rows ? `{${text}}` : text}}`;
}
/** The same text as JSON.stringify(project), in order, a piece at a time. */
export function* projectJson(project: Readonly<Project>) {
  let last: Part | undefined;
  for (const part of parts(project)) {
    const { key, text, rows } = part;
    if (last?.key === key) yield ',' + text;
    else
      yield (last ? (last.rows ? '},' : ',') : '{') +
        `${JSON.stringify(key)}:${rows ? '{' : ''}${text}`;
    last = part;
  }
  yield last?.rows ? '}}' : '}';
}
/** Join saved lines into one JSON text without parsing them. */
export function* joinLines(lines: Iterable<string>) {
  let last: string | undefined;
  let open = false;
  for (const line of lines) {
    const colon = line.indexOf('":') + 1;
    const key = line.slice(2, colon - 1);
    const rows = tables.has(key);
    const text = line.slice(colon + 1, rows ? -2 : -1);
    if (key === last) yield ',' + text.slice(1);
    else
      yield (last === undefined ? '{' : open ? '},' : ',') + `"${key}":${text}`;
    last = key;
    open = rows;
  }
  yield open ? '}}' : '}';
}
export function projectLength(project: Readonly<Project>) {
  let length = 0;
  for (const line of projectLines(project)) length += line.length;
  return length;
}
export function addLine(project: Record<string, unknown>, line: object) {
  for (const [key, value] of Object.entries(line) as [string, unknown][])
    if (tables.has(key))
      project[key] = Object.assign(project[key] ?? {}, value);
    else project[key] = value;
}

/** Produce text only as fast as the reader takes it. */
export function textStream(source: Iterator<string>, end = '') {
  const encoder = new TextEncoder();
  return new ReadableStream({
    type: 'bytes',
    pull(controller) {
      let next = source.next();
      // Workers refuse an empty chunk in a byte stream.
      while (!next.done && !next.value && !end) next = source.next();
      if (!next.done) controller.enqueue(encoder.encode(next.value + end));
      else {
        controller.close();
        controller.byobRequest?.respond(0);
      }
    },
  });
}
export async function* readLines(input: ReadableStream<Uint8Array>) {
  const reader = input.getReader();
  const decoder = new TextDecoder();
  let rest = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      const lines = (rest + decoder.decode(value, { stream: !done })).split(
        '\n',
      );
      rest = done ? '' : (lines.pop() ?? '');
      for (const line of lines) if (line) yield line;
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
