/**
 * The S3 adapter against real object storage (SeaweedFS), plus its failure
 * behaviour against a server that never answers.
 */
import { afterAll, describe, expect, it } from "vitest";
import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import {
  S3ObjectStorage,
  getObjectStorage,
  prepareDevStorage,
  s3SettingsFromEnv,
} from "../../src/infrastructure/storage/object-storage.js";

describe("S3 object storage adapter", () => {
  const storage = getObjectStorage();
  const keys: string[] = [];

  afterAll(async () => {
    await Promise.all(keys.map((k) => storage.delete(k)));
  });

  it("puts, heads, reads a prefix and deletes", async () => {
    await storage.ensureBucket();
    await storage.ensureBucket(); // idempotent
    await prepareDevStorage();
    const key = `test/${randomUUID()}`;
    keys.push(key);
    const body = Buffer.from("%PDF-1.7 hello world");
    await storage.put(key, body, "application/pdf");
    expect(await storage.head(key)).toEqual({
      size: body.length,
      contentType: "application/pdf",
    });
    expect((await storage.readPrefix(key, 5)).toString()).toBe("%PDF-");
    // Asking for more than the object holds returns what there is.
    expect((await storage.readPrefix(key, 1000)).equals(body)).toBe(true);
    await storage.delete(key);
    expect(await storage.head(key)).toBeNull();
    // Deleting a missing object is not an error.
    await storage.delete(key);
  });

  it("an upload URL takes exactly the declared type and size, and expires", async () => {
    const key = `test/${randomUUID()}`;
    keys.push(key);
    const body = Buffer.from("%PDF-1.4 upload");
    const put = (url: string, bytes: Buffer, type: string) =>
      fetch(url, {
        method: "PUT",
        headers: { "content-type": type },
        body: new Uint8Array(bytes),
      }).then(async (r) => {
        await r.arrayBuffer();
        return r.status;
      });

    const upload = await storage.presignUpload({
      key,
      contentType: "application/pdf",
      sizeBytes: body.length,
      expiresInSec: 60,
    });
    expect(upload.headers).toEqual({ "content-type": "application/pdf" });
    // No checksum of an empty body that would refuse the real file.
    expect(upload.url).not.toMatch(/checksum/i);
    expect(await put(upload.url, body, "image/png")).toBe(403);
    expect(
      await put(upload.url, Buffer.concat([body, body]), "application/pdf"),
    ).toBe(403);
    expect(await storage.head(key)).toBeNull();
    expect(await put(upload.url, body, "application/pdf")).toBe(200);
    expect(await storage.head(key)).toMatchObject({
      size: body.length,
      contentType: "application/pdf",
    });

    const short = await storage.presignUpload({
      key: `${key}-late`,
      contentType: "application/pdf",
      sizeBytes: body.length,
      expiresInSec: 1,
    });
    keys.push(`${key}-late`);
    expect(short.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(1000);
    await new Promise((r) => setTimeout(r, 2100));
    expect(await put(short.url, body, "application/pdf")).toBe(403);
    expect(await storage.head(`${key}-late`)).toBeNull();
  });

  it("refuses to sign an upload of no bytes", async () => {
    await expect(
      storage.presignUpload({
        key: `test/${randomUUID()}`,
        contentType: "application/pdf",
        sizeBytes: 0,
        expiresInSec: 60,
      }),
    ).rejects.toThrow(RangeError);
  });

  describe("a storage server that never answers", () => {
    let server: Server;
    const sockets: Socket[] = [];

    afterAll(async () => {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    });

    it("times out instead of hanging", async () => {
      server = createServer((socket) => {
        sockets.push(socket); // accept, read, never reply
        socket.on("data", () => undefined);
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const { port } = server.address() as AddressInfo;
      const stalled = new S3ObjectStorage({
        ...s3SettingsFromEnv(),
        endpoint: `http://127.0.0.1:${port}`,
        publicEndpoint: undefined,
        requestTimeoutMs: 300,
      });
      const started = Date.now();
      await expect(stalled.head("any/key")).rejects.toThrow();
      // Three attempts of 300 ms each, plus retry backoff.
      expect(Date.now() - started).toBeLessThan(5000);
      // Start-up preparation only warns: the API still starts.
      await expect(prepareDevStorage(stalled)).resolves.toBeUndefined();
      stalled.destroy();
    }, 10_000);
  });
});
