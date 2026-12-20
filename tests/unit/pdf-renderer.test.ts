/**
 * PDF rendering (Phase 8): mixed English and Hindi text must come out with
 * real, searchable text in both scripts, fonts embedded.
 */
import { describe, expect, it } from "vitest";
import {
  isDevanagari,
  renderPdf,
  scriptRuns,
  type PdfDocumentSpec,
} from "../../src/infrastructure/pdf/pdf-renderer.js";

async function extractText(
  pdf: Buffer,
): Promise<{ pages: number; text: string; title: unknown }> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({
    data: new Uint8Array(pdf),
    useSystemFonts: false,
    isEvalSupported: false,
  });
  const doc = await task.promise;
  let text = "";
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    text +=
      content.items.map((it) => ("str" in it ? it.str : "")).join("") + "\n";
  }
  const meta = await doc.getMetadata();
  const pages = doc.numPages;
  await task.destroy();
  return { pages, text, title: (meta.info as { Title?: unknown }).Title };
}

const spec: PdfDocumentSpec = {
  title: "Prescription / पर्चा",
  createdAt: new Date("2030-01-15T03:30:00Z"),
  blocks: [
    { type: "heading", text: "Diagnosis" },
    { type: "paragraph", text: "Agnimandya (मंद अग्नि) — गुनगुना पानी पिएं" },
    {
      type: "keyValue",
      rows: [
        ["Patient", "Asha Rao"],
        ["Date", "15 Jan 2030"],
      ],
    },
    { type: "list", items: ["Triphala churna 5 g", "त्रिफला चूर्ण रात को"] },
    { type: "spacer", lines: 2 },
    { type: "paragraph", text: "" },
  ],
};

describe("script runs", () => {
  it("detects Devanagari by code point, including Vedic and extended ranges", () => {
    expect(isDevanagari("क")).toBe(true);
    expect(isDevanagari("ि")).toBe(true); // combining vowel sign
    expect(isDevanagari("᳐")).toBe(true);
    expect(isDevanagari("꣠")).toBe(true);
    expect(isDevanagari("a")).toBe(false);
    expect(isDevanagari("।")).toBe(true);
    expect(isDevanagari("😀")).toBe(false);
  });

  it("splits only where the script changes; spaces and digits join the run", () => {
    expect(scriptRuns("Take त्रिफला 5 g at night")).toEqual([
      { deva: false, text: "Take " },
      { deva: true, text: "त्रिफला 5 " },
      { deva: false, text: "g at night" },
    ]);
    expect(scriptRuns("")).toEqual([]);
    expect(scriptRuns("123 - 456")).toEqual([
      { deva: false, text: "123 - 456" },
    ]);
    // A word with combining marks stays in one run.
    expect(scriptRuns("पिएं")).toEqual([{ deva: true, text: "पिएं" }]);
  });
});

describe("renderPdf", () => {
  it("renders a valid PDF whose text layer has both scripts", async () => {
    const pdf = await renderPdf(spec);
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(pdf.subarray(-6).toString("latin1")).toMatch(/%%EOF/);
    // Both fonts are embedded (subset), nothing depends on the reader's fonts.
    const raw = pdf.toString("latin1");
    expect(raw).toMatch(/NotoSansDevanagari/);
    expect(raw).toMatch(/NotoSans-(Regular|Bold)/);
    expect(raw).toMatch(/FontFile2/);

    const { pages, text, title } = await extractText(pdf);
    expect(pages).toBe(1);
    expect(title).toBe("Prescription / पर्चा");
    // Words with a reph or an i-matra (पर्चा, पिएं) are shaped correctly on the
    // page, but PDFKit writes their text layer in glyph order, so they are
    // not checked here (see the Phase 8 as-built notes).
    for (const s of [
      "Diagnosis",
      "Agnimandya",
      "Patient: Asha Rao",
      "Triphala churna 5 g",
      "गुनगुना",
      "पानी",
      "मंद",
      "रात को",
    ]) {
      expect(text, s).toContain(s);
    }
  });

  it("flows long content onto more pages", async () => {
    const long: PdfDocumentSpec = {
      title: "Long",
      blocks: Array.from({ length: 120 }, (_, i) => ({
        type: "paragraph" as const,
        text: `Line ${i} — पंक्ति ${i}`,
      })),
    };
    const { pages, text } = await extractText(await renderPdf(long));
    expect(pages).toBeGreaterThan(1);
    expect(text).toContain("Line 119");
  });
});
