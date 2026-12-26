import type { Sheet } from '../core/types';
import { frame, type Box } from './jobs';

type Region = { sheet: Sheet; bounds: Box };
export interface Tile extends Region {
  left: number;
  top: number;
  dimension: number;
}
export interface Survey {
  width: number;
  height: number;
  columns: number;
  unit: number;
  tiles: Tile[];
}

// Try the usable column counts and maximize the detail visible across all
// cells. The caller's dimension limits the whole image. PDFium renders the
// exact region once at its final scale, with no intermediate full-size bitmap.
export function survey(
  regions: Region[],
  dimension: number,
  columns?: number,
): Survey {
  const unit = Math.max(2, Math.min(4, Math.round(dimension / 620)));
  const gap = unit * 2,
    header = unit * 7;
  const layout = (count: number) => {
    const rows = Math.ceil(regions.length / count);
    const w = Math.floor((dimension - gap) / count) - gap;
    const h = Math.floor((dimension - gap) / rows) - gap - header;
    const sizes = regions.map(({ bounds, sheet }) => {
      const scale = Math.min((w - 1) / bounds.width, (h - 1) / bounds.height);
      const size = Math.max(
        1,
        Math.floor(Math.max(bounds.width, bounds.height) * scale),
      );
      return { ...frame(bounds, size), sheet, size };
    });
    const width = Math.max(9 * unit, ...sizes.map((s) => s.width));
    const height = Math.max(...sizes.map((s) => s.height));
    const tiles = sizes.map(
      ({ width: tw, height: th, size, bounds, sheet }, i) => ({
        bounds,
        sheet,
        left: gap + (i % count) * (width + gap) + Math.floor((width - tw) / 2),
        top:
          gap +
          Math.floor(i / count) * (height + header + gap) +
          header +
          Math.floor((height - th) / 2),
        dimension: size,
      }),
    );
    const grid = {
      columns: count,
      width: gap + count * (width + gap),
      height: gap + rows * (height + header + gap),
      unit,
      tiles,
    };
    const score = sizes.reduce(
      (n, cell) => n + Math.sqrt(cell.width * cell.height),
      0,
    );
    return { grid, score };
  };
  if (columns) return layout(columns).grid;
  let best = layout(1);
  for (let count = 2; count <= regions.length; count++) {
    const option = layout(count);
    if (option.score > best.score) best = option;
  }
  return best.grid;
}

// Font-independent cell labels stay outside the plan. Keep raster output
// reproducible in a browser, a personal helper and a minimal Linux container.
const digits = [
  [7, 5, 5, 5, 7],
  [2, 6, 2, 2, 7],
  [7, 1, 7, 4, 7],
  [7, 1, 7, 1, 7],
  [5, 5, 7, 1, 1],
  [7, 4, 7, 1, 7],
  [7, 4, 7, 5, 7],
  [7, 1, 1, 1, 1],
  [7, 5, 7, 5, 7],
  [7, 5, 7, 1, 7],
];
export function labelSurvey(
  ctx: {
    fillStyle: unknown;
    fillRect(x: number, y: number, width: number, height: number): void;
  },
  grid: Survey,
) {
  ctx.fillStyle = '#152935';
  ctx.fillRect(0, 0, grid.width, grid.height);
  ctx.fillStyle = '#c0f4ff';
  const { unit } = grid;
  grid.tiles.forEach(({ left, top, bounds, dimension }, i) => {
    const width = frame(bounds, dimension).width;
    const x0 = Math.min(
      grid.width - 8 * unit,
      Math.max(0, left + Math.floor(Math.min(0, width - unit * 7) / 2)),
    );
    for (const [place, letter] of Array.from(
      String(i + 1).padStart(2, '0'),
    ).entries()) {
      digits[Number(letter)]?.forEach((row, y) => {
        for (let x = 0; x < 3; x++)
          if (row & (4 >> x))
            ctx.fillRect(
              x0 + unit * (place * 4 + x),
              top + unit * (y - 7),
              unit,
              unit,
            );
      });
    }
  });
}

export function surveyMetadata(grid: Survey) {
  const { width, height, columns, tiles } = grid;
  return {
    width,
    height,
    columns,
    tiles: tiles.map(({ sheet, left, top, bounds, dimension }, i) => {
      const cell = frame(bounds, dimension);
      const scale = dimension / Math.max(bounds.width, bounds.height);
      return {
        tile: i + 1,
        sheetId: sheet.id,
        dimension,
        pageIndex: sheet.pageIndex,
        left,
        top,
        ...cell,
        pageToPixel: [
          scale,
          0,
          0,
          scale,
          left - bounds.x * scale,
          top - bounds.y * scale,
        ],
        pixelToPage: [
          1 / scale,
          0,
          0,
          1 / scale,
          bounds.x - left / scale,
          bounds.y - top / scale,
        ],
      };
    }),
  };
}
