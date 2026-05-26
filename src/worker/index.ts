import { AwsClient } from "aws4fetch";
import {
  CHUNK_SIZE,
  DEFAULT_MAX_EXPIRY_HOURS,
  GCM_TAG_BYTES,
  MIN_EXPIRY_HOURS,
  MAX_READS_UPPER_BOUND,
  PRESIGNED_URL_EXPIRY_SECONDS,
} from "../shared/constants";
import { sortCompletedParts } from "../shared/chunks";
import type {
  CleanupRecord,
  CompleteUploadRequest,
  DownloadMetadataResponse,
  DownloadStatusResponse,
  InitUploadRequest,
  InitUploadResponse,
  PresignedUrlsRequest,
  PresignedUrlsResponse,
  UploadPolicyResponse,
  UploadSessionRecord,
} from "../shared/types";

export interface Env {
  ASSETS: Fetcher;
  UPLOADS: KVNamespace;
  BUCKET_NAME: string;
  R2_ACCOUNT_ID: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
  MAX_EXPIRY_HOURS?: string;
}

interface ScheduledController {
  cron: string;
  noRetry(): void;
}

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function error(message: string, status = 400): Response {
  return json({ error: message }, status);
}

function getBucketEndpoint(env: Env): string {
  return `https://${env.BUCKET_NAME}.${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
}

function getAwsClient(env: Env): AwsClient {
  return new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    service: "s3",
    region: "auto",
  });
}

function ensureConfig(env: Env): void {
  const missing = ["BUCKET_NAME", "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"].filter(
    (key) => !env[key as keyof Env],
  );

  if (missing.length > 0) {
    throw new Error(`Missing Worker configuration: ${missing.join(", ")}`);
  }
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function extractXmlTag(xml: string, tagName: string): string | null {
  const match = xml.match(new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`));
  return match?.[1] ?? null;
}

async function readXmlError(response: Response): Promise<string> {
  const text = await response.text();
  return extractXmlTag(text, "Message") ?? (text || `R2 request failed with status ${response.status}`);
}

async function assertOk(response: Response): Promise<Response> {
  if (!response.ok) {
    throw new Error(await readXmlError(response));
  }
  return response;
}

function getObjectUrl(env: Env, key: string, query?: URLSearchParams): string {
  const url = new URL(`${getBucketEndpoint(env)}/${encodeURIComponent(key)}`);
  if (query) {
    url.search = query.toString();
  }
  return url.toString();
}

async function signedFetch(
  aws: AwsClient,
  input: string,
  init?: RequestInit,
): Promise<Response> {
  return aws.fetch(input, init);
}

async function signUrl(
  aws: AwsClient,
  input: string,
  init?: RequestInit,
): Promise<string> {
  const signed = await aws.sign(input, {
    ...init,
    aws: {
      signQuery: true,
    },
  });
  return signed.url;
}

function getSessionKey(filename: string): string {
  return `upload:${filename}`;
}

function getCleanupKey(filename: string): string {
  return `cleanup:${filename}`;
}

function now(): Date {
  return new Date();
}

function addHours(date: Date, hours: number): Date {
  return new Date(date.getTime() + hours * 60 * 60 * 1000);
}

function addSeconds(date: Date, seconds: number): Date {
  return new Date(date.getTime() + seconds * 1000);
}

function isExpired(iso: string, reference = now()): boolean {
  return new Date(iso).getTime() <= reference.getTime();
}

function getMaxExpiryHours(env: Env): number {
  const configured = Number(env.MAX_EXPIRY_HOURS ?? DEFAULT_MAX_EXPIRY_HOURS);
  if (!Number.isFinite(configured) || configured < MIN_EXPIRY_HOURS) {
    return DEFAULT_MAX_EXPIRY_HOURS;
  }
  return Math.floor(configured);
}

function validateReadPolicy(env: Env, maxReads: number, expiresInHours: number): string | null {
  if (!Number.isInteger(maxReads) || maxReads < 1 || maxReads > MAX_READS_UPPER_BOUND) {
    return `maxReads must be an integer between 1 and ${MAX_READS_UPPER_BOUND}.`;
  }

  const maxExpiryHours = getMaxExpiryHours(env);
  if (!Number.isInteger(expiresInHours) || expiresInHours < MIN_EXPIRY_HOURS || expiresInHours > maxExpiryHours) {
    return `expiresInHours must be an integer between ${MIN_EXPIRY_HOURS} and ${maxExpiryHours}.`;
  }

  return null;
}

