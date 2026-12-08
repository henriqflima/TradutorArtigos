import { describe, expect, it } from 'vitest';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { TextItem } from 'pdfjs-dist/types/src/display/api';
import { groupSideBySideVisuals, harmonizeBodyAppearance, joinContinuations } from '../src/flow-repair';
import type { OcrRegion } from '../src/ocr-layout';
import { appearanceForBlock } from '../src/pdf-appearance';
import { inkLines, type GrayRaster } from '../src/scan-lines';
import { createStructuredPdf } from '../src/structured-export';
import type { DocumentBlock, SourceRect, TranslatedDocument } from '../src/structured-document';

const right = (rect: SourceRect) => rect.x + rect.width, bottom = (rect: SourceRect) => rect.y + rect.height;
const region = (index: number, type: string, rect: SourceRect, text = ''): OcrRegion => ({ index, type, rect, text, confidence: 90 });
function paragraph(id: string, text: string, page: number, rect: SourceRect, extra: Partial<DocumentBlock> = {}): DocumentBlock {
  return { id, kind: 'paragraph', page, rect, runs: [{ type: 'text', text }], originalText: text, sourceRole: 'text', fontSize: 10, geometry: 'block', ...extra };
}
const figure = (id: string, page: number, rect: SourceRect, captionId?: string): DocumentBlock =>
  ({ id, kind: 'figure', page, rect, runs: [{ type: 'asset', assetId: `a-${id}` }], assetId: `a-${id}`, fontSize: 10, ...(captionId ? { captionId } : {}) });

describe('side-by-side figure panels', () => {
  it('joins panels printed in one row so they share a crop and their caption', () => {
    const regions = [region(0, 'text', { x: 40, y: 40, width: 340, height: 80 }, 'Prose above.'),
      region(1, 'image', { x: 60, y: 130, width: 120, height: 150 }),
      region(2, 'image', { x: 220, y: 135, width: 110, height: 140 }),
      region(3, 'text', { x: 230, y: 250, width: 60, height: 10 }, 'Straight Throw'),
      region(4, 'caption', { x: 140, y: 290, width: 140, height: 10 }, 'Figure 3. Roll closing mechanisms.')];
    const grouped = groupSideBySideVisuals(regions, 420);
    expect(grouped.map(r => r.index)).toEqual([0, 1, 3, 4]);
    expect(grouped[1].rect).toEqual({ x: 60, y: 130, width: 270, height: 150 });
  });

  it('keeps visuals apart when prose separates them or a joint crop would cut text', () => {
    const columns = [region(0, 'image', { x: 40, y: 100, width: 150, height: 100 }),
      region(1, 'text', { x: 195, y: 100, width: 30, height: 100 }, 'Narrow prose between'),
      region(2, 'image', { x: 230, y: 100, width: 150, height: 100 })];
    expect(groupSideBySideVisuals(columns, 420)).toHaveLength(3);
    const cut = [region(0, 'image', { x: 40, y: 100, width: 150, height: 100 }),
      region(1, 'image', { x: 200, y: 140, width: 150, height: 100 }),
      region(2, 'text', { x: 40, y: 210, width: 300, height: 40 }, 'A paragraph that the union box would clip.')];
    expect(groupSideBySideVisuals(cut, 420)).toHaveLength(3);
    // A label almost inside the joint box is absorbed whole, so no OCR region is left partly covered.
    const label = [region(0, 'image', { x: 40, y: 100, width: 150, height: 100 }), region(1, 'image', { x: 200, y: 100, width: 150, height: 100 }),
      region(2, 'text', { x: 300, y: 190, width: 52, height: 10 }, 'Lever Arm')];
    const grouped = groupSideBySideVisuals(label, 420);
    expect(grouped).toHaveLength(2);
    expect(right(grouped[0].rect)).toBe(352);
    expect(bottom(grouped[0].rect)).toBe(200);
    const stacked = [region(0, 'image', { x: 40, y: 100, width: 150, height: 100 }), region(1, 'image', { x: 40, y: 220, width: 150, height: 100 })];
    expect(groupSideBySideVisuals(stacked, 420)).toHaveLength(2);
  });
});

