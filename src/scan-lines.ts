import type { SourceLine } from './pdf-appearance';
import type { SourceRect } from './structured-document';

/** A grayscale raster of a rendered page: one byte per pixel, 0 is black. */
export type GrayRaster = { data: Uint8Array | Uint8ClampedArray; width: number; height: number; scale: number };

const DARK = 140;

/**
 * Measure printed lines inside a source region of a scanned page.
 * The OCR service only returns whole-block boxes; the ink tells where each line
 * starts and ends, which is what alignment and first-line indentation depend on.
 * Returns lines in reading order (top to bottom), in page points.
 */
export function inkLines(raster: GrayRaster, rect: SourceRect): SourceLine[] {
  const { data, width, height, scale } = raster;
  if (!(scale > 0) || data.length < width * height || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) return [];
  // A small margin tolerates OCR boxes that clip the outermost glyph edges.
  const pad = Math.round(scale * 1.5);
  const x0 = Math.max(0, Math.floor(rect.x * scale) - pad), x1 = Math.min(width, Math.ceil((rect.x + rect.width) * scale) + pad);
  const y0 = Math.max(0, Math.floor(rect.y * scale)), y1 = Math.min(height, Math.ceil((rect.y + rect.height) * scale));
  if (x1 - x0 < 4 || y1 - y0 < 4) return [];
  const rows = new Uint32Array(y1 - y0);
  for (let y = y0; y < y1; y++) {
    let count = 0;
    for (let x = x0, offset = y * width + x0; x < x1; x++, offset++) if (data[offset] < DARK) count++;
    rows[y - y0] = count;
  }
  // Isolated specks of scanner noise do not make a row part of a line.
  const inkRow = (index: number) => rows[index] >= 2;
  let bands: { top: number; bottom: number }[] = [];
  for (let index = 0; index < rows.length; index++) {
    if (!inkRow(index)) continue;
    const previous = bands.at(-1);
    if (previous && index - previous.bottom <= 1) previous.bottom = index + 1;
    else bands.push({ top: index, bottom: index + 1 });
  }
  if (!bands.length) return [];
  // Accents, i-dots and underscores form thin bands. Attach them to the closest real line.
  const tallest = Math.max(...bands.map(band => band.bottom - band.top));
  const typical = [...bands.map(band => band.bottom - band.top)].sort((a, b) => a - b)[Math.floor(bands.length / 2)];
  const minimum = Math.max(2, Math.min(typical, tallest) * .35);
  const merged: typeof bands = [];
  for (const band of bands) {
    const previous = merged.at(-1);
    if (previous && (band.bottom - band.top < minimum || previous.bottom - previous.top < minimum) && band.top - previous.bottom <= minimum) {
      previous.bottom = band.bottom;
    } else merged.push({ ...band });
  }
  bands = merged.filter(band => band.bottom - band.top >= minimum);
  const lines: SourceLine[] = [];
  for (const band of bands) {
    const columns = new Uint16Array(x1 - x0);
    let peak = 0;
    const density = new Uint32Array(band.bottom - band.top);
    for (let y = band.top; y < band.bottom; y++) {
      let count = 0;
      for (let x = x0, offset = (y + y0) * width + x0; x < x1; x++, offset++) if (data[offset] < DARK) { columns[x - x0]++; count++; }
      density[y - band.top] = count; peak = Math.max(peak, count);
    }
    // A glyph edge has ink in neighbouring columns; a lone dark column is noise.
    const solid = (index: number) => columns[index] > 0 && (columns[index - 1] > 0 || columns[index + 1] > 0);
    let left = -1, right = -1;
    for (let index = 0; index < columns.length; index++) if (solid(index)) { left = index; break; }
    for (let index = columns.length - 1; index >= 0; index--) if (solid(index)) { right = index + 1; break; }
    if (left < 0 || right <= left) continue;
    // The baseline is the lowest row of the dense x-height band; descenders are sparse.
    let baseline = band.bottom - 1;
    for (let index = density.length - 1; index >= 0; index--) if (density[index] >= peak * .5) { baseline = band.top + index; break; }
    lines.push({ y: (y0 + baseline + 1) / scale, left: (x0 + left) / scale, right: (x0 + right) / scale });
  }
  return lines;
}
