/**
 * Object storage behind an interface; the adapter speaks the S3 API (AWS S3
 * in production, SeaweedFS in development and tests). The bucket is
 * private: clients only ever get short-lived presigned URLs.
 *
 * Uploads use a presigned POST policy, so the store itself enforces the
 * exact key, the content type and the size range; the server still checks
 * the stored bytes before trusting them.
 */
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { env } from "../../config/environment.js";
import { logger } from "../../config/logger.js";

export interface PresignedUpload {
  /** POST the form here. */
  url: string;
  /** Send these form fields first, then the file as the `file` field. */
  fields: Record<string, string>;
  expiresAt: Date;
}

export interface StoredObject {
  size: number;
  contentType: string | undefined;
}

export interface ObjectStorage {
  presignUpload(opts: {
    key: string;
    contentType: string;
    maxBytes: number;
    expiresInSec: number;
  }): Promise<PresignedUpload>;
  presignDownload(opts: {
    key: string;
    expiresInSec: number;
    filename: string;
    contentType: string;
  }): Promise<{ url: string; expiresAt: Date }>;
  head(key: string): Promise<StoredObject | null>;
  /** The first `bytes` bytes of an object (for content sniffing). */
  readPrefix(key: string, bytes: number): Promise<Buffer>;
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface S3StorageSettings {
  /** Defaults: S3_CONNECT_TIMEOUT_MS and S3_REQUEST_TIMEOUT_MS. */
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  endpoint?: string;
  publicEndpoint?: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

export function s3SettingsFromEnv(): S3StorageSettings {
  return {
    endpoint: env.S3_ENDPOINT,
    publicEndpoint: env.S3_PUBLIC_ENDPOINT,
    region: env.S3_REGION,
    bucket: env.S3_BUCKET,
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
  };
}

function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    e?.name === "NotFound" ||
    e?.name === "NoSuchKey" ||
    e?.$metadata?.httpStatusCode === 404
  );
}

/** `attachment; filename="…"` with a safe ASCII name and an RFC 5987 UTF-8 name. */
export function contentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export const S3_CONNECT_TIMEOUT_MS = 5_000;
export const S3_REQUEST_TIMEOUT_MS = 30_000;

export class S3ObjectStorage implements ObjectStorage {
  private readonly client: S3Client;
  /** Signs URLs for the endpoint browsers use (may differ inside Docker). */
  private readonly signer: S3Client;
  readonly bucket: string;

  constructor(settings: S3StorageSettings = s3SettingsFromEnv()) {
    const base: S3ClientConfig = {
      region: settings.region,
      forcePathStyle: settings.forcePathStyle,
      credentials: {
        accessKeyId: settings.accessKeyId,
        secretAccessKey: settings.secretAccessKey,
      },
      // The SDK waits forever by default; a stalled storage socket must fail
      // (and become a 503 or a job retry) instead of holding a request.
      requestHandler: {
        connectionTimeout: settings.connectTimeoutMs ?? S3_CONNECT_TIMEOUT_MS,
        requestTimeout: settings.requestTimeoutMs ?? S3_REQUEST_TIMEOUT_MS,
        // Without this the SDK only logs a warning when the timeout passes.
        throwOnRequestTimeout: true,
      },
      maxAttempts: 3,
    };
    this.client = new S3Client({ ...base, endpoint: settings.endpoint });
    this.signer = settings.publicEndpoint
      ? new S3Client({ ...base, endpoint: settings.publicEndpoint })
      : this.client;
    this.bucket = settings.bucket;
  }

  /** Creates the bucket if it does not exist (development and tests). */
  async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (err) {
      if (!isNotFound(err)) throw err;
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    }
  }

  async presignUpload(opts: {
    key: string;
    contentType: string;
    maxBytes: number;
    expiresInSec: number;
  }): Promise<PresignedUpload> {
    const { url, fields } = await createPresignedPost(this.signer, {
      Bucket: this.bucket,
      Key: opts.key,
      Expires: opts.expiresInSec,
      Fields: { "Content-Type": opts.contentType },
      Conditions: [
        ["content-length-range", 1, opts.maxBytes],
        ["eq", "$Content-Type", opts.contentType],
      ],
    });
    return {
      url,
      fields,
      expiresAt: new Date(Date.now() + opts.expiresInSec * 1000),
    };
  }

  async presignDownload(opts: {
    key: string;
    expiresInSec: number;
    filename: string;
    contentType: string;
  }): Promise<{ url: string; expiresAt: Date }> {
    const url = await getSignedUrl(
      this.signer,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: opts.key,
        ResponseContentDisposition: contentDisposition(opts.filename),
        ResponseContentType: opts.contentType,
      }),
      { expiresIn: opts.expiresInSec },
    );
    return { url, expiresAt: new Date(Date.now() + opts.expiresInSec * 1000) };
  }

  async head(key: string): Promise<StoredObject | null> {
    try {
      const res = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return { size: res.ContentLength ?? 0, contentType: res.ContentType };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async readPrefix(key: string, bytes: number): Promise<Buffer> {
    const res = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Range: `bytes=0-${bytes - 1}`,
      }),
    );
    const body = await res.Body?.transformToByteArray();
    return Buffer.from(body ?? []).subarray(0, bytes);
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  async delete(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
    );
  }

  destroy(): void {
    this.client.destroy();
    if (this.signer !== this.client) this.signer.destroy();
  }
}

let shared: S3ObjectStorage | null = null;

export function getObjectStorage(): S3ObjectStorage {
  shared ??= new S3ObjectStorage();
  return shared;
}

/**
 * Development and test only: create the bucket if it is missing. Production
 * buckets are provisioned outside the app (private, with a lifecycle rule),
 * and its credentials need no bucket-creation right.
 */
export async function prepareDevStorage(
  storage: Pick<S3ObjectStorage, "ensureBucket"> = getObjectStorage(),
): Promise<void> {
  if (env.NODE_ENV === "production") return;
  try {
    await storage.ensureBucket();
  } catch (err) {
    logger.warn(
      { error: err instanceof Error ? err.message : String(err) },
      "Object storage is not reachable; file uploads will fail until it is",
    );
  }
}