async function readSession(env: Env, filename: string): Promise<UploadSessionRecord | null> {
  return env.UPLOADS.get<UploadSessionRecord>(getSessionKey(filename), { type: "json" });
}

async function writeSession(env: Env, session: UploadSessionRecord): Promise<void> {
  await env.UPLOADS.put(getSessionKey(session.key), JSON.stringify(session));
}

async function readCleanupRecord(env: Env, filename: string): Promise<CleanupRecord | null> {
  return env.UPLOADS.get<CleanupRecord>(getCleanupKey(filename), { type: "json" });
}

async function writeCleanupRecord(env: Env, record: CleanupRecord): Promise<void> {
  await env.UPLOADS.put(record.sessionKey, JSON.stringify(record));
}

async function deleteSession(env: Env, filename: string): Promise<void> {
  await env.UPLOADS.delete(getSessionKey(filename));
}

async function deleteCleanupRecord(env: Env, filename: string): Promise<void> {
  await env.UPLOADS.delete(getCleanupKey(filename));
}

async function markForCleanup(env: Env, filename: string, deleteAt: Date): Promise<void> {
  const existing = await readCleanupRecord(env, filename);
  if (existing && new Date(existing.deleteAt).getTime() <= deleteAt.getTime()) {
    return;
  }
  await writeCleanupRecord(env, {
    key: filename,
    sessionKey: getCleanupKey(filename),
    deleteAt: deleteAt.toISOString(),
  });
}

function assertFilename(filename: string | null): string {
  if (!filename) {
    throw new Error("Missing filename.");
  }
  return filename;
}

async function handleInitUpload(request: Request, env: Env, aws: AwsClient): Promise<Response> {
  const body = (await request.json()) as InitUploadRequest;
  const filename = body.filename?.trim();
  const partsCount = body.partsCount;
  const chunkSize = body.chunkSize || CHUNK_SIZE;
  const maxReads = body.maxReads;
  const expiresInHours = body.expiresInHours;
  const contentType = body.contentType ?? "file";

  if (!filename) {
    return error("filename is required.");
  }

  if (!Number.isInteger(partsCount) || partsCount < 1) {
    return error("partsCount must be a positive integer.");
  }

  const policyError = validateReadPolicy(env, maxReads, expiresInHours);
  if (policyError) {
    return error(policyError);
  }

  const query = new URLSearchParams({ uploads: "" });
  const response = await assertOk(
    await signedFetch(aws, getObjectUrl(env, filename, query), {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "x-amz-meta-chunk-size": String(chunkSize),
        "x-amz-meta-encrypted-chunk-size": String(chunkSize + GCM_TAG_BYTES),
      },
    }),
  );
  const xml = await response.text();
  const uploadId = extractXmlTag(xml, "UploadId") ?? "";
  const session: UploadSessionRecord = {
    uploadId,
    key: filename,
    totalParts: partsCount,
    chunkSize,
    encryptedChunkSize: chunkSize + GCM_TAG_BYTES,
    remainingReads: maxReads,
    expiresAt: addHours(now(), expiresInHours).toISOString(),
    createdAt: new Date().toISOString(),
    status: "initiated",
    contentType,
  };

  if (!session.uploadId) {
    return error("Failed to initialize multipart upload.", 500);
  }

  await writeSession(env, session);
  const payload: InitUploadResponse = { uploadId: session.uploadId, key: filename };
  return json(payload, 201);
}

async function handlePresignedUrls(request: Request, env: Env, aws: AwsClient): Promise<Response> {
  const body = (await request.json()) as PresignedUrlsRequest;
  const filename = body.filename?.trim();
  const uploadId = body.uploadId?.trim();
  const partsCount = body.partsCount;

  if (!filename || !uploadId || !Number.isInteger(partsCount) || partsCount < 1) {
    return error("filename, uploadId and partsCount are required.");
  }

  const session = await readSession(env, filename);
  if (!session || session.uploadId !== uploadId) {
    return error("Upload session not found.", 404);
  }

  const urls = await Promise.all(
    Array.from({ length: partsCount }, async (_, index) => {
      const partNumber = index + 1;
      const query = new URLSearchParams({
        partNumber: String(partNumber),
        uploadId,
        "X-Amz-Expires": String(PRESIGNED_URL_EXPIRY_SECONDS),
      });
      const url = await signUrl(aws, getObjectUrl(env, filename, query), {
        method: "PUT",
      });

      return { partNumber, url };
    }),
  );

  const payload: PresignedUrlsResponse = { urls };
  return json(payload);
}