describe('paragraphs broken by a page or column', () => {
  it('rejoins a hyphenated word and a sentence across pages, through figures and running heads', () => {
    const blocks = [
      paragraph('p1-a', 'The lever arm is the most common con-', 1, { x: 40, y: 500, width: 340, height: 100 }, { appearance: { alignment: 'justify', firstLineIndent: 10 } }),
      { ...paragraph('p2-head', 'Equipment and Processing 261', 2, { x: 40, y: 20, width: 340, height: 10 }), sourceRole: 'header' },
      figure('p2-fig', 2, { x: 60, y: 40, width: 300, height: 200 }),
      paragraph('p2-a', 'figuration. In order to eliminate this, the', 2, { x: 40, y: 260, width: 340, height: 60 }, { appearance: { alignment: 'justify', firstLineIndent: 0 } }),
      paragraph('p3-a', 'lever arm is split.', 3, { x: 40, y: 40, width: 340, height: 20 }),
      paragraph('p3-b', 'A new paragraph starts here.', 3, { x: 40, y: 70, width: 340, height: 20 }),
    ];
    const { blocks: joined, absorbed } = joinContinuations(blocks);
    expect(joined.map(block => block.id)).toEqual(['p1-a', 'p2-head', 'p2-fig', 'p3-b']);
    expect(joined[0].runs).toEqual([{ type: 'text', text: 'The lever arm is the most common configuration. In order to eliminate this, the lever arm is split.' }]);
    expect(joined[0].originalText).toBe('The lever arm is the most common configuration. In order to eliminate this, the lever arm is split.');
    expect(joined[0].fragments?.map(fragment => fragment.page)).toEqual([1, 2, 3]);
    expect(joined[0].appearance).toEqual({ alignment: 'justify', firstLineIndent: 10 });
    expect([...absorbed]).toEqual([['p2-a', 'p1-a'], ['p3-a', 'p1-a']]);
  });

  it('keeps complete paragraphs, headings and same-column neighbours separate', () => {
    const blocks = [
      paragraph('a', 'The sentence ends here.', 1, { x: 40, y: 500, width: 340, height: 40 }),
      paragraph('b', 'and this is a new block.', 2, { x: 40, y: 40, width: 340, height: 40 }),
      paragraph('c', 'Text without punctuation', 2, { x: 40, y: 100, width: 340, height: 40 }),
      paragraph('d', 'continues in the same column', 2, { x: 40, y: 150, width: 340, height: 40 }),
      paragraph('e', 'Before a heading', 2, { x: 40, y: 600, width: 340, height: 20 }),
      { ...paragraph('f', 'Roll Stack', 3, { x: 40, y: 40, width: 100, height: 12 }), kind: 'heading' as const, sourceRole: 'title' },
      paragraph('g', 'after the heading', 3, { x: 40, y: 60, width: 340, height: 20 }),
      { ...paragraph('h', '1. A list item', 3, { x: 40, y: 600, width: 340, height: 20 }), sourceRole: 'list' },
      paragraph('i', 'continuation after a list', 4, { x: 40, y: 40, width: 340, height: 20 }),
    ];
    expect(joinContinuations(blocks).blocks).toHaveLength(blocks.length);
  });

  it('rejoins a paragraph that continues at the top of the next column', () => {
    const blocks = [paragraph('left', 'the sheet passes through the', 1, { x: 40, y: 600, width: 240, height: 100 }),
      paragraph('right', 'nip of the rolls.', 1, { x: 320, y: 80, width: 240, height: 30 })];
    expect(joinContinuations(blocks).blocks).toHaveLength(1);
  });
});

describe('document body style', () => {
  it('gives short paragraphs the body alignment and indentation, and centers captions under their figure', () => {
    const blocks: DocumentBlock[] = [
      paragraph('a', 'x'.repeat(400), 1, { x: 40, y: 40, width: 340, height: 100 }, { appearance: { alignment: 'justify', firstLineIndent: 10 } }),
      paragraph('b', 'x'.repeat(400), 1, { x: 40, y: 150, width: 340, height: 100 }, { appearance: { alignment: 'justify', firstLineIndent: 11 } }),
      paragraph('c', 'x'.repeat(50), 1, { x: 40, y: 260, width: 340, height: 24 }, { appearance: { fontSize: 10, firstLineIndent: 0 } }),
      paragraph('d', 'x'.repeat(30), 1, { x: 50, y: 290, width: 200, height: 12 }),
      figure('fig', 1, { x: 100, y: 320, width: 220, height: 150 }, 'cap'),
      { ...paragraph('cap', 'Figure 1. Centered.', 1, { x: 160, y: 475, width: 100, height: 10 }), kind: 'caption', sourceRole: 'caption' },
      { ...paragraph('cap2', 'Figure 2. Left.', 1, { x: 40, y: 640, width: 80, height: 10 }), kind: 'caption', sourceRole: 'caption' },
      figure('fig2', 1, { x: 40, y: 500, width: 300, height: 130 }, 'cap2'),
    ];
    harmonizeBodyAppearance(blocks);
    const find = (id: string) => blocks.find(block => block.id === id)!;
    expect(find('c').appearance).toEqual({ fontSize: 10, firstLineIndent: 0, alignment: 'justify' });
    expect(find('d').appearance).toEqual({ alignment: 'justify', firstLineIndent: 11 });
    expect(find('cap').appearance?.alignment).toBe('center');
    expect(find('cap2').appearance?.alignment).toBeUndefined();
  });
});

