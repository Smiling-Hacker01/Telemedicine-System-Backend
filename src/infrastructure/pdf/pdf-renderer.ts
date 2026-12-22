/**
 * Server-side PDF rendering (pdfkit). Documents are described as blocks, so
 * callers (prescriptions, invoices) never touch drawing code. Text in
 * Devanagari is set in Noto Sans Devanagari and everything else in Noto
 * Sans; both fonts are embedded (subset), so the PDF renders the same
 * everywhere and its text layer can be searched and copied.
 */
import path from "path";
import PDFDocument from "pdfkit";
import qrcode from "qrcode-generator";

const FONT_DIR = path.resolve(process.cwd(), "assets/fonts");
const FONTS = {
  latin: path.join(FONT_DIR, "NotoSans-Regular.ttf"),
  latinBold: path.join(FONT_DIR, "NotoSans-Bold.ttf"),
  deva: path.join(FONT_DIR, "NotoSansDevanagari-Regular.ttf"),
  devaBold: path.join(FONT_DIR, "NotoSansDevanagari-Bold.ttf"),
} as const;

export type PdfBlock =
  | { type: "heading"; text: string }
  | { type: "paragraph"; text: string }
  | { type: "keyValue"; rows: Array<[label: string, value: string]> }
  | { type: "list"; items: string[] }
  /** A QR code of `data` (ASCII, such as a URL). */
  | { type: "qr"; data: string }
  | { type: "spacer"; lines?: number };

export interface PdfDocumentSpec {
  title: string;
  /** Written to the PDF metadata; fixed in tests for reproducible output. */
  createdAt?: Date;
  blocks: PdfBlock[];
}

/** Devanagari, Devanagari Extended and Vedic Extensions (code point ranges). */
const DEVANAGARI_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0900, 0x097f],
  [0xa8e0, 0xa8ff],
  [0x1cd0, 0x1cff],
];

export function isDevanagari(ch: string): boolean {
  const cp = ch.codePointAt(0)!;
  return DEVANAGARI_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi);
}

/**
 * Splits text into runs of one script. Spaces, digits and punctuation join
 * the run they sit in, so words are never split across fonts.
 */
export function scriptRuns(
  text: string,
): Array<{ deva: boolean; text: string }> {
  const runs: Array<{ deva: boolean; text: string }> = [];
  for (const ch of text) {
    const isDeva = isDevanagari(ch);
    const neutral = !isDeva && !/\p{L}/u.test(ch);
    const last = runs[runs.length - 1];
    if (last && (neutral || last.deva === isDeva)) last.text += ch;
    else runs.push({ deva: isDeva, text: ch });
  }
  return runs;
}

type Doc = InstanceType<typeof PDFDocument>;

function writeMixed(
  doc: Doc,
  text: string,
  opts: { bold?: boolean; size: number; after?: number },
): void {
  const runs = scriptRuns(text.length > 0 ? text : " ");
  runs.forEach((run, i) => {
    const font = run.deva
      ? opts.bold
        ? "devaBold"
        : "deva"
      : opts.bold
        ? "latinBold"
        : "latin";
    doc
      .font(font)
      .fontSize(opts.size)
      .text(run.text, { continued: i < runs.length - 1 });
  });
  if (opts.after) doc.moveDown(opts.after);
}

const QR_SIZE = 130;
/** Scanners need an empty border of four modules. */
const QR_QUIET_MODULES = 4;

/** Drawn as shapes, so it stays sharp at any print size. */
function drawQr(doc: Doc, data: string): void {
  const qr = qrcode(0, "M");
  qr.addData(data, "Byte");
  qr.make();
  const count = qr.getModuleCount();
  const cell = QR_SIZE / (count + 2 * QR_QUIET_MODULES);
  if (doc.y + QR_SIZE > doc.page.height - doc.page.margins.bottom) {
    doc.addPage();
  }
  const top = doc.y + QR_QUIET_MODULES * cell;
  const left = doc.page.margins.left + QR_QUIET_MODULES * cell;
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (!qr.isDark(row, col)) continue;
      doc.rect(left + col * cell, top + row * cell, cell, cell);
    }
  }
  doc.fill("black");
  doc.x = doc.page.margins.left;
  doc.y += QR_SIZE;
}

/** Renders the document to a PDF buffer. */
export function renderPdf(spec: PdfDocumentSpec): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margin: 56,
      info: {
        Title: spec.title,
        Producer: "Divish Telemedicine",
        Creator: "Divish Telemedicine",
        CreationDate: spec.createdAt ?? new Date(),
      },
    });
    for (const [name, file] of Object.entries(FONTS)) {
      doc.registerFont(name, file);
    }
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    try {
      writeMixed(doc, spec.title, { bold: true, size: 18, after: 0.6 });
      for (const block of spec.blocks) {
        switch (block.type) {
          case "heading":
            writeMixed(doc, block.text, { bold: true, size: 13, after: 0.3 });
            break;
          case "paragraph":
            writeMixed(doc, block.text, { size: 11, after: 0.5 });
            break;
          case "keyValue":
            for (const [label, value] of block.rows) {
              writeMixed(doc, `${label}: ${value}`, { size: 11 });
            }
            doc.moveDown(0.5);
            break;
          case "list":
            for (const item of block.items) {
              writeMixed(doc, `• ${item}`, { size: 11 });
            }
            doc.moveDown(0.5);
            break;
          case "qr":
            drawQr(doc, block.data);
            break;
          case "spacer":
            doc.moveDown(block.lines ?? 1);
            break;
        }
      }
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}