async function handleCompleteUpload(request: Request, env: Env, aws: AwsClient): Promise<Response> {
  const body = (await request.json()) as CompleteUploadRequest;
  const filename = body.filename?.trim();
  const uploadId = body.uploadId?.trim();
  const parts = body.parts;

  if (!filename || !uploadId || !Array.isArray(parts) || parts.length === 0) {
    return error("filename, uploadId and parts are required.");
  }

  const session = await readSession(env, filename);
  if (!session || session.uploadId !== uploadId) {
    return error("Upload session not found.", 404);
  }

  const sortedParts = sortCompletedParts(parts);
  const bodyXml = [
    "<CompleteMultipartUpload>",
    ...sortedParts.map(
      (part) =>
        `<Part><PartNumber>${part.PartNumber}</PartNumber><ETag>${escapeXml(part.ETag)}</ETag></Part>`,
    ),
    "</CompleteMultipartUpload>",
  ].join("");

  const query = new URLSearchParams({ uploadId });
  await assertOk(
    await signedFetch(aws, getObjectUrl(env, filename, query), {
      method: "POST",
      headers: {
        "content-type": "application/xml",
      },
      body: bodyXml,
    }),
  );
  await writeSession(env, { ...session, status: "completed", contentType: session.contentType });

  return json({ success: true, key: filename });
}

async function headObject(aws: AwsClient, env: Env, filename: string): Promise<Response> {
  return signedFetch(aws, getObjectUrl(env, filename), {
    method: "HEAD",
  });
}

async function deleteObject(aws: AwsClient, env: Env, filename: string): Promise<void> {
  const response = await signedFetch(aws, getObjectUrl(env, filename), {
    method: "DELETE",
  });

  if (!response.ok && response.status !== 404) {
    throw new Error(await readXmlError(response));
  }
}

async function resolveFileAvailability(env: Env, aws: AwsClient, filename: string): Promise<{
  session: UploadSessionRecord | null;
  headResponse: Response | null;
}> {
  const session = await readSession(env, filename);
  const objectHead = await headObject(aws, env, filename);
  const objectExists = objectHead.ok;

  // Orphan: session missing but R2 object exists → immediate cleanup
  if (!session && objectExists) {
    await markForCleanup(env, filename, now());
    return { session: null, headResponse: objectHead };
  }

  // Orphan: session exists but R2 object missing → immediate cleanup
  if (session && !objectExists) {
    await deleteSession(env, filename);
    await markForCleanup(env, filename, now());
    return { session: null, headResponse: objectHead };
  }

  // Session is expired by time → immediate cleanup
  if (session && isExpired(session.expiresAt)) {
    await deleteSession(env, filename);
    await markForCleanup(env, filename, now());
    return { session: null, headResponse: objectHead.ok ? objectHead : null };
  }

  // Reads exhausted: handleDownloadMetadata already scheduled cleanup;
  // just delete the session so subsequent lookups return 404 immediately.
  if (session && session.remainingReads <= 0) {
    await deleteSession(env, filename);
    return { session: null, headResponse: objectHead.ok ? objectHead : null };
  }

  return { session, headResponse: objectHead.ok ? objectHead : null };
}

async function handleDownloadStatus(url: URL, env: Env, aws: AwsClient): Promise<Response> {
  const filename = assertFilename(url.searchParams.get("filename"));
  const { session } = await resolveFileAvailability(env, aws, filename);

  const payload: DownloadStatusResponse = session
    ? {
        exists: true,
        remainingReads: session.remainingReads,
        expiresAt: session.expiresAt,
        lastReadWarning: session.remainingReads === 1,
      }
    : {
        exists: false,
        remainingReads: 0,
        expiresAt: null,
        lastReadWarning: false,
      };

  return json(payload, session ? 200 : 404);
}

async function handleUploadPolicy(env: Env): Promise<Response> {
  const payload: UploadPolicyResponse = {
    minExpiryHours: MIN_EXPIRY_HOURS,
    maxExpiryHours: getMaxExpiryHours(env),
    maxReadsUpperBound: MAX_READS_UPPER_BOUND,
    defaultExpiryHours: Math.min(24, getMaxExpiryHours(env)),
  };

  return json(payload);
}

