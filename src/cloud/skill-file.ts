/** Limits and SKILL.md text shared by the editor and the service. */
export const skillLimits = {
  name: 64,
  description: 1024,
  content: 45_000,
  count: 40,
};
export const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface SkillFile {
  name: string;
  description: string;
  content: string;
}
function unquote(value: string) {
  const text = value.trim();
  if (text.startsWith('"') && text.endsWith('"') && text.length > 1)
    return JSON.parse(text) as string;
  return text.startsWith("'") && text.endsWith("'") && text.length > 1
    ? text.slice(1, -1).replaceAll("''", "'")
    : text;
}
/** Read the name, single-line description and body of a SKILL.md file. */
export function parseSkill(text: string): SkillFile {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(
    text,
  );
  const field = (name: string) => {
    const value = new RegExp(`^${name}:[ \\t]*(.*)$`, 'm').exec(
      match?.[1] ?? '',
    )?.[1];
    try {
      return unquote(value ?? '');
    } catch {
      return '';
    }
  };
  const name = field('name'),
    description = field('description');
  if (!match || !name || !description || /^[|>][+-]?$/.test(description))
    throw new Error(
      'Choose a SKILL.md file that starts with a name and a one-line description.',
    );
  return {
    name,
    description,
    content: (match[2] ?? '').replaceAll('\r\n', '\n').trim(),
  };
}
export function formatSkill({ name, description, content }: SkillFile) {
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${content}\n`;
}
