import { beforeEach, describe, expect, it, vi } from "vitest";
import worker, { runCleanup } from "../src/worker/index";

const { awsFetchMock, awsSignMock, assetsFetchMock } = vi.hoisted(() => ({
  awsFetchMock: vi.fn(),
  awsSignMock: vi.fn(),
  assetsFetchMock: vi.fn(async () => new Response("asset")),
}));

vi.mock("aws4fetch", async () => {
  class AwsClient {
    fetch = awsFetchMock;
    sign = awsSignMock;
  }
  return { AwsClient };
});

function createEnv() {
  const store = new Map<string, string>();
  return {
    ASSETS: {
      fetch: assetsFetchMock,
    },
    UPLOADS: {
      async get(key: string) {
        const value = store.get(key);
        return value ? JSON.parse(value) : null;
      },
      async put(key: string, value: string) {
        store.set(key, value);
      },
      async delete(key: string) {
        store.delete(key);
      },
      async list({ prefix, cursor }: { prefix?: string; cursor?: string }) {
        const names = [...store.keys()].filter((name) => !prefix || name.startsWith(prefix));
        const start = cursor ? Number(cursor) : 0;
        const page = names.slice(start, start + 1000);
        const nextCursor = start + page.length;
        return {
          keys: page.map((name) => ({ name })),
          list_complete: nextCursor >= names.length,
          cursor: String(nextCursor),
        };
      },
    },
    BUCKET_NAME: "bucket",
    R2_ACCOUNT_ID: "account",
    R2_ACCESS_KEY_ID: "key",
    R2_SECRET_ACCESS_KEY: "secret",
  };
}