async function handleDownloadMetadata(url: URL, env: Env, aws: AwsClient): Promise<Response> {
  const filename = assertFilename(url.searchParams.get("filename"));
  const { session, headResponse } = await resolveFileAvailability(env, aws, filename);
  if (!session || !headResponse) {
    return error("Download metadata not found.", 404);
  }

  const remainingReads = session.remainingReads - 1;
  const lastReadIssued = remainingReads === 0;
  const nextExpiry = lastReadIssued ? addSeconds(now(), PRESIGNED_URL_EXPIRY_SECONDS).toISOString() : session.expiresAt;
  const updatedSession: UploadSessionRecord = {
    ...session,
    remainingReads,
    expiresAt: nextExpiry,
  };
  await writeSession(env, updatedSession);

  if (lastReadIssued) {
    await markForCleanup(env, filename, new Date(nextExpiry));
  }

  const downloadQuery = new URLSearchParams({
    "X-Amz-Expires": String(PRESIGNED_URL_EXPIRY_SECONDS),
  });
  const downloadUrl = await signUrl(aws, getObjectUrl(env, filename, downloadQuery), {
    method: "GET",
  });

  const payload: DownloadMetadataResponse = {
    key: filename,
    size: Number(headResponse.headers.get("content-length") ?? 0),
    chunkSize: session.chunkSize,
    encryptedChunkSize: session.encryptedChunkSize,
    downloadUrl,
    remainingReads,
    expiresAt: nextExpiry,
    lastReadIssued,
    contentType: session.contentType,
  };

  return json(payload);
}

async function listAllKeys(env: Env, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;

  do {
    const result = await env.UPLOADS.list({ prefix, cursor });
    keys.push(...result.keys.map((item) => item.name));
    cursor = result.list_complete ? undefined : result.cursor;
  } while (cursor);

  return keys;
}

export async function runCleanup(env: Env, aws: AwsClient): Promise<void> {
  const current = now();
  const sessionKeys = await listAllKeys(env, "upload:");

  for (const sessionKey of sessionKeys) {
    try {
      const filename = sessionKey.replace(/^upload:/u, "");
      const session = await readSession(env, filename);
      if (!session) {
        // Stale key — remove it
        await env.UPLOADS.delete(sessionKey);
        continue;
      }

      if (!isExpired(session.expiresAt, current)) {
        continue;
      }

      await deleteObject(aws, env, filename);
      await deleteSession(env, filename);
      await deleteCleanupRecord(env, filename);
    } catch {
      // Continue to next key even if this one fails
    }
  }

  const cleanupKeys = await listAllKeys(env, "cleanup:");
  for (const cleanupKey of cleanupKeys) {
    try {
      const filename = cleanupKey.replace(/^cleanup:/u, "");
      const record = await readCleanupRecord(env, filename);
      if (!record || !isExpired(record.deleteAt, current)) {
        continue;
      }

      await deleteObject(aws, env, filename);
      await deleteSession(env, filename);
      await deleteCleanupRecord(env, filename);
    } catch {
      // Continue to next key even if this one fails
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    try {
      ensureConfig(env);
      const aws = getAwsClient(env);

      if (url.pathname === "/api/upload/init" && request.method === "POST") {
        return await handleInitUpload(request, env, aws);
      }

      if (url.pathname === "/api/upload/urls" && request.method === "POST") {
        return await handlePresignedUrls(request, env, aws);
      }

      if (url.pathname === "/api/upload/complete" && request.method === "POST") {
        return await handleCompleteUpload(request, env, aws);
      }

      if (url.pathname === "/api/download/metadata" && request.method === "GET") {
        return await handleDownloadMetadata(url, env, aws);
      }

      if (url.pathname === "/api/download/status" && request.method === "GET") {
        return await handleDownloadStatus(url, env, aws);
      }

      if (url.pathname === "/api/upload/policy" && request.method === "GET") {
        return await handleUploadPolicy(env);
      }

      return env.ASSETS.fetch(request);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Internal server error";
      return error(message, 500);
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, context: ExecutionContextLike): Promise<void> {
    ensureConfig(env);
    const aws = getAwsClient(env);
    context.waitUntil(runCleanup(env, aws));
  },
};
