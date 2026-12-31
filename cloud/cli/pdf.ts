// Reads page sizes and labels on the computer that has the PDF, with the same
// PDFium build and import code as the editor. The CLI downloads the built
// module from its own Bluewing site on the first upload of a run.
import { gunzipSync } from 'node:zlib';
import wasm from '@embedpdf/engine-runtime-wasm32/wasm-inline';
import { customFile } from '../../src/pdf/file-access';
import { PdfiumDocument } from '../../src/pdf/pdfium-document';
import {
  observeDirectory,
  partBlocks,
  smallFile,
} from '../../src/pdf/seek-index';

const idle = () => {};

/** `parts` lists the upload headers that speed up opening a late page. */
export async function readPdf(
  data: Uint8Array,
  assetId: string,
  name: string,
  partSize: number,
) {
  const map = observeDirectory((offset, length) =>
    data.subarray(offset, offset + length),
  );
  const pdf = await PdfiumDocument.open(
    { openFile: (runtime) => customFile(runtime, data.length, map.read) },
    idle,
    idle,
    idle,
    undefined,
    undefined,
    gunzipSync(Buffer.from(wasm, 'base64')),
  );
  try {
    map.pages();
    const sheets = await pdf.import(assetId, name, idle);
    const blocks = data.length > smallFile ? map.finish() : [];
    const parts = [];
    for (let start = 0; start < data.length; start += partSize) {
      const length = Math.min(partSize, data.length - start);
      const { head, pages } = partBlocks(blocks, start, length);
      parts.push({
        ...(head.length ? { 'x-bluewing-blocks': head.join(',') } : {}),
        ...(pages.length ? { 'x-bluewing-pages': pages.join(',') } : {}),
      });
    }
    return { sheets, parts };
  } finally {
    pdf.close();
  }
}
