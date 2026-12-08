import type { OcrRegion } from './ocr-layout';
import type { BlockAppearance, ContentRun, DocumentBlock, SourceRect } from './structured-document';

const right = (rect: SourceRect) => rect.x + rect.width;
const bottom = (rect: SourceRect) => rect.y + rect.height;
const area = (rect: SourceRect) => Math.max(0, rect.width) * Math.max(0, rect.height);
const center = (rect: SourceRect) => rect.x + rect.width / 2;
function intersection(a: SourceRect, b: SourceRect) {
  return Math.max(0, Math.min(right(a), right(b)) - Math.max(a.x, b.x)) * Math.max(0, Math.min(bottom(a), bottom(b)) - Math.max(a.y, b.y));
}
function union(a: SourceRect, b: SourceRect): SourceRect {
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(right(a), right(b)) - x, height: Math.max(bottom(a), bottom(b)) - y };
}
const textOf = (block: DocumentBlock) => block.runs.map(run => run.type === 'text' ? run.text : '￼').join('');
const visual = (block: DocumentBlock) => ['figure', 'table', 'equation'].includes(block.kind);
const furniture = (block: DocumentBlock) => /^(?:header|footer|page_number|footnote|aside_text)$/u.test(block.sourceRole || '');
/** Running prose only: lists, references and code keep their own line structure. */
const bodyText = (block: DocumentBlock) => block.kind === 'paragraph' && !block.assetId &&
  (block.sourceRole === undefined || /^(?:text|paragraph|plain_text|abstract)$/u.test(block.sourceRole));

/**
 * Panels printed side by side (one figure with parts a and b) are often recognized as
 * separate images. Kept apart they are stacked in the translation, which doubles their
 * height, leaves blank space beside them and separates them from the shared caption.
 * Regions are merged only when nothing else on the page would be cut by the joint crop.
 */
export function groupSideBySideVisuals(regions: readonly OcrRegion[], pageWidth: number): OcrRegion[] {
  const images = regions.filter(region => region.type === 'image' && area(region.rect) > 0);
  if (images.length < 2) return [...regions];
  const texts = regions.filter(region => !['image', 'table', 'equation'].includes(region.type) && region.text.trim());
  const parent = new Map(images.map(region => [region.index, region.index]));
  const find = (index: number): number => { const value = parent.get(index)!; return value === index ? index : find(value); };
  const maxGap = Math.max(36, pageWidth * .2);
  const captions = regions.filter(region => region.type === 'caption' || /^\s*(?:fig(?:ure|ura)?|table|tabela)\.?\s*\d/iu.test(region.text));
  // A caption directly under one panel only means that panel is a figure of its own.
  const ownCaption = (image: OcrRegion) => captions.some(caption => caption.rect.y >= bottom(image.rect) - 2 && caption.rect.y - bottom(image.rect) < 30 &&
    caption.rect.x >= image.rect.x - 6 && right(caption.rect) <= right(image.rect) + 6);
  for (let i = 0; i < images.length; i++) for (let j = i + 1; j < images.length; j++) {
    const [a, b] = [images[i], images[j]].sort((p, q) => p.rect.x - q.rect.x);
    const sharedHeight = Math.min(bottom(a.rect), bottom(b.rect)) - Math.max(a.rect.y, b.rect.y);
    if (sharedHeight < Math.min(a.rect.height, b.rect.height) * .5) continue;
    const gap = b.rect.x - right(a.rect);
    if (gap > maxGap || gap < -Math.min(a.rect.width, b.rect.width) * .1 || (ownCaption(a) && ownCaption(b))) continue;
    // Prose between the panels means they are two independent visuals in two columns.
    const between = { x: right(a.rect), y: Math.max(a.rect.y, b.rect.y), width: Math.max(0, gap), height: sharedHeight };
    if (texts.some(text => intersection(text.rect, between) > area(text.rect) * .2)) continue;
    parent.set(find(b.index), find(a.index));
  }
  const groups = new Map<number, OcrRegion[]>();
  for (const image of images) groups.set(find(image.index), [...(groups.get(find(image.index)) || []), image]);
  const replaced = new Map<number, OcrRegion>(), removed = new Set<number>();
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    let rect = members.slice(1).reduce((joint, member) => union(joint, member.rect), members[0].rect);
    const ids = new Set(members.map(member => member.index));
    // Panel labels that stick out slightly are absorbed whole: only a fully covered OCR region becomes part of the crop.
    for (const label of texts) if (!ids.has(label.index) && intersection(label.rect, rect) >= area(label.rect) * .95) rect = union(rect, label.rect);
    const contains = (outer: SourceRect, inner: SourceRect) => inner.x >= outer.x - 1e-6 && inner.y >= outer.y - 1e-6 &&
      right(inner) <= right(outer) + 1e-6 && bottom(inner) <= bottom(outer) + 1e-6;
    // A joint crop may absorb labels completely, but never cut through prose or another visual.
    const cuts = regions.some(region => !ids.has(region.index) && intersection(region.rect, rect) > 0 &&
      (['image', 'table', 'equation'].includes(region.type) || !contains(rect, region.rect)));
    if (cuts) continue;
    const first = members.reduce((low, member) => member.index < low.index ? member : low);
    const confidences = members.map(member => member.confidence).filter((value): value is number => value !== null);
    replaced.set(first.index, { ...first, rect, confidence: confidences.length ? Math.min(...confidences) : first.confidence });
    for (const member of members) if (member.index !== first.index) removed.add(member.index);
  }
  return regions.filter(region => !removed.has(region.index)).map(region => replaced.get(region.index) ?? region);
}

