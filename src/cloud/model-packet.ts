/** Binary framing keeps the large PNG out of JSON between the drawing engine
 * and MCP. Only the final tool response needs a base64 copy. */
const maxHeader = 48000;
export function packModelImage(metadata: object, png: Uint8Array) {
  const header = new TextEncoder().encode(JSON.stringify(metadata));
  if (header.length > maxHeader)
    throw new Error('Reduce the number of visible sheets or traces.');
  const bytes = new Uint8Array(4 + header.length + png.length);
  new DataView(bytes.buffer).setUint32(0, header.length);
  bytes.set(header, 4);
  bytes.set(png, 4 + header.length);
  return bytes;
}
export function readModelImage(
  bytes: ArrayBuffer,
  width: number,
  height: number,
) {
  const view = new DataView(bytes);
  const size = view.getUint32(0);
  const offset = size + 4;
  if (
    size > maxHeader ||
    offset + 32 > view.byteLength ||
    view.getUint32(offset) !== 0x89504e47 ||
    view.getUint32(offset + 4) !== 0x0d0a1a0a ||
    view.getUint32(offset + 16) !== width ||
    view.getUint32(offset + 20) !== height
  )
    throw new Error('Invalid model image.');
  const data: unknown = JSON.parse(
    new TextDecoder().decode(new Uint8Array(bytes, 4, size)),
  );
  if (
    !data ||
    typeof data !== 'object' ||
    !('camera' in data) ||
    !('width' in data) ||
    !('height' in data) ||
    data.width !== width ||
    data.height !== height
  )
    throw new Error('Invalid model metadata.');
  return { data, offset };
}
