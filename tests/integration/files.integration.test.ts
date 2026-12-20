/**
 * File uploads end to end (Phase 8), against real object storage
 * (SeaweedFS S3 in docker-compose; bucket from S3_BUCKET in .env.test).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { FileStatus, type User } from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import {
  getObjectStorage,
  type ObjectStorage,
} from "../../src/infrastructure/storage/object-storage.js";
import {
  CLEANUP_GRACE_MS,
  FilesService,
} from "../../src/modules/files/files.service.js";
import { MAX_PENDING_UPLOADS_PER_USER } from "../../src/modules/files/files.purposes.js";
import { FixedClock } from "../../src/shared/time/clock.js";
import { ServiceUnavailableError } from "../../src/shared/errors/app-error.js";
import { TestData, authHeader, buildTestApp } from "../helpers/index.js";

const PDF = Buffer.concat([
  Buffer.from(
    "%PDF-1.4\n%âãÏÓ\n1 0 obj << /Type /Catalog >> endobj\n",
    "latin1",
  ),
  Buffer.alloc(200, 0x20),
  Buffer.from("\n%%EOF\n"),
]);
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64, 1),
]);

interface UploadForm {
  url: string;
  fields: Record<string, string>;
}

/** Sends a file to storage the way a browser form would. */
async function sendToStorage(
  upload: UploadForm,
  body: Buffer,
  contentType: string,
  fieldOverrides: Record<string, string> = {},
): Promise<number> {
  const form = new FormData();
  for (const [k, v] of Object.entries({
    ...upload.fields,
    ...fieldOverrides,
  })) {
    form.append(k, v);
  }
  form.append("file", new Blob([body], { type: contentType }), "upload.bin");
  const res = await fetch(upload.url, { method: "POST", body: form });
  await res.arrayBuffer();
  return res.status;
}