describe("worker upload flow", () => {
  beforeEach(() => {
    awsFetchMock.mockReset();
    awsSignMock.mockReset();
    assetsFetchMock.mockClear();
  });

  it("creates upload session and stores metadata in KV", async () => {
    awsFetchMock.mockResolvedValueOnce(
      new Response("<InitiateMultipartUploadResult><UploadId>upload-1</UploadId></InitiateMultipartUploadResult>", {
        status: 200,
      }),
    );
    const env = createEnv();
    const request = new Request("https://example.com/api/upload/init", {
      method: "POST",
      body: JSON.stringify({ filename: "file-1", partsCount: 2, chunkSize: 1024, maxReads: 3, expiresInHours: 24 }),
    });

    const response = await worker.fetch(request, env as never);
    const data = await response.json() as { uploadId: string };

    expect(response.status).toBe(201);
    expect(data.uploadId).toBe("upload-1");
    expect(await env.UPLOADS.get("upload:file-1")).toMatchObject({
      uploadId: "upload-1",
      totalParts: 2,
      remainingReads: 3,
    });
    const [, init] = awsFetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>)["x-amz-meta-original-name"]).toBeUndefined();
  });

  it("sorts parts before complete multipart upload", async () => {
    const env = createEnv();
    await env.UPLOADS.put("upload:file-2", JSON.stringify({
      uploadId: "upload-2",
      key: "file-2",
      totalParts: 3,
      chunkSize: 1024,
      encryptedChunkSize: 1040,
      createdAt: new Date().toISOString(),
      status: "initiated",
    }));

    awsFetchMock.mockResolvedValueOnce(new Response("<CompleteMultipartUploadResult />", { status: 200 }));

    const request = new Request("https://example.com/api/upload/complete", {
      method: "POST",
      body: JSON.stringify({
        filename: "file-2",
        uploadId: "upload-2",
        parts: [
          { PartNumber: 3, ETag: '"c"' },
          { PartNumber: 1, ETag: '"a"' },
          { PartNumber: 2, ETag: '"b"' },
        ],
      }),
    });

    const response = await worker.fetch(request, env as never);
    expect(response.status).toBe(200);
    expect(awsFetchMock).toHaveBeenCalledTimes(1);
    const [, init] = awsFetchMock.mock.calls[0] as [string, RequestInit];
    const body = String(init.body);
    expect(body.indexOf("<PartNumber>1</PartNumber>")).toBeLessThan(body.indexOf("<PartNumber>2</PartNumber>"));
    expect(body.indexOf("<PartNumber>2</PartNumber>")).toBeLessThan(body.indexOf("<PartNumber>3</PartNumber>"));
  });

  it("returns metadata using HEAD object size", async () => {
    const env = createEnv();
    await env.UPLOADS.put("upload:file-3", JSON.stringify({
      uploadId: "upload-3",
      key: "file-3",
      totalParts: 1,
      chunkSize: 1024,
      encryptedChunkSize: 1040,
      remainingReads: 1,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      createdAt: new Date().toISOString(),
      status: "completed",
    }));

    awsFetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 200,
        headers: {
          "content-length": "777",
        },
      }),
    );
    awsSignMock.mockResolvedValueOnce({ url: "https://signed.example/object" });
    const response = await worker.fetch(new Request("https://example.com/api/download/metadata?filename=file-3"), env as never);
    const data = await response.json() as { size: number; encryptedChunkSize: number; downloadUrl: string; remainingReads: number; lastReadIssued: boolean };

    expect(response.status).toBe(200);
    expect(data.size).toBe(777);
    expect(data.encryptedChunkSize).toBe(1040);
    expect(data.downloadUrl).toBe("https://signed.example/object");
    expect(data.remainingReads).toBe(0);
    expect(data.lastReadIssued).toBe(true);
  });

  it("returns 404 when remaining reads are exhausted", async () => {
    const env = createEnv();
    await env.UPLOADS.put("upload:file-4", JSON.stringify({
      uploadId: "upload-4",
      key: "file-4",
      totalParts: 1,
      chunkSize: 1024,
      encryptedChunkSize: 1040,
      remainingReads: 0,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      createdAt: new Date().toISOString(),
      status: "completed",
    }));

    awsFetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 200,
        headers: { "content-length": "777" },
      }),
    );

    const response = await worker.fetch(new Request("https://example.com/api/download/status?filename=file-4"), env as never);
    expect(response.status).toBe(404);
  });

  it("scheduled cleanup removes expired session and object", async () => {
    const env = createEnv();
    await env.UPLOADS.put("upload:file-5", JSON.stringify({
      uploadId: "upload-5",
      key: "file-5",
      totalParts: 1,
      chunkSize: 1024,
      encryptedChunkSize: 1040,
      remainingReads: 1,
      expiresAt: new Date(Date.now() - 60 * 1000).toISOString(),
      createdAt: new Date().toISOString(),
      status: "completed",
    }));

    awsFetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));

    await runCleanup(env as never, { fetch: awsFetchMock } as never);

    expect(await env.UPLOADS.get("upload:file-5")).toBeNull();
    expect(awsFetchMock).toHaveBeenCalledTimes(1);
  });

  it("download metadata marks inconsistent object for cleanup and behaves as missing", async () => {
    const env = createEnv();
    await env.UPLOADS.put("upload:file-6", JSON.stringify({
      uploadId: "upload-6",
      key: "file-6",
      totalParts: 1,
      chunkSize: 1024,
      encryptedChunkSize: 1040,
      remainingReads: 2,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      createdAt: new Date().toISOString(),
      status: "completed",
    }));

    awsFetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));

    const response = await worker.fetch(new Request("https://example.com/api/download/metadata?filename=file-6"), env as never);

    expect(response.status).toBe(404);
    expect(await env.UPLOADS.get("cleanup:file-6")).toMatchObject({ key: "file-6" });
  });

  it("defaults contentType to file when not provided in init", async () => {
    awsFetchMock.mockResolvedValueOnce(
      new Response("<InitiateMultipartUploadResult><UploadId>upload-ct-1</UploadId></InitiateMultipartUploadResult>", {
        status: 200,
      }),
    );
    const env = createEnv();
    const request = new Request("https://example.com/api/upload/init", {
      method: "POST",
      body: JSON.stringify({ filename: "file-ct-default", partsCount: 1, chunkSize: 1024, maxReads: 1, expiresInHours: 24 }),
    });

    const response = await worker.fetch(request, env as never);
    expect(response.status).toBe(201);
    const stored = await env.UPLOADS.get("upload:file-ct-default");
    expect(stored).toMatchObject({ contentType: "file" });
  });

  it("stores contentType text when explicitly set in init", async () => {
    awsFetchMock.mockResolvedValueOnce(
      new Response("<InitiateMultipartUploadResult><UploadId>upload-ct-2</UploadId></InitiateMultipartUploadResult>", {
        status: 200,
      }),
    );
    const env = createEnv();
    const request = new Request("https://example.com/api/upload/init", {
      method: "POST",
      body: JSON.stringify({ filename: "file-ct-text", partsCount: 1, chunkSize: 1024, maxReads: 1, expiresInHours: 24, contentType: "text" }),
    });

    const response = await worker.fetch(request, env as never);
    expect(response.status).toBe(201);
    const stored = await env.UPLOADS.get("upload:file-ct-text");
    expect(stored).toMatchObject({ contentType: "text" });
  });

  it("returns contentType in download metadata response", async () => {
    const env = createEnv();
    await env.UPLOADS.put("upload:file-ct-meta", JSON.stringify({
      uploadId: "upload-ct-3",
      key: "file-ct-meta",
      totalParts: 1,
      chunkSize: 1024,
      encryptedChunkSize: 1040,
      remainingReads: 1,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      createdAt: new Date().toISOString(),
      status: "completed",
      contentType: "text",
    }));

    awsFetchMock.mockResolvedValueOnce(
      new Response(null, { status: 200, headers: { "content-length": "555" } }),
    );
    awsSignMock.mockResolvedValueOnce({ url: "https://signed.example/text-object" });

    const response = await worker.fetch(new Request("https://example.com/api/download/metadata?filename=file-ct-meta"), env as never);
    const data = await response.json() as { contentType: string; size: number };

    expect(response.status).toBe(200);
    expect(data.contentType).toBe("text");
    expect(data.size).toBe(555);
  });

  it("preserves contentType after completing upload", async () => {
    const env = createEnv();
    await env.UPLOADS.put("upload:file-ct-complete", JSON.stringify({
      uploadId: "upload-ct-4",
      key: "file-ct-complete",
      totalParts: 1,
      chunkSize: 1024,
      encryptedChunkSize: 1040,
      remainingReads: 1,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      createdAt: new Date().toISOString(),
      status: "initiated",
      contentType: "text",
    }));

    awsFetchMock.mockResolvedValueOnce(new Response("<CompleteMultipartUploadResult />", { status: 200 }));

    const request = new Request("https://example.com/api/upload/complete", {
      method: "POST",
      body: JSON.stringify({
        filename: "file-ct-complete",
        uploadId: "upload-ct-4",
        parts: [{ PartNumber: 1, ETag: '"etag"' }],
      }),
    });

    const response = await worker.fetch(request, env as never);
    expect(response.status).toBe(200);
    const stored = await env.UPLOADS.get("upload:file-ct-complete");
    expect(stored).toMatchObject({ status: "completed", contentType: "text" });
  });

  it("scheduled handler delegates cleanup via waitUntil", async () => {
    const env = createEnv();
    await env.UPLOADS.put("upload:file-7", JSON.stringify({
      uploadId: "upload-7",
      key: "file-7",
      totalParts: 1,
      chunkSize: 1024,
      encryptedChunkSize: 1040,
      remainingReads: 1,
      expiresAt: new Date(Date.now() - 60 * 1000).toISOString(),
      createdAt: new Date().toISOString(),
      status: "completed",
    }));

    awsFetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const waitUntil = vi.fn(async (promise: Promise<unknown>) => promise);

    await worker.scheduled?.({ cron: "*/30 * * * *", noRetry() {} }, env as never, { waitUntil } as never);

    expect(waitUntil).toHaveBeenCalledTimes(1);
    await Promise.resolve(waitUntil.mock.calls[0][0]);
    expect(await env.UPLOADS.get("upload:file-7")).toBeNull();
  });
});
