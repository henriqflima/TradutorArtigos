/** Standard PDF fonts are served locally so math rendering does not depend on
 * fonts installed on the reader's device. Embedded document fonts still win. */
export function pdfSourceOptions() {
  // Both Vite's dev modules (src/) and built chunks (assets/) are one level
  // below the app root. Keep this a runtime URL for local file-based QA too.
  const fontDirectory = '../pdfjs/standard_fonts/';
  // pdf.js 6 decodes JBIG2, CCITT fax (common in scanned articles), JPEG 2000 and
  // ICC colour with WebAssembly. Without these files every scanned image renders blank.
  const wasmDirectory = '../pdfjs/wasm/';
  return {
    isEvalSupported: false,
    useSystemFonts: false,
    standardFontDataUrl: new URL(fontDirectory, import.meta.url).href,
    wasmUrl: new URL(wasmDirectory, import.meta.url).href,
  };
}
