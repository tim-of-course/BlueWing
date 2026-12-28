import type { PdfRuntimeModule, Ptr } from '@embedpdf/engine-runtime';

export interface CustomFile {
  document: Ptr;
  /** Close the document first. */
  release: () => void;
}

/** FPDF_FILEACCESS in our pinned WASM32 runtime. A read can supply a partial
 * view up to the next boundary, or nothing to report a failed read to PDFium. */
export function customFile(
  runtime: PdfRuntimeModule,
  length: number,
  read: (offset: number, wanted: number) => Uint8Array | undefined,
): CustomFile {
  const mem = runtime.mem;
  const file = mem.alloc(12);
  if (!file) throw new Error('Not enough memory to open the PDF');
  mem.poke(file, 'i32', length);
  const callback = runtime.cb.register('iiiii', (...args) => {
    let offset = Number(args[1]),
      dest = Number(args[2]),
      remaining = Number(args[3]);
    if (offset < 0 || remaining < 0 || offset + remaining > length) return 0;
    while (remaining > 0) {
      const bytes = read(offset, remaining);
      if (!bytes) return 0;
      const n = Math.min(bytes.length, remaining);
      if (!n) throw new Error('Incomplete PDF range');
      mem.writeBytes(BigInt(dest) as Ptr, bytes.subarray(0, n));
      offset += n;
      dest += n;
      remaining -= n;
    }
    return 1;
  });
  mem.poke(file, 'ptr', callback, 4);
  mem.poke(file, 'i32', 0, 8);
  return {
    document: runtime.fn.FPDF_LoadCustomDocument(file, ''),
    release() {
      runtime.cb.dispose(callback);
      mem.free(file);
    },
  };
}
