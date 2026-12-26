import { Buffer } from 'node:buffer';

// A non-linearized drawing set. Each page has its own grayscale image plus
// vector linework and a page-specific label. Generate just the requested
// ranges, so the benchmark driver never holds a second copy of the plan.
export function source(pages) {
  const width = 1536,
    height = 1376;
  const objects = [0];
  const pieces = [];
  let length = 0;
  const add = (text) => {
    const bytes = Buffer.from(text);
    pieces.push({ offset: length, bytes });
    length += bytes.length;
  };
  function object(value) {
    const id = objects.length;
    objects.push(length);
    add(`${id} 0 obj\n${value}\nendobj\n`);
  }
  add('%PDF-1.7\n');
  object('<< /Type /Catalog /Pages 2 0 R >>');
  object(
    `<< /Type /Pages /Count ${pages} /Kids [${Array.from({ length: pages }, (_, i) => 4 + i * 3 + ' 0 R').join(' ')}] >>`,
  );
  object('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  for (let i = 0; i < pages; i++) {
    object(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 2592 1728] /Resources << /Font << /F 3 0 R >> /XObject << /Scan ${6 + 3 * i} 0 R >> >> /Contents ${5 + 3 * i} 0 R >>`,
    );
    const code = `q 2592 0 0 1728 0 0 cm /Scan Do Q\n3 w 80 1500 m 2100 1500 l S\nBT /F 34 Tf 90 1520 Td (SHEET ${i + 1}) Tj ET\n`;
    object(`<< /Length ${code.length} >>\nstream\n${code}endstream`);
    objects.push(length);
    add(
      `${objects.length - 1} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${width * height} >>\nstream\n`,
    );
    length += width * height;
    add('\nendstream\nendobj\n');
  }
  const start = length;
  add(`xref\n0 ${objects.length}\n0000000000 65535 f \n`);
  for (const offset of objects.slice(1))
    add(String(offset).padStart(10, '0') + ' 00000 n \n');
  add(
    `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`,
  );
  return {
    length,
    read(begin, end) {
      const bytes = Buffer.alloc(end - begin, 247);
      for (const p of pieces) {
        if (p.offset >= end) break;
        if (p.offset + p.bytes.length <= begin) continue;
        p.bytes.copy(
          bytes,
          Math.max(0, p.offset - begin),
          Math.max(0, begin - p.offset),
          Math.min(p.bytes.length, end - p.offset),
        );
      }
      return bytes;
    },
  };
}
