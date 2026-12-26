// Small, deterministic vector drawing for the hosted sample and render tests.
// Coordinates in this file are page points with the origin at the top left.
import { Buffer } from 'node:buffer';

export const width = 2592,
  height = 1728;
const scale = 18,
  ox = 246,
  oy = 336;
const X = (x) => ox + x * scale;
const Y = (y) => oy + y * scale;
const point = ([x, y]) => ({ x: X(x), y: Y(y) });
const north = [0, 36, 62, 80, 96],
  south = [0, 28, 48, 68, 96];
const rooms = [
  'OPEN STUDIO',
  'BOARDROOM',
  'FOCUS',
  'LIBRARY',
  'WORKSHOP',
  'MEETING',
  'OFFICE',
  'COMMONS',
];
const ink = '0.09 0.16 0.23',
  blue = '0.06 0.32 0.55',
  faint = '0.67 0.74 0.80',
  gray = '0.33 0.42 0.49';
const pale = '0.91 0.94 0.97';
const label = ['PARTITION PLAN', 'REFLECTED CEILING PLAN'];
const fmt = (value) => String(Math.round(value * 1000) / 1000);

function page(index) {
  const code = [];
  function line(x, y, xx, yy, w = 1, c = ink) {
    code.push(
      `${c} RG ${w} w ${fmt(x)} ${fmt(height - y)} m ${fmt(xx)} ${fmt(height - yy)} l S`,
    );
  }
  function text(
    x,
    y,
    str,
    size = 17,
    color = ink,
    bold = false,
    center = false,
  ) {
    const s = String(str);
    const start = center ? x - 0.265 * size * s.length : x;
    const literal = s.replace(/[()\\]/g, '\\$&');
    code.push(
      `BT /${bold ? 'B' : 'R'} ${size} Tf ${color} rg ${fmt(start)} ${fmt(height - y)} Td (${literal}) Tj ET`,
    );
  }
  function rect(x, y, w, h, color = ink, fill = false, weight = 1) {
    code.push(
      `${color} ${fill ? 'rg' : 'RG'} ${weight} w ${fmt(x)} ${fmt(height - y - h)} ${fmt(w)} ${fmt(h)} re ${fill ? 'f' : 'S'}`,
    );
  }
  const rule = (x, y, xx, yy, w = 1, color = ink) =>
    line(X(x), Y(y), X(xx), Y(yy), w, color);
  const box = (x, y, w, h, ...args) =>
    rect(X(x), Y(y), scale * w, scale * h, ...args);
  function dimension(x1, y1, x2, y2, n) {
    rule(x1, y1, x2, y2, 1, gray);
    for (const [x, y] of [
      [x1, y1],
      [x2, y2],
    ])
      rule(x - 0.3, y + 0.3, x + 0.3, y - 0.3, 2, gray);
    const x = (X(x1) + X(x2)) / 2,
      y = (Y(y1) + Y(y2)) / 2;
    text(
      x + (x1 === x2 ? (x1 < 0 ? -46 : 48) : 0),
      y + (x1 === x2 ? 5 : -11),
      n + '\' - 0"',
      15,
      gray,
      false,
      true,
    );
  }
  function desk(x, y, w, h) {
    box(x, y, w, h, '0.96 0.97 0.98', true);
    box(x, y, w, h, faint);
    const n = Math.floor(w / 3.2);
    for (let i = 0; i < n; i++) {
      const a = x + (w / n) * (i + 0.5) - 0.8;
      for (const b of [y - 1.7, y + h + 0.2]) box(a, b, 1.6, 1.5, faint);
      if (i) rule(x + (i * w) / n, y, x + (i * w) / n, y + h, 0.7, faint);
    }
    rule(x, y + h / 2, x + w, y + h / 2, 0.7, faint);
  }
  const number = 'A' + String(index + 1) + '.01';
  rect(42, 42, width - 84, height - 84, ink, false, 2);
  line(2148, 42, 2148, height - 42, 2);
  rect(2148, 42, 402, 205, blue, true);
  text(2182, 122, 'BLUEWING', 44, '1 1 1', true);
  text(2184, 178, 'S T U D I O    /    0 1', 20, '1 1 1');
  text(2182, 327, 'ALDER YARD', 38, ink, true);
  text(2184, 368, 'Studio build-out', 25, gray);
  text(2184, 420, 'Level 01    /    5,376 SF', 18, blue, true);
  line(2148, 478, 2550, 478);
  text(2184, 543, 'PLAN NOTES', 19, blue, true);
  const notes =
    index === 0
      ? [
          [
            '01',
            'Interior partitions are 10 ft high.',
            'Use 3-5/8 in steel studs at 16 in o.c.',
          ],
          ['02', 'Finish both faces with one layer', 'of 5/8 in gypsum board.'],
          [
            '03',
            'Provide eight 3 ft door openings.',
            'See solid arcs for door swings.',
          ],
          [
            '04',
            'Dimensions are to centerlines.',
            'Perimeter shell is existing.',
          ],
        ]
      : [
          [
            '01',
            'ACT-1 ceiling grid is 2 ft by 4 ft.',
            'Ceiling elevation is 9 ft.',
          ],
          [
            '02',
            'Dark rectangles indicate fixtures.',
            'Count each rectangle once.',
          ],
          [
            '03',
            'Study the corridor separately.',
            'Light fixtures are centered on grid.',
          ],
          [
            '04',
            'See A1.01 for partition layout.',
            'Use the same scale on both sheets.',
          ],
        ];
  for (const [i, [n, a, b]] of notes.entries()) {
    const y = 606 + i * 113;
    text(2184, y, n, 16, blue, true);
    text(2228, y, a, 16, ink);
    text(2228, y + 26, b, 16, ink);
  }
  line(2148, 1082, 2550, 1082);
  text(2184, 1135, 'TRAINING SET', 18, blue, true);
  text(2184, 1175, 'Illustrative plan for estimating practice.', 16);
  text(2184, 1205, 'Do not use for construction.', 16);
  line(2148, 1290, 2550, 1290);
  text(2184, 1346, label[index], 21, ink, true);
  text(2184, 1395, 'Scale    1/4" = 1\'-0"     /     36 x 24 in', 17, gray);
  line(2148, 1454, 2550, 1454);
  text(2180, 1590, number, 95, blue, true);
  text(2184, 1644, `SHEET  0${index + 1}  OF  02`, 16, gray, true);
  text(119, 127, '01   /   ARCHITECTURE', 16, blue, true);
  text(119, 181, label[index], 34, ink, true);
  text(1928, 175, 'N', 22, ink, true, true);
  line(1932, 116, 1932, 144, 3);
  line(1922, 132, 1932, 105, 2);
  line(1932, 105, 1942, 132, 2);
  dimension(0, -6, 96, -6, 96);
  for (const y of [0, 24, 32, 56]) rule(-4, y, 0, y, 0.8, faint);
  for (const [a, b] of [
    [0, 24],
    [24, 32],
    [32, 56],
  ])
    dimension(-3.5, a, -3.5, b, b - a);
  dimension(100, 0, 100, 56, 56);
  if (index === 1) {
    for (let x = 4; x < 96; x += 4) rule(x, 0, x, 56, 0.65, faint);
    for (let y = 2; y < 56; y += 2) rule(0, y, 96, y, 0.65, faint);
  }
  for (const [row, axis] of [north, south].entries()) {
    const y = row === 0 ? 0 : 32;
    const corridor = row === 0 ? 24 : 32;
    const sign = row === 0 ? -1 : 1;
    const dy = row === 0 ? -2.5 : 58.5;
    for (const a of axis)
      rule(a, row === 0 ? -3.5 : 59.5, a, row === 0 ? 0 : 56, 1, faint);
    for (let i = 0; i < 4; i++) {
      const x = axis[i],
        w = axis[i + 1] - x;
      const door = x + 3;
      dimension(x, dy, x + w, dy, w);
      if (index === 0) {
        if (w >= 26) {
          desk(x + 5, y + 4, w - 10, 4);
          desk(x + 9, y + 16, w - 14, 3);
        } else {
          desk(x + 4, y + 4, w - 8, 3);
          box(x + w - 3, y + 16, 2, 6, faint);
        }
        rule(x, corridor, door, corridor, 6);
        rule(door + 3, corridor, x + w, corridor, 6);
        rule(door, corridor, door, corridor + 3 * sign, 2);
        for (let step = 0; step < 16; step++) {
          const a = (step * Math.PI) / 32,
            b = ((step + 1) * Math.PI) / 32;
          rule(
            door + 3 * Math.cos(a),
            corridor + sign * 3 * Math.sin(a),
            door + 3 * Math.cos(b),
            corridor + sign * 3 * Math.sin(b),
            0.85,
            gray,
          );
        }
      } else {
        rule(x, corridor, x + w, corridor, 4);
        for (let lx = Math.ceil((x + 4) / 4) * 4; lx + 4 < x + w; lx += 8)
          for (const ly of [y + 4, y + 18]) box(lx, ly, 4, 2, ink, true);
      }
      if (i) rule(x, y, x, y + 24, index ? 4 : 6);
      const cx = X(x + w / 2),
        cy = Y(y + 12);
      rect(cx - 86, cy - 26, 172, 57, '1 1 1', true);
      text(cx, cy - 2, rooms[i + row * 4], 18, ink, true, true);
      text(
        cx,
        cy + 21,
        `10${1 + i + row * 4}  /  ${index ? 'ACT-1' : String(w * 24) + ' SF'}`,
        14,
        blue,
        false,
        true,
      );
    }
  }
  if (index) for (let x = 4; x < 95; x += 8) box(x, 26, 4, 2, ink, true);
  text(
    X(48),
    Y(index ? 30.5 : 28.4),
    '109    /    CENTRAL CORRIDOR',
    15,
    blue,
    true,
    true,
  );
  box(0, 0, 96, 56, ink, false, 10);
  for (let x = 2; x < 95; x += 8)
    for (const y of [0, 56]) {
      rule(x, y, x + 4, y, 7, '1 1 1');
      rule(x, y, x + 4, y, 1, gray);
    }
  line(118, 1462, 2066, 1462, 1.3, faint);
  text(122, 1520, 'GRAPHIC SCALE   /   FEET', 15, blue, true);
  for (let i = 0; i < 4; i++) {
    rect(123 + i * 72, 1556, 72, 14, ink, i % 2 === 0);
    text(123 + i * 72, 1598, i * 4, 14, gray);
  }
  text(411, 1598, '16', 14, gray);
  rect(690, 1510, 1350, 102, pale, true);
  text(
    725,
    1551,
    index
      ? 'L1     /     RECESSED RECTANGULAR FIXTURE'
      : 'W1     /     INTERIOR PARTITION',
    16,
    blue,
    true,
  );
  text(
    725,
    1585,
    index
      ? 'Each fixture occupies one 2 ft x 4 ft grid opening.'
      : 'New interior walls are shown in a medium line weight. Existing exterior walls use a heavy line.',
    17,
  );
  return code.join('\n') + '\n';
}

