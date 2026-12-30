import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client, S3ServiceException } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { del, get, issueSignedToken, presignUrl } from "@vercel/blob";
import { z } from "zod";

export interface ObjectAddress {
  storageKey: string;
  mediaType: string;
  byteLength: number;
  contentHash: string;
}
export interface StoredObject {
  body: ReadableStream<Uint8Array>;
  byteLength: number;
  etag: string;
}
export interface MediaStore {
  authorizeUpload(object: ObjectAddress, expiresAt: Date): Promise<{ url: string; headers: Record<string, string> }>;
  open(storageKey: string, signal: AbortSignal): Promise<StoredObject | undefined>;
  remove(storageKey: string): Promise<void>;
}

export function blobStore(): MediaStore {
  return {
    async authorizeUpload(object, expiresAt) {
      const bounds = { allowedContentTypes: [object.mediaType], maximumSizeInBytes: object.byteLength };
      const token = await issueSignedToken({
        pathname: object.storageKey, operations: ["put"], validUntil: expiresAt.getTime(), ...bounds,
      });
      const { presignedUrl } = await presignUrl(token, {
        operation: "put", pathname: object.storageKey, access: "private", validUntil: expiresAt.getTime(),
        addRandomSuffix: false, allowOverwrite: false, ...bounds,
      });
      return { url: presignedUrl, headers: { "Content-Type": object.mediaType } };
    },
    async open(storageKey, signal) {
      const blob = await get(storageKey, { access: "private", useCache: false, abortSignal: signal });
      if (!blob || blob.statusCode !== 200) return;
      return { body: blob.stream, byteLength: blob.blob.size, etag: blob.blob.etag };
    },
    async remove(storageKey) {
      await del(storageKey, { abortSignal: AbortSignal.timeout(20_000) });
    },
  };
}

function s3Store(env: NodeJS.ProcessEnv, r2: boolean): MediaStore {
  const config = z.object({
    UPTODO_MEDIA_BUCKET: z.string().min(1),
    UPTODO_MEDIA_REGION: z.string().min(1),
    UPTODO_MEDIA_S3_ENDPOINT: z.url({ protocol: /^https$/ }).optional(),
  }).parse({ ...env, UPTODO_MEDIA_S3_ENDPOINT: env.UPTODO_MEDIA_S3_ENDPOINT || undefined });
  if (r2) {
    z.object({
      UPTODO_MEDIA_S3_ENDPOINT: z.url({ protocol: /^https$/, hostname: /^[a-f0-9]{32}(?:\.(?:eu|fedramp))?\.r2\.cloudflarestorage\.com$/ }),
      UPTODO_MEDIA_REGION: z.literal("auto"),
      AWS_ACCESS_KEY_ID: z.string().min(1),
      AWS_SECRET_ACCESS_KEY: z.string().min(1),
    }).parse(env);
  }
  const Bucket = config.UPTODO_MEDIA_BUCKET;
  const s3 = new S3Client({
    region: config.UPTODO_MEDIA_REGION, endpoint: config.UPTODO_MEDIA_S3_ENDPOINT,
    forcePathStyle: !!config.UPTODO_MEDIA_S3_ENDPOINT,
    ...(r2 ? {
      credentials: z.object({ accessKeyId: z.string(), secretAccessKey: z.string() }).parse({
        accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
      }),
      requestChecksumCalculation: "WHEN_REQUIRED",
    } as const : {}),
  });
  return {
    async authorizeUpload(object, expiresAt) {
      const checksum = Buffer.from(object.contentHash, "hex").toString("base64");
      const url = await getSignedUrl(s3, new PutObjectCommand({
        Bucket, Key: object.storageKey, ContentLength: object.byteLength, ContentType: object.mediaType,
        // R2 does not accept a full-object SHA-256 upload checksum. Media.finalize verifies the bytes for both providers.
        IfNoneMatch: "*", ChecksumSHA256: r2 ? undefined : checksum,
      }), {
        expiresIn: Math.max(1, Math.floor((expiresAt.getTime() - Date.now()) / 1000)),
        unhoistableHeaders: new Set(["x-amz-checksum-sha256"]),
        signableHeaders: new Set(["content-length", "content-type", "if-none-match"]),
      });
      return { url, headers: {
        "Content-Type": object.mediaType, "Content-Length": String(object.byteLength),
        "If-None-Match": "*", ...(r2 ? {} : { "x-amz-checksum-sha256": checksum }),
      } };
    },
    async open(storageKey, signal) {
      try {
        const response = await s3.send(new GetObjectCommand({ Bucket, Key: storageKey }), { abortSignal: signal });
        if (response.Body && response.ContentLength !== undefined && response.ETag) {
          return { body: response.Body.transformToWebStream(), byteLength: response.ContentLength, etag: response.ETag };
        }
      } catch (error) {
        if (!(error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404)) throw error;
      }
    },
    async remove(storageKey) {
      const signal = AbortSignal.timeout(20_000);
      try {
        const current = await s3.send(new HeadObjectCommand({ Bucket, Key: storageKey }), { abortSignal: signal });
        await s3.send(new DeleteObjectCommand({ Bucket, Key: storageKey, VersionId: current.VersionId }), { abortSignal: signal });
      } catch (error) {
        if (!(error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404)) throw error;
      }
    },
  };
}

export function configuredMedia(env: NodeJS.ProcessEnv = process.env): MediaStore | undefined {
  if (!env.UPTODO_MEDIA_PROVIDER) return;
  const provider = z.enum(["vercel-blob", "s3", "r2"]).parse(env.UPTODO_MEDIA_PROVIDER);
  return provider === "vercel-blob" ? blobStore() : s3Store(env, provider === "r2");
}