describe("Files API (Phase 8)", () => {
  let app: FastifyInstance;
  const data = new TestData();
  const storage = getObjectStorage();
  const users = {} as Record<"patient" | "other" | "doctor" | "admin", User>;
  const objectKeys = new Set<string>();

  async function startUpload(user: User, body: Record<string, unknown> = {}) {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/files/uploads",
      headers: authHeader(user),
      payload: {
        purpose: "consultation-attachment",
        filename: "lab-report.pdf",
        contentType: "application/pdf",
        sizeBytes: PDF.length,
        ...body,
      },
    });
    if (res.statusCode === 201) {
      const row = await prisma.fileUpload.findUniqueOrThrow({
        where: { id: res.json().data.file.id },
      });
      objectKeys.add(row.objectKey);
    }
    return res;
  }

  const complete = (user: User, id: string) =>
    app.inject({
      method: "POST",
      url: `/api/v1/files/${id}/complete`,
      headers: authHeader(user),
    });
  const get = (user: User | null, url: string) =>
    app.inject({
      method: "GET",
      url,
      headers: user ? authHeader(user) : {},
    });

  /** Starts, uploads and completes a PDF for `user`; returns the file id. */
  async function readyFile(user: User): Promise<string> {
    const started = await startUpload(user);
    expect(started.statusCode).toBe(201);
    const { file, upload } = started.json().data;
    expect(await sendToStorage(upload, PDF, "application/pdf")).toBe(204);
    expect((await complete(user, file.id)).statusCode).toBe(200);
    return file.id;
  }

  beforeAll(async () => {
    await storage.ensureBucket();
    app = await buildTestApp();
    users.patient = await data.createPatient();
    users.other = await data.createPatient();
    users.doctor = (await data.createDoctor()).user;
    users.admin = await data.createAdmin();
  });

  afterAll(async () => {
    await Promise.all(
      [...objectKeys].map((k) => storage.delete(k).catch(() => undefined)),
    );
    await data.cleanup();
    await app.close();
  });

  describe("upload, complete, download", () => {
    it("a patient uploads a PDF, completes it and downloads it back", async () => {
      const started = await startUpload(users.patient);
      expect(started.statusCode).toBe(201);
      const { file, upload } = started.json().data;
      expect(file).toMatchObject({
        purpose: "consultation-attachment",
        filename: "lab-report.pdf",
        contentType: "application/pdf",
        status: "PENDING",
        sizeBytes: null,
      });
      expect(file).not.toHaveProperty("objectKey");
      expect(upload).toMatchObject({
        method: "POST",
        fileField: "file",
        maxBytes: PDF.length,
      });
      expect(upload.fields).toHaveProperty("Policy");
      expect(new Date(upload.expiresAt).getTime()).toBeGreaterThan(Date.now());

      expect(await sendToStorage(upload, PDF, "application/pdf")).toBe(204);

      const done = await complete(users.patient, file.id);
      expect(done.statusCode).toBe(200);
      expect(done.json().data.file).toMatchObject({
        id: file.id,
        status: "READY",
        sizeBytes: PDF.length,
      });
      // Completing twice is harmless.
      const again = await complete(users.patient, file.id);
      expect(again.statusCode).toBe(200);
      expect(again.json().data.file.status).toBe("READY");

      const meta = await get(users.patient, `/api/v1/files/${file.id}`);
      expect(meta.statusCode).toBe(200);
      expect(meta.json().data.file.status).toBe("READY");

      const link = await get(
        users.patient,
        `/api/v1/files/${file.id}/download`,
      );
      expect(link.statusCode).toBe(200);
      expect(link.headers["cache-control"]).toBe("no-store");
      const download = await fetch(link.json().data.download.url);
      expect(download.status).toBe(200);
      expect(Buffer.from(await download.arrayBuffer()).equals(PDF)).toBe(true);
      expect(download.headers.get("content-type")).toBe("application/pdf");
      expect(download.headers.get("content-disposition")).toContain(
        `filename="lab-report.pdf"`,
      );

      const actions = (
        await prisma.auditLog.findMany({
          where: { resourceId: file.id },
          orderBy: [{ timestamp: "asc" }, { id: "asc" }],
        })
      ).map((a) => a.action);
      expect(actions).toEqual([
        "FILE_UPLOAD_STARTED",
        "FILE_UPLOAD_COMPLETED",
        "FILE_DOWNLOAD_URL_ISSUED",
      ]);
    });

    it("a doctor uploads a verification document", async () => {
      const started = await startUpload(users.doctor, {
        purpose: "doctor-verification",
        contentType: "image/png",
        filename: "licence.png",
        sizeBytes: PNG.length,
      });
      expect(started.statusCode).toBe(201);
      const { file, upload } = started.json().data;
      expect(await sendToStorage(upload, PNG, "image/png")).toBe(204);
      const done = await complete(users.doctor, file.id);
      expect(done.statusCode).toBe(200);
      expect(done.json().data.file.status).toBe("READY");
    });

    it("storage refuses unsigned access and expired or tampered links", async () => {
      const id = await readyFile(users.patient);
      const { objectKey } = await prisma.fileUpload.findUniqueOrThrow({
        where: { id },
      });
      const link = (
        await get(users.patient, `/api/v1/files/${id}/download`)
      ).json().data.download.url as string;
      const unsigned = new URL(link);
      unsigned.search = "";
      expect((await fetch(unsigned)).status).toBe(403);
      const tampered = new URL(link);
      tampered.searchParams.set("response-content-type", "text/html");
      expect((await fetch(tampered)).status).toBe(403);
      expect(link).toContain(
        encodeURIComponent(objectKey).replace(/%2F/g, "/"),
      );
    });
  });

  describe("who may do what", () => {
    let fileId: string;
    beforeAll(async () => {
      fileId = await readyFile(users.patient);
    });

    it("anyone else gets 404 for metadata, download and completion", async () => {
      for (const user of [users.other, users.doctor]) {
        expect((await get(user, `/api/v1/files/${fileId}`)).statusCode).toBe(
          404,
        );
        expect(
          (await get(user, `/api/v1/files/${fileId}/download`)).statusCode,
        ).toBe(404);
        expect((await complete(user, fileId)).statusCode).toBe(404);
      }
      expect((await get(null, `/api/v1/files/${fileId}`)).statusCode).toBe(401);
      expect(
        (
          await get(
            users.patient,
            `/api/v1/files/00000000-0000-4000-8000-000000000000`,
          )
        ).statusCode,
      ).toBe(404);
      expect(
        (await get(users.patient, `/api/v1/files/not-a-uuid`)).statusCode,
      ).toBe(400);
    });

    it("an admin can read and download, and the access is audited", async () => {
      expect(
        (await get(users.admin, `/api/v1/files/${fileId}`)).statusCode,
      ).toBe(200);
      const link = await get(users.admin, `/api/v1/files/${fileId}/download`);
      expect(link.statusCode).toBe(200);
      const audit = await prisma.auditLog.findFirstOrThrow({
        where: {
          resourceId: fileId,
          actorId: users.admin.id,
          action: "FILE_DOWNLOAD_URL_ISSUED",
        },
      });
      expect(audit.metadata).toMatchObject({ ownAccess: false });
      // Admins do not upload or complete files.
      expect((await complete(users.admin, fileId)).statusCode).toBe(403);
      expect((await startUpload(users.admin)).statusCode).toBe(403);
    });

    it("an admin needs an MFA session", async () => {
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/files/${fileId}`,
        headers: authHeader(users.admin, { mfaVerified: false }),
      });
      expect(res.statusCode).toBe(403);
    });

    it("purposes are limited by role, type and size", async () => {
      const patientVerification = await startUpload(users.patient, {
        purpose: "doctor-verification",
      });
      expect(patientVerification.statusCode).toBe(403);
      const webp = await startUpload(users.doctor, {
        purpose: "doctor-verification",
        contentType: "image/webp",
      });
      expect(webp.statusCode).toBe(400);
      const huge = await startUpload(users.patient, {
        sizeBytes: 20 * 1024 * 1024 + 1,
      });
      expect(huge.statusCode).toBe(400);
      expect(huge.json().errorCode).toBe("VALIDATION_ERROR");
      const html = await startUpload(users.patient, {
        contentType: "text/html",
      });
      expect(html.statusCode).toBe(400);
    });
  });

  describe("bad uploads", () => {
    it("storage refuses more bytes than declared, or another content type", async () => {
      const started = await startUpload(users.patient);
      const { file, upload } = started.json().data;
      const bigger = Buffer.concat([PDF, Buffer.alloc(10, 0x20)]);
      expect(await sendToStorage(upload, bigger, "application/pdf")).toBe(400);
      expect(
        await sendToStorage(upload, PDF, "text/html", {
          "Content-Type": "text/html",
        }),
      ).toBe(403);
      expect(
        await sendToStorage(upload, PDF, "application/pdf", {
          key: "consultation-attachment/somebody-else",
        }),
      ).toBe(403);

      const early = await complete(users.patient, file.id);
      expect(early.statusCode).toBe(409);
      expect(early.json().errorCode).toBe("UPLOAD_INCOMPLETE");
      // Still pending: the real upload can follow.
      expect(await sendToStorage(upload, PDF, "application/pdf")).toBe(204);
      expect((await complete(users.patient, file.id)).statusCode).toBe(200);
    });

    it("content that is not the declared type is rejected and deleted", async () => {
      const started = await startUpload(users.patient, {
        contentType: "image/png",
        filename: "scan.png",
        sizeBytes: 64,
      });
      const { file, upload } = started.json().data;
      // Declared PNG, the browser label says PNG, the bytes are HTML.
      const html = Buffer.from("<html><script>alert(1)</script></html>");
      expect(await sendToStorage(upload, html, "image/png")).toBe(204);

      const res = await complete(users.patient, file.id);
      expect(res.statusCode).toBe(422);
      expect(res.json().errorCode).toBe("FILE_REJECTED");
      const row = await prisma.fileUpload.findUniqueOrThrow({
        where: { id: file.id },
      });
      expect(row.status).toBe(FileStatus.REJECTED);
      expect(row.rejectionReason).toMatch(/not image\/png/);
      expect(await storage.head(row.objectKey)).toBeNull();

      const audit = await prisma.auditLog.findFirstOrThrow({
        where: { resourceId: file.id, action: "FILE_UPLOAD_REJECTED" },
      });
      expect(audit.outcome).toBe("FAILURE");

      const again = await complete(users.patient, file.id);
      expect(again.statusCode).toBe(409);
      expect(again.json().errorCode).toBe("FILE_NOT_AVAILABLE");
      const link = await get(
        users.patient,
        `/api/v1/files/${file.id}/download`,
      );
      expect(link.statusCode).toBe(409);
    });

    it("a PDF declared as PNG is rejected with the detected type", async () => {
      const started = await startUpload(users.patient, {
        contentType: "image/png",
        sizeBytes: PDF.length,
      });
      const { file, upload } = started.json().data;
      expect(await sendToStorage(upload, PDF, "image/png")).toBe(204);
      const res = await complete(users.patient, file.id);
      expect(res.statusCode).toBe(422);
      expect(res.json().detail).toMatch(/application\/pdf, not image\/png/);
    });

    it("an upload cannot be completed after its window closes", async () => {
      const started = await startUpload(users.patient);
      const { file, upload } = started.json().data;
      expect(await sendToStorage(upload, PDF, "application/pdf")).toBe(204);
      await prisma.fileUpload.update({
        where: { id: file.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      const res = await complete(users.patient, file.id);
      expect(res.statusCode).toBe(409);
      expect(res.json().errorCode).toBe("FILE_NOT_AVAILABLE");
      const link = await get(
        users.patient,
        `/api/v1/files/${file.id}/download`,
      );
      expect(link.statusCode).toBe(409);
    });

    it("racing completions both succeed, and one completion is recorded", async () => {
      const started = await startUpload(users.patient);
      const { file, upload } = started.json().data;
      expect(await sendToStorage(upload, PDF, "application/pdf")).toBe(204);
      const results = await Promise.all(
        Array.from({ length: 5 }, () => complete(users.patient, file.id)),
      );
      expect(results.map((r) => r.statusCode)).toEqual([
        200, 200, 200, 200, 200,
      ]);
      expect(
        await prisma.auditLog.count({
          where: { resourceId: file.id, action: "FILE_UPLOAD_COMPLETED" },
        }),
      ).toBe(1);
    });
  });

  it(`caps unfinished uploads at ${MAX_PENDING_UPLOADS_PER_USER} per user, even under concurrency`, async () => {
    const user = await data.createPatient();
    const results = await Promise.all(
      Array.from({ length: MAX_PENDING_UPLOADS_PER_USER + 5 }, () =>
        startUpload(user),
      ),
    );
    const codes = results.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 201)).toHaveLength(
      MAX_PENDING_UPLOADS_PER_USER,
    );
    expect(codes.filter((c) => c === 429)).toHaveLength(5);
    expect(results.find((r) => r.statusCode === 429)!.json().errorCode).toBe(
      "RATE_LIMIT_EXCEEDED",
    );
    // Expired uploads no longer count.
    await prisma.fileUpload.updateMany({
      where: { ownerId: user.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect((await startUpload(user)).statusCode).toBe(201);
  });

  describe("cleanup of unfinished uploads", () => {
    it("deletes expired objects, marks them EXPIRED, and leaves the rest", async () => {
      const clock = new FixedClock();
      const service = new FilesService(() => storage, clock);
      const owner = await data.createPatient();
      const make = async (expiresAt: Date, status: FileStatus = "PENDING") => {
        const row = await prisma.fileUpload.create({
          data: {
            ownerId: owner.id,
            purpose: "consultation-attachment",
            objectKey: `consultation-attachment/cleanup-${crypto.randomUUID()}`,
            filename: "x.pdf",
            contentType: "application/pdf",
            maxBytes: PDF.length,
            status,
            expiresAt,
          },
        });
        objectKeys.add(row.objectKey);
        await storage.put(row.objectKey, PDF, "application/pdf");
        return row;
      };
      const now = clock.now().getTime();
      const stale = await make(new Date(now - CLEANUP_GRACE_MS - 1000));
      const justExpired = await make(new Date(now - 1000));
      const live = await make(new Date(now + 60_000));
      const ready = await make(new Date(now - 3_600_000), "READY");

      const result = await service.cleanupExpiredUploads(1000);
      expect(result.failed).toBe(0);
      expect(result.expired).toBeGreaterThanOrEqual(1);

      const status = async (id: string) =>
        (await prisma.fileUpload.findUniqueOrThrow({ where: { id } })).status;
      expect(await status(stale.id)).toBe("EXPIRED");
      expect(await storage.head(stale.objectKey)).toBeNull();
      for (const kept of [justExpired, live, ready]) {
        expect(await storage.head(kept.objectKey)).not.toBeNull();
      }
      expect(await status(justExpired.id)).toBe("PENDING");
      expect(await status(live.id)).toBe("PENDING");
      expect(await status(ready.id)).toBe("READY");

      // Past the grace period it goes too; running again changes nothing more.
      clock.advance(CLEANUP_GRACE_MS + 1000);
      await service.cleanupExpiredUploads(1000);
      expect(await status(justExpired.id)).toBe("EXPIRED");
      expect(await status(live.id)).toBe("PENDING");
    });

    it("a row whose object cannot be deleted stays PENDING for the next run", async () => {
      const failing: ObjectStorage = {
        ...storage,
        delete: async () => {
          throw new Error("storage down");
        },
      } as ObjectStorage;
      const owner = await data.createPatient();
      const row = await prisma.fileUpload.create({
        data: {
          ownerId: owner.id,
          purpose: "consultation-attachment",
          objectKey: `consultation-attachment/cleanup-${crypto.randomUUID()}`,
          filename: "x.pdf",
          contentType: "application/pdf",
          maxBytes: 10,
          expiresAt: new Date(Date.now() - CLEANUP_GRACE_MS - 5000),
        },
      });
      const result = await new FilesService(
        () => failing,
      ).cleanupExpiredUploads(1000);
      expect(result.failed).toBeGreaterThanOrEqual(1);
      expect(
        (await prisma.fileUpload.findUniqueOrThrow({ where: { id: row.id } }))
          .status,
      ).toBe("PENDING");
      // The real storage clears it (deleting a missing object is fine).
      await new FilesService(() => storage).cleanupExpiredUploads(1000);
      expect(
        (await prisma.fileUpload.findUniqueOrThrow({ where: { id: row.id } }))
          .status,
      ).toBe("EXPIRED");
    });
  });

  it("storage outages become 503, never 500", async () => {
    const down: ObjectStorage = {
      presignUpload: async () => {
        throw new Error("ECONNREFUSED");
      },
      presignDownload: async () => {
        throw new Error("ECONNREFUSED");
      },
      head: async () => {
        throw new Error("ECONNREFUSED");
      },
      readPrefix: async () => {
        throw new Error("ECONNREFUSED");
      },
      put: async () => {},
      delete: async () => {},
    };
    const service = new FilesService(() => down);
    const actor = { userId: users.patient.id, role: users.patient.role };
    await expect(
      service.createUpload(
        actor,
        {
          purpose: "consultation-attachment",
          filename: "a.pdf",
          contentType: "application/pdf",
          sizeBytes: 10,
        },
        {},
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);

    const pending = await startUpload(users.patient);
    await expect(
      service.completeUpload(actor, pending.json().data.file.id, {}),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);

    const ready = await readyFile(users.patient);
    await expect(
      service.issueDownloadUrl(actor, ready, {}),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
  });
});
