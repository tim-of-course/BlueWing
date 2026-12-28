export const width: number;
export const height: number;
export function pdfFile(
  objects: (string | Uint8Array)[],
  padding?: number,
): Buffer;
export function studioPdf(padding?: number): Buffer;