describe('scanned page line geometry', () => {
  /** Draw text-like lines: an x-height band with ascender strokes, at 2 px per point. */
  function raster(lines: { left: number; right: number; baseline: number }[]): GrayRaster {
    const scale = 2, width = 420 * scale, height = 300 * scale, data = new Uint8Array(width * height).fill(255);
    const paint = (x0: number, y0: number, x1: number, y1: number) => {
      for (let y = Math.round(y0 * scale); y < Math.round(y1 * scale); y++) for (let x = Math.round(x0 * scale); x < Math.round(x1 * scale); x++) data[y * width + x] = 0;
    };
    for (const line of lines) {
      paint(line.left, line.baseline - 5, line.right, line.baseline);
      for (let x = line.left; x < line.right - 4; x += 9) paint(x, line.baseline - 7.5, x + 1, line.baseline - 5);
    }
    paint(10, 10, 10.5, 10.5); // a speck of scanner noise outside every line
    return { data, width, height, scale };
  }

  it('measures indentation, justification and line pitch from the ink of a scan', () => {
    const lines = [{ left: 59, right: 371, baseline: 100 }, { left: 49, right: 371, baseline: 112 }, { left: 49, right: 371, baseline: 124 }, { left: 49, right: 250, baseline: 136 }];
    const measured = inkLines(raster(lines), { x: 48, y: 90, width: 325, height: 50 });
    expect(measured).toHaveLength(4);
    measured.forEach((line, index) => {
      expect(line.left).toBeCloseTo(lines[index].left, 0);
      expect(line.right).toBeCloseTo(lines[index].right, 0);
      expect(line.y).toBeCloseTo(lines[index].baseline, 0);
    });
    const block = paragraph('p1-ocr-0', 'unused', 1, { x: 48, y: 90, width: 325, height: 50 });
    const appearance = appearanceForBlock(block, [], 420, measured);
    expect(appearance).toMatchObject({ alignment: 'justify', confidence: 'estimated', lineHeight: 12 });
    expect(appearance?.fontSize).toBeCloseTo(10, 5);
    expect(appearance?.firstLineIndent).toBeCloseTo(10, 0);
  });

  it('recognizes centered scanned captions', () => {
    const lines = [{ left: 100, right: 320, baseline: 100 }, { left: 150, right: 270, baseline: 112 }];
    const caption = { ...paragraph('cap', 'unused', 1, { x: 95, y: 90, width: 230, height: 26 }), kind: 'caption' as const };
    expect(appearanceForBlock(caption, [], 420, inkLines(raster(lines), caption.rect))?.alignment).toBe('center');
  });
});

describe('PDF rendering of the source paragraph style', () => {
  it('indents the first line of each paragraph and justifies the rest', async () => {
    const text = 'Esta frase traduzida é longa o bastante para ocupar várias linhas na coluna estreita e assim mostrar o recuo da primeira linha.';
    const block = paragraph('p', text, 1, { x: 40, y: 40, width: 200, height: 100 }, { appearance: { fontSize: 10, lineHeight: 12, alignment: 'justify', firstLineIndent: 12 } });
    const translated: TranslatedDocument = { document: { version: 1, sourceName: 'indent', sourceHash: 'indent', sourceKind: 'pdf',
      pages: [{ width: 280, height: 400 }], blocks: [block], assets: [], issues: [] }, blocks: { p: block.runs }, sourceLanguage: 'EN', targetLanguage: 'PT-BR' };
    const task = getDocument({ data: new Uint8Array(await (await createStructuredPdf(translated)).arrayBuffer()), useSystemFonts: true });
    const pdf = await task.promise;
    const items = (await (await pdf.getPage(1)).getTextContent()).items.filter((item): item is TextItem => 'str' in item && Boolean(item.str.trim()));
    const rows = new Map<number, number[]>();
    for (const item of items) rows.set(Math.round(item.transform[5]), [...(rows.get(Math.round(item.transform[5])) || []), item.transform[4]]);
    const starts = [...rows].sort((a, b) => b[0] - a[0]).map(([, xs]) => Math.min(...xs));
    expect(starts.length).toBeGreaterThanOrEqual(3);
    expect(starts[0] - starts[1]).toBeCloseTo(12, 0);
    expect(new Set(starts.slice(1).map(x => Math.round(x))).size).toBe(1);
    await task.destroy();
  });
});
