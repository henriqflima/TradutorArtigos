import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pdfSourceOptions } from '../src/pdf-options';

const root = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));

describe('pdf.js runtime assets', () => {
  it('points pdf.js at the bundled WebAssembly decoders', () => {
    expect(pdfSourceOptions().wasmUrl).toMatch(/\/pdfjs\/wasm\/$/u);
  });

  // Scanned articles store their pages as CCITT/JBIG2 images. Without these
  // decoders pdf.js renders them blank: no figures and no line measurements.
  it.each(['jbig2.wasm', 'jbig2_nowasm_fallback.js', 'openjpeg.wasm', 'openjpeg_nowasm_fallback.js', 'qcms_bg.wasm'])(
    'serves %s from the installed pdf.js version', file => {
      expect(readFileSync(root(`public/pdfjs/wasm/${file}`)).equals(readFileSync(root(`node_modules/pdfjs-dist/wasm/${file}`)))).toBe(true);
    });
});
