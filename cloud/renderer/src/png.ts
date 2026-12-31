import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { promisify } from 'node:util';
import { crc32, createDeflate } from 'node:zlib';
import type { Canvas } from '@napi-rs/canvas';

function chunk(type: string, data: Uint8Array) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), 8 + data.length);
  return out;
}

// Copy a few rows at a time and free them at once. All of a large crop is
// another 64 MB, which otherwise stays until a later garbage collection.
async function* bands(canvas: Canvas) {
  const { width, height } = canvas;
  const ctx = canvas.getContext('2d');
  const rows = Math.max(1, Math.floor(2 ** 18 / width));
  for (let y = 0; y < height; y += rows) {
    const count = Math.min(rows, height - y);
    const buffer = ctx.getImageData(0, y, width, count).data
      .buffer as ArrayBuffer;
    yield new Uint32Array(buffer);
    buffer.transfer(0);
    // The canvas library releases detached memory on the next turn.
    await setImmediate();
  }
}

// Plain functions with indexed loops. Inside a generator, or with iterators,
// these take several times as long.
function inspect(pixels: Uint32Array) {
  let every = 0xffffffff;
  let color = 0;
  for (let i = 0; i < pixels.length; i++) {
    const v = pixels[i] ?? 0;
    every &= v;
    color |= (v ^ (v >>> 8)) & 0xffff;
  }
  return { opaque: every >>> 24 === 255, color: color !== 0 };
}
/**
 * Each row as its difference from the row above, which is PNG filter 2. This
 * overwrites the pixels, and never reaches one that is still unread.
 */
function pack(pixels: Uint32Array, above: Uint8Array, color: boolean) {
  const row = above.length;
  const out = new Uint8Array(pixels.buffer);
  let o = 0;
  for (let i = 0; i < pixels.length;) {
    const start = o++;
    if (color)
      for (let x = 0; x < row; x += 3) {
        const v = pixels[i++] ?? 0;
        out[o++] = v - (above[x] ?? 0);
        out[o++] = (v >>> 8) - (above[x + 1] ?? 0);
        out[o++] = (v >>> 16) - (above[x + 2] ?? 0);
        above[x] = v;
        above[x + 1] = v >>> 8;
        above[x + 2] = v >>> 16;
      }
    else
      for (let x = 0; x < row; x++) {
        const v = pixels[i++] ?? 0;
        out[o++] = v - (above[x] ?? 0);
        above[x] = v;
      }
    out[start] = 2;
  }
  return out.subarray(0, o);
}

/**
 * An 8-bit gray or RGB PNG. Undefined if a pixel is transparent or the file
 * is over the limit. Skia writes RGBA and tries every row filter, which can
 * take longer than drawing. One filter keeps photographs and magnified scans
 * about as small.
 */
export async function encodePng(canvas: Canvas, limit: number) {
  const { width, height } = canvas;
  let color = false;
  for await (const pixels of bands(canvas)) {
    const seen = inspect(pixels);
    if (!seen.opaque) return;
    color ||= seen.color;
  }
  const above = new Uint8Array(width * (color ? 3 : 1));
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = color ? 2 : 0;
  const parts = [Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header)];
  const deflate = createDeflate({ level: 4, chunkSize: 2 ** 16 });
  deflate.on('data', (data: Buffer) => {
    parts.push(chunk('IDAT', data));
  });
  // The callback says zlib has read the band, so it can be freed.
  const write = promisify(
    (data: Uint8Array, done: (e?: Error | null) => void) =>
      deflate.write(data, done),
  );
  for await (const pixels of bands(canvas))
    await write(pack(pixels, above, color));
  deflate.end();
  await once(deflate, 'end');
  parts.push(chunk('IEND', new Uint8Array()));
  const size = parts.reduce((n, part) => n + part.length, 0);
  return size <= limit ? Buffer.concat(parts, size) : undefined;
}