// Cross-reference positions are actual byte offsets. Padding simulates a big
// source without forcing every test to carry a multi-megabyte binary fixture.
export function studioPdf(padding = 0) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [5 0 R 7 0 R] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
  ];
  for (const i of [0, 1]) {
    const content = page(i);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /R 3 0 R /B 4 0 R >> >> /Contents ${6 + i * 2} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}endstream`,
    );
  }
  return pdfFile(objects, padding);
}
export function pdfFile(objects, padding = 0) {
  const chunks = [Buffer.from('%PDF-1.7\n')];
  let bytes = chunks[0].length;
  const add = (b) => {
    const part = typeof b === 'string' ? Buffer.from(b) : b;
    chunks.push(part);
    bytes += part.length;
  };
  const offsets = [];
  for (const [i, obj] of objects.entries()) {
    offsets.push(bytes);
    add(`${i + 1} 0 obj\n${obj}\nendobj\n`);
  }
  if (padding) {
    offsets.push(bytes);
    add(`${objects.length + 1} 0 obj\n<< /Length ${padding} >>\nstream\n`);
    add(Buffer.alloc(padding, 65));
    add('\nendstream\nendobj\n');
  }
  const start = bytes;
  add(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`);
  for (const offset of offsets)
    add(`${String(offset).padStart(10, '0')} 00000 n \n`);
  add(
    `trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`,
  );
  return Buffer.concat(chunks);
}