function continues(previous: string, next: string): 'hyphen' | 'space' | undefined {
  const end = previous.trimEnd(), start = next.trimStart();
  if (!end || !start) return;
  if (/\p{L}[-‐]$/u.test(end) && /^\p{Ll}/u.test(start)) return 'hyphen';
  if (/,$/u.test(end)) return 'space';
  if (!/[.!?:;…"”’)\]]$/u.test(end) && /^[\p{Ll}\d(]/u.test(start)) return 'space';
}

function joinRuns(first: ContentRun[], second: ContentRun[], mode: 'hyphen' | 'space'): ContentRun[] {
  const runs = first.map(run => ({ ...run }));
  const last = runs.at(-1);
  if (last?.type === 'text') {
    last.text = last.text.trimEnd();
    if (mode === 'hyphen') last.text = last.text.slice(0, -1);
    else last.text += ' ';
  } else if (mode === 'space') runs.push({ type: 'text', text: ' ' });
  const rest = second.map(run => ({ ...run }));
  if (rest[0]?.type === 'text') rest[0].text = rest[0].text.trimStart();
  const tail = runs.at(-1), head = rest[0];
  // Same-style text on both sides of the break becomes one run, as if it had never been split.
  if (tail?.type === 'text' && head?.type === 'text' && JSON.stringify(tail.style ?? {}) === JSON.stringify(head.style ?? {})) {
    tail.text += head.text; rest.shift();
  }
  return [...runs, ...rest].filter(run => run.type === 'asset' || run.text);
}

/**
 * A paragraph broken by a page or column break is recognized as two blocks. Translated
 * separately, each half becomes an incomplete sentence ("…uma vez que a" / "chapa passa…")
 * and the layout cannot reflow them. Join the halves into one paragraph with two fragments.
 */
export function joinContinuations(blocks: readonly DocumentBlock[]): { blocks: DocumentBlock[]; absorbed: Map<string, string> } {
  const output: DocumentBlock[] = [], absorbed = new Map<string, string>();
  // Index in `output` of the last body paragraph that may still continue, and whether a break followed it.
  let open: number | undefined, interrupted = false;
  for (const block of blocks) {
    if (open !== undefined && bodyText(block)) {
      const previous = output[open];
      const brokenFlow = block.page > previous.page || interrupted ||
        (block.page === previous.page && block.rect.y + 2 < previous.rect.y && block.rect.x > previous.rect.x + previous.rect.width * .5);
      const mode = brokenFlow ? continues(textOf(previous), textOf(block)) : undefined;
      if (mode) {
        const appearance: BlockAppearance | undefined = previous.appearance || block.appearance ? { ...block.appearance, ...previous.appearance } : undefined;
        if (appearance && previous.appearance?.firstLineIndent === undefined) delete appearance.firstLineIndent;
        const original = previous.originalText !== undefined && block.originalText !== undefined
          ? joinRuns([{ type: 'text', text: previous.originalText }], [{ type: 'text', text: block.originalText }], mode).map(run => run.type === 'text' ? run.text : '').join('')
          : undefined;
        output[open] = { ...previous, runs: joinRuns(previous.runs, block.runs, mode),
          ...(original !== undefined ? { originalText: original } : {}), ...(appearance ? { appearance } : {}),
          fragments: [...(previous.fragments || [{ page: previous.page, rect: previous.rect }]), ...(block.fragments || [{ page: block.page, rect: block.rect }])] };
        absorbed.set(block.id, previous.id);
        for (const [id, target] of absorbed) if (target === block.id) absorbed.set(id, previous.id);
        interrupted = false;
        continue;
      }
    }
    output.push(block);
    if (bodyText(block)) { open = output.length - 1; interrupted = false; }
    // Figures, captions and running heads can sit between the two halves of a paragraph.
    else if (visual(block) || block.kind === 'caption' || furniture(block)) interrupted = interrupted || visual(block);
    else open = undefined;
  }
  return { blocks: output, absorbed };
}

/**
 * Lines measured in a short paragraph cannot always show the body style. Give such
 * paragraphs the alignment and indentation shared by most of the document's prose,
 * and center a one-line caption that is centered under its figure.
 */
export function harmonizeBodyAppearance(blocks: DocumentBlock[]): void {
  const prose = blocks.filter(bodyText);
  const weight = (block: DocumentBlock) => textOf(block).length;
  const tally = new Map<string, number>();
  for (const block of prose) if (block.appearance?.alignment) tally.set(block.appearance.alignment, (tally.get(block.appearance.alignment) || 0) + weight(block));
  const total = [...tally.values()].reduce((sum, value) => sum + value, 0);
  const [dominant, share] = [...tally].sort((a, b) => b[1] - a[1])[0] || [];
  const indents = prose.map(block => block.appearance?.firstLineIndent).filter((value): value is number => value !== undefined);
  const indented = indents.filter(value => value > 0).sort((a, b) => a - b);
  const typicalIndent = indented.length >= Math.max(2, indents.length * .6) ? indented[Math.floor(indented.length / 2)] : undefined;
  for (const [index, block] of blocks.entries()) {
    if (!bodyText(block) || !block.appearance && !dominant && !typicalIndent) continue;
    const appearance: BlockAppearance = { ...block.appearance };
    if (!appearance.alignment && dominant && total && share! >= total * .6) appearance.alignment = dominant as BlockAppearance['alignment'];
    if (appearance.firstLineIndent === undefined && typicalIndent !== undefined) appearance.firstLineIndent = typicalIndent;
    if (Object.keys(appearance).length) blocks[index] = { ...block, appearance };
  }
  const byId = new Map(blocks.map(block => [block.id, block]));
  for (const figure of blocks) {
    const caption = figure.captionId ? byId.get(figure.captionId) : undefined;
    if (!caption || caption.appearance?.alignment || caption.page !== figure.page) continue;
    if (Math.abs(center(caption.rect) - center(figure.rect)) <= Math.max(6, figure.rect.width * .06) && caption.rect.width < figure.rect.width * 1.5) {
      const index = blocks.indexOf(caption);
      blocks[index] = { ...caption, appearance: { ...caption.appearance, alignment: 'center' } };
    }
  }
}
