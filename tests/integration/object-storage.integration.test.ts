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

  it("an upload policy expires", async () => {
    const key = `test/${randomUUID()}`;
    keys.push(key);
    const upload = await storage.presignUpload({
      key,
      contentType: "application/pdf",
      maxBytes: 100,
      expiresInSec: 1,
    });
    expect(upload.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(1000);
    await new Promise((r) => setTimeout(r, 2100));
    const form = new FormData();
    for (const [k, v] of Object.entries(upload.fields)) form.append(k, v);
    form.append("file", new Blob([Buffer.from("%PDF-")]), "a.pdf");
    const res = await fetch(upload.url, { method: "POST", body: form });
    await res.arrayBuffer();
    expect(res.status).toBe(403);
    expect(await storage.head(key)).toBeNull();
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
