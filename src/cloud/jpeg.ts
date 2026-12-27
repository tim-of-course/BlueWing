export interface Pixels {
  width: number;
  height: number;
}

// Canvas emits baseline or progressive JPEG. Validate the SOF dimensions
// without allocating a decoded bitmap inside the Worker.
export function jpegSize(bytes: ArrayBuffer): Pixels | undefined {
  const view = new DataView(bytes);
  if (
    view.byteLength < 20 ||
    view.getUint16(0) !== 0xffd8 ||
    view.getUint16(view.byteLength - 2) !== 0xffd9
  )
    return;
  for (let i = 2; i + 9 < Math.min(view.byteLength, 65536);) {
    if (view.getUint8(i) !== 255) return;
    const marker = view.getUint8(i + 1);
    const length = view.getUint16(i + 2);
    if (length < 2 || i + 2 + length > view.byteLength) return;
    if (marker >= 0xc0 && marker <= 0xc2) {
      const height = view.getUint16(i + 5),
        width = view.getUint16(i + 7);
      if (length >= 8 && width && height) return { width, height };
      return;
    }
    if (marker === 0xda) return;
    i += length + 2;
  }
}

export function validJpeg(
  bytes: ArrayBuffer,
  expected: Pixels,
  limit?: number,
) {
  if (limit !== undefined && bytes.byteLength > limit) return false;
  const shape = jpegSize(bytes);
  if (!shape) return false;
  const { width, height } = shape;
  if (limit === undefined)
    return width === expected.width && height === expected.height;
  // Allow a one-pixel rounding difference after uniform scaling.
  return (
    width <= expected.width &&
    height <= expected.height &&
    Math.max(width, height) >=
      Math.min(64, Math.max(expected.width, expected.height)) &&
    Math.abs(width * expected.height - height * expected.width) <=
      Math.max(expected.width, expected.height)
  );
}

// Draw PDFium and the overlay once. Resize from that original on each
// attempt, so retries don't compound JPEG loss or repaint a complex sheet.
// Keep the chosen quality and a hard upper bound on encodes per job.
export async function fitJpeg<T extends Uint8Array>(
  original: Pixels,
  limit: number | undefined,
  encode: (width: number, height: number) => Promise<T>,
) {
  const edge = Math.max(original.width, original.height);
  let target = edge;
  for (let attempt = 0; attempt < 4; attempt++) {
    const width = Math.max(1, Math.round((original.width * target) / edge));
    const height = Math.max(1, Math.round((original.height * target) / edge));
    const result = await encode(width, height);
    if (limit === undefined || result.byteLength <= limit) return result;
    if (target <= 64) break;
    target = Math.max(
      64,
      Math.floor(
        target * Math.min(0.88, 0.92 * (limit / result.byteLength) ** 0.4),
      ),
    );
  }
  throw new Error(
    'Image exceeds maxImageBytes. Try a tighter crop or a larger byte limit.',
  );
}
