/**
 * File type detection from content ("magic bytes"), never from the file
 * name or the client's declared type. Only the types the platform accepts
 * are recognised; anything else is `null`.
 */

/** Bytes needed to recognise every supported type. */
export const SNIFF_BYTES = 16;

export type SniffedType =
  "application/pdf" | "image/png" | "image/jpeg" | "image/webp";

const startsWith = (buf: Buffer, sig: number[], offset = 0) =>
  buf.length >= offset + sig.length &&
  sig.every((b, i) => buf[offset + i] === b);

export function sniffContentType(buf: Buffer): SniffedType | null {
  // %PDF-
  if (startsWith(buf, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf";
  // \x89PNG\r\n\x1a\n
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }
  // JPEG SOI followed by a marker
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return "image/jpeg";
  // RIFF....WEBP
  if (
    startsWith(buf, [0x52, 0x49, 0x46, 0x46]) &&
    startsWith(buf, [0x57, 0x45, 0x42, 0x50], 8)
  ) {
    return "image/webp";
  }
  return null;
}
