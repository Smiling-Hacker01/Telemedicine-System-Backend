/** Reads PDFs back: their text, and the QR code drawn on them. */
import jsQR from "jsqr";

type Pdfjs = typeof import("pdfjs-dist/legacy/build/pdf.mjs");
type PdfDocument = Awaited<ReturnType<Pdfjs["getDocument"]>["promise"]>;

async function withPdf<T>(
  pdf: Buffer,
  read: (doc: PdfDocument, pdfjs: Pdfjs) => Promise<T>,
): Promise<T> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({
    data: new Uint8Array(pdf),
    useSystemFonts: false,
  });
  try {
    return await read(await task.promise, pdfjs);
  } finally {
    await task.destroy();
  }
}

export function extractText(
  pdf: Buffer,
): Promise<{ pages: number; text: string; title: unknown }> {
  return withPdf(pdf, async (doc) => {
    let text = "";
    for (let i = 1; i <= doc.numPages; i++) {
      const content = await (await doc.getPage(i)).getTextContent();
      text +=
        content.items.map((it) => ("str" in it ? it.str : "")).join("") + "\n";
    }
    const meta = await doc.getMetadata();
    return {
      pages: doc.numPages,
      text,
      title: (meta.info as { Title?: unknown }).Title,
    };
  });
}

/**
 * Paints the squares of the first page that has a QR code into a bitmap and lets a
 * real QR reader read it, the way a scanner would. Null when there is none.
 */
export function readQr(pdf: Buffer): Promise<string | null> {
  return withPdf(pdf, async (doc, pdfjs) => {
    const squares: Array<[number, number, number, number]> = [];
    for (let n = 1; n <= doc.numPages && squares.length === 0; n++) {
      const ops = await (await doc.getPage(n)).getOperatorList();
      ops.fnArray.forEach((fn, i) => {
        if (fn !== pdfjs.OPS.constructPath) return;
        // One flat list: 0 = move to (x, y), 1 = line to (x, y), 4 = close.
        const [, [path]] = ops.argsArray[i] as [number, [Float32Array | null]];
        let xs: number[] = [];
        let ys: number[] = [];
        for (let p = 0; path && p < path.length;) {
          const op = path[p++];
          if (op === 0 || op === 1) {
            xs.push(path[p++]!);
            ys.push(path[p++]!);
          } else if (op === 4) {
            squares.push([
              Math.min(...xs),
              Math.min(...ys),
              Math.max(...xs),
              Math.max(...ys),
            ]);
            xs = [];
            ys = [];
          } else {
            throw new Error(`Unexpected path operation ${op}`);
          }
        }
      });
    }
    if (squares.length === 0) return null;

    const scale = 4;
    const border = 40;
    const left = Math.min(...squares.map((s) => s[0]));
    const top = Math.min(...squares.map((s) => s[1]));
    const size =
      Math.ceil((Math.max(...squares.map((s) => s[2])) - left) * scale) +
      2 * border;
    const pixels = new Uint8ClampedArray(size * size * 4).fill(255);
    const at = (v: number, from: number) =>
      Math.round((v - from) * scale) + border;
    for (const [x0, y0, x1, y1] of squares) {
      for (let y = at(y0, top); y < at(y1, top); y++) {
        for (let x = at(x0, left); x < at(x1, left); x++) {
          pixels.fill(0, (y * size + x) * 4, (y * size + x) * 4 + 3);
        }
      }
    }
    // A CommonJS default export, which ESM may see as { default }.
    const decode =
      (jsQR as unknown as { default?: typeof jsQR }).default ?? jsQR;
    return decode(pixels, size, size)?.data ?? null;
  });
}
