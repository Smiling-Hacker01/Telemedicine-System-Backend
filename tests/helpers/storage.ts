import type { FastifyInstance } from "fastify";
import { prisma } from "../../src/config/database.js";
import { getObjectStorage } from "../../src/infrastructure/storage/object-storage.js";

/** A small but real PDF (magic bytes, header, trailer). */
export const PDF = Buffer.concat([
  Buffer.from(
    "%PDF-1.4\n%âãÏÓ\n1 0 obj << /Type /Catalog >> endobj\n",
    "latin1",
  ),
  Buffer.alloc(200, 0x20),
  Buffer.from("\n%%EOF\n"),
]);

export const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64, 1),
]);

export interface UploadTarget {
  url: string;
  headers: Record<string, string>;
}

/**
 * Sends a file to storage the way a browser does: PUT with the upload's
 * headers, the content type given here, and the body (whose length the
 * client sets as Content-Length). `url` sends it somewhere else.
 */
export async function sendToStorage(
  upload: UploadTarget,
  body: Buffer,
  contentType: string,
  opts: { url?: string } = {},
): Promise<number> {
  const res = await fetch(opts.url ?? upload.url, {
    method: "PUT",
    headers: { ...upload.headers, "content-type": contentType },
    body: new Uint8Array(body),
  });
  await res.arrayBuffer();
  return res.status;
}

/**
 * Uploads a PDF through the public API (start, send, complete) and returns
 * the file id. `complete: false` leaves it PENDING.
 */
export async function uploadPdf(
  app: FastifyInstance,
  authorization: string,
  opts: { purpose?: string; filename?: string; complete?: boolean } = {},
): Promise<string> {
  const started = await app.inject({
    method: "POST",
    url: "/api/v1/files/uploads",
    headers: { authorization },
    payload: {
      purpose: opts.purpose ?? "doctor-verification",
      filename: opts.filename ?? "document.pdf",
      contentType: "application/pdf",
      sizeBytes: PDF.length,
    },
  });
  if (started.statusCode !== 201) {
    throw new Error(
      `upload start failed: ${started.statusCode} ${started.body}`,
    );
  }
  const { file, upload } = started.json().data;
  const sent = await sendToStorage(upload, PDF, "application/pdf");
  if (sent !== 200) throw new Error(`storage answered ${sent}`);
  if (opts.complete !== false) {
    const done = await app.inject({
      method: "POST",
      url: `/api/v1/files/${file.id}/complete`,
      headers: { authorization },
    });
    if (done.statusCode !== 200) {
      throw new Error(`complete failed: ${done.statusCode} ${done.body}`);
    }
  }
  return file.id as string;
}

/** Deletes the stored objects of these users' uploads (before their rows go). */
export async function deleteStoredObjects(userIds: string[]): Promise<void> {
  if (userIds.length === 0) return;
  const rows = await prisma.fileUpload.findMany({
    where: { ownerId: { in: userIds } },
    select: { objectKey: true },
  });
  const storage = getObjectStorage();
  await Promise.all(
    rows.map((r) => storage.delete(r.objectKey).catch(() => undefined)),
  );
}
