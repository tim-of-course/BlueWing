export type CsvRow = readonly (string | number | boolean | null | undefined)[];

// Quote every column, including empty cells. Escape embedded quotes only.
export function csvRow(values: CsvRow): string {
  const fields = values.map((value) => {
    const text = String(value ?? '');
    return text.includes('"') ? text.replaceAll('"', '""') : text;
  });
  return '"' + fields.join('","') + '"';
}