export function sampleCommands(assetId, library) {
  const commands = [];
  const push = (name, payload) => commands.push({ name, payload });
  for (const pageIndex of [0, 1]) {
    const id = pageIndex === 0 ? 'partitions' : 'ceiling';
    push('sheet.put', {
      id,
      name: pageIndex
        ? 'A2.01 · Reflected ceiling plan'
        : 'A1.01 · Partition plan',
      assetId,
      pageIndex,
      width,
      height,
    });
    push('sheet.scale', {
      id,
      paper: { value: 0.25, unit: 'in' },
      real: { value: 1, unit: 'ft' },
    });
  }
  const traces = [];
  for (const [i, row] of [north, south].entries()) {
    const y = i === 0 ? 0 : 32;
    for (const x of row.slice(1, -1)) {
      const id = `w-${traces.length + 1}`;
      push('geometry.put', {
        id,
        name: 'W1 · Partition ' + String(traces.length + 1),
        sheetId: 'partitions',
        kind: 'path',
        points: [
          [x, y],
          [x, y + 24],
        ].map(point),
      });
      traces.push(id);
    }
  }
  const steel = library.assemblies['steel-wall'];
  push('assembly.put', {
    ...steel,
    id: 'w1',
    name: 'W1 · Steel partition',
    wallTemplate: { ...steel.wallTemplate, height: 10 },
  });
  push('group.put', {
    id: 'cross-walls',
    name: 'W1 · Cross walls',
    geometryIds: traces,
  });
  push('assignment.put', {
    id: 'frame',
    groupId: 'cross-walls',
    recipeId: 'w1',
    inputs: {},
    allowances: {},
  });
  return commands;
}
