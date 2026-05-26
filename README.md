# neoShare

End-to-end encrypted file & text sharing — client-side AES-256-GCM encryption, R2 multipart uploads via presigned URLs, KV-backed session lifecycle, and a clean single-page UI.

**No decryption keys ever touch the server.** The Worker sees only opaque encrypted blobs.

## Features

- **Dual content modes** — share files *or* plain text. A toggle on the upload page switches between drag-and-drop file upload and a text input area. The content type is persisted in KV so the download page knows how to render.
- **File mode** — encrypted multipart upload to R2 with configurable read count & expiry. The recipient downloads and saves a decrypted file locally (File System Access API with `Blob` fallback).
- **Text mode** — same E2EE pipeline, but the recipient sees the decrypted text rendered inline in the browser with a one-click **Copy** button.
- **Browser-native Web Crypto** — AES-256-GCM key generation, per-chunk IV derivation, and chunk-by-chunk encryption/decryption all happen in the user's browser.
- **R2 Multipart presigned PUT** — Worker issues short-lived presigned upload URLs per part. The browser uploads encrypted chunks directly to R2 with concurrency control and per-chunk retry.
- **R2 presigned GET with Range** — the download page fetches a short-lived presigned download URL, then issues ranged requests per encrypted chunk for streaming decryption.
- **Read-limited & time-limited shares** — each share has a `maxReads` count and an `expiresInHours` lifetime. The last read triggers an automatic 1-hour destruction window.
- **UI policy enforcement** — the upload page fetches server-side limits (`GET /api/upload/policy`) and clamps user inputs accordingly.
- **Scheduled cleanup** — Worker cron (every 30 min) removes expired KV records and orphaned R2 objects, keeping storage tidy.
- **Share links are self-contained** — the link carries the R2 object key in the path and the AES key + IV + original name in the URL fragment hash (`#`), which browsers never send over the network.

## Tech Stack

| Layer    | Technology                                      |
| -------- | ----------------------------------------------- |
| Frontend | TypeScript, Vite, vanilla DOM (no framework)    |
| Backend  | Cloudflare Worker (TypeScript)                  |
| Storage  | Cloudflare R2 (objects) + KV (session metadata) |
| Crypto   | `crypto.subtle` (AES-256-GCM, PBKDF2-free)      |
| Testing  | Vitest (25 tests across 3 suites)               |

## Project Structure

```
neoShare/
├── src/
│   ├── client/
│   │   ├── main.ts          # UI: upload/download modes, modals, toast, QR
│   │   ├── e2ee.ts          # Encrypt/decrypt pipeline, API client, file writers
│   │   └── styles.css       # Dark-theme stylesheet
│   ├── shared/
│   │   ├── types.ts         # TypeScript interfaces (shared between worker & client)
│   │   ├── constants.ts     # CHUNK_SIZE, GCM_TAG_BYTES, concurrency defaults
│   │   ├── chunks.ts        # IV derivation, range math, chunk helpers
│   │   └── base64.ts        # Base64 / Base64URL encoding & key import/export
│   └── worker/
│       └── index.ts         # Worker: API routes, R2 orchestration, cleanup cron
├── tests/
│   ├── chunks.spec.ts       # 5 tests: IV, chunk counts, ranges, sorting
│   ├── crypto.spec.ts       # 9 tests: AES-GCM roundtrip, Base64, text e2ee flow, share URLs
│   └── worker.spec.ts       # 11 tests: upload init, parts sort, metadata, reads, contentType
├── index.html               # SPA shell
├── wrangler.toml             # Cloudflare config (KV, R2, vars, cron)
├── vite.config.ts
├── tsconfig.json
└── package.json
```

## How It Works

### Upload (File Mode)

```
 Browser                           Worker                         R2
 ───────                           ──────                         ──
 1. User picks a file
 2. Generate AES-256 key + 12-byte IV
 3. POST /api/upload/init ──────► Create multipart upload ──────► InitiateMultipartUpload
    (maxReads, expiresInHours)     Store session in KV
 4. POST /api/upload/urls ──────► Sign PUT URLs per part ──────► Presigned URLs
 5. For each part:
      encrypt(chunk) with per-part IV
      PUT encrypted chunk ──────────────────────────────────────► UploadPart (direct to R2)
 6. POST /api/upload/complete ───► CompleteMultipartUpload ─────► Merge parts
 7. Share link = /download/<uuid>#key=...&iv=...&name=...
```

### Upload (Text Mode)

Same pipeline, except the user types text into a `<textarea>` instead of selecting a file. The text is wrapped in a `File` object and uploaded identically, with `contentType: "text"` stored in KV and `&type=text` appended to the share URL.

### Download (File Mode)

```
 Browser                           Worker                         R2
 ───────                           ──────                         ──
 1. GET /api/download/status ────► Check KV (remainingReads, expiry)
 2. User clicks "Download & Decrypt"
 3. GET /api/download/metadata ──► Decrement reads, sign GET URL ─► Presigned download URL
    (returns object size, chunkSize, presigned URL)
 4. For each chunk:
      GET Range; decrypt with per-part IV
      Stream to local file (showSaveFilePicker or Blob fallback)
```

### Download (Text Mode)

Same pipeline for fetching metadata and decrypting chunks, but instead of writing to a file, the decrypted bytes are concatenated, decoded as UTF-8, and rendered inside a `<pre>` block. A **Copy** button copies the full text to the clipboard.

## API Reference

### `GET /api/upload/policy`

Returns the server-configured limits the upload form should respect.

```json
{
  "minExpiryHours": 1,
  "maxExpiryHours": 168,
  "maxReadsUpperBound": 1000,
  "defaultExpiryHours": 24
}
```

### `POST /api/upload/init`

```json
// Request
{
  "filename": "<uuid>",
  "partsCount": 8,
  "chunkSize": 10485760,
  "maxReads": 3,
  "expiresInHours": 24,
  "contentType": "text"
}
// Response 201
{ "uploadId": "...", "key": "<uuid>" }
```

`contentType` is optional and defaults to `"file"`.

### `POST /api/upload/urls`

```json
// Request
{ "filename": "<uuid>", "uploadId": "...", "partsCount": 8 }
// Response
{ "urls": [{ "partNumber": 1, "url": "https://..." }, ...] }
```

### `POST /api/upload/complete`

```json
// Request — parts must be sorted by PartNumber ascending
{ "filename": "<uuid>", "uploadId": "...", "parts": [{ "PartNumber": 1, "ETag": "\"...\"" }, ...] }
// Response
{ "success": true, "key": "<uuid>" }
```

### `GET /api/download/status?filename=<uuid>`

```json
// Response 200 (file exists)
{ "exists": true, "remainingReads": 3, "expiresAt": "2026-05-27T...", "lastReadWarning": false }
// Response 404 (file gone or expired)
{ "exists": false, "remainingReads": 0, "expiresAt": null, "lastReadWarning": false }
```

### `GET /api/download/metadata?filename=<uuid>`

Each call decrements `remainingReads`. On the last read, `expiresAt` is shortened to `now + 1 hour` and a cleanup record is scheduled.

```json
{
  "key": "<uuid>",
  "size": 31457280,
  "chunkSize": 10485760,
  "encryptedChunkSize": 10485776,
  "downloadUrl": "https://<bucket>.r2.cloudflarestorage.com/...",
  "remainingReads": 2,
  "expiresAt": "2026-05-27T...",
  "lastReadIssued": false,
  "contentType": "text"
}
```

## Share Link Format

```
https://your-domain.com/download/<fileKey>#key=<base64url>&iv=<base64url>&name=<base64url>[&type=text]
```

| Fragment param | Description                                  |
| -------------- | -------------------------------------------- |
| `key`          | Raw AES-256 key, Base64URL-encoded           |
| `iv`           | 12-byte base IV, Base64URL-encoded           |
| `name`         | Original filename, Base64URL-encoded         |
| `type`         | `text` for text shares; omitted for files    |

The Worker never sees the fragment — encryption material stays entirely on the client.

## Lifecycle & Cleanup

```
[ Upload ] → session in KV (status: initiated)
[ Complete ] → session updated (status: completed)
[ Each GET /api/download/metadata ] → remainingReads -= 1
[ Last read ] → expiresAt = now + 1 hour; cleanup record created
[ Cron every 30 min ] → delete expired R2 objects + stale KV entries
```

Cleanup handles three scenarios:

1. **Time-expired** — session `expiresAt` is in the past.
2. **Last-read window** — cleanup record with `deleteAt` in the past.
3. **Orphan recovery** — KV record exists but R2 object is missing (or vice versa).

## Local Development

### 1. Install

```bash
npm install
```

### 2. Configure Cloudflare Resources

Create the following in your Cloudflare dashboard:

- An **R2 bucket**
- A **KV namespace**
- R2 **S3 API tokens** (Access Key ID + Secret Access Key)

Update `wrangler.toml`:

- `[[kv_namespaces]].id` and `preview_id`
- `[vars].BUCKET_NAME`
- `[vars].R2_ACCOUNT_ID`
- `[vars].MAX_EXPIRY_HOURS` (optional, defaults to 168)

Set secrets:

```bash
npx wrangler secret put R2_ACCESS_KEY_ID
npx wrangler secret put R2_SECRET_ACCESS_KEY
```

### 3. R2 CORS

Configure CORS on your R2 bucket (tighten origins for production):

```json
[
  {
    "AllowedOrigins": ["*"],
    "AllowedMethods": ["PUT", "GET", "HEAD", "OPTIONS"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag", "Content-Length", "Content-Range"],
    "MaxAgeSeconds": 3000
  }
]
```

### 4. Run

```bash
npm run dev          # Vite dev server + wrangler dev
npm run check        # TypeScript type checking
npm run test         # Vitest (25 tests)
npm run build        # Production build
npm run deploy       # Build + wrangler deploy
```

## Testing

```
✓ tests/chunks.spec.ts   (5 tests)  — IV derivation, chunk counts, encrypted ranges, sorting
✓ tests/crypto.spec.ts   (9 tests)  — AES-GCM roundtrip, Base64 encode/decode, text e2ee pipeline, share URL params
✓ tests/worker.spec.ts   (11 tests) — upload init, parts sort, download metadata, read exhaustion, contentType, cleanup
```

Key coverage:

- `contentType` defaults to `"file"` and is stored/returned correctly through the full upload→download lifecycle
- Text mode E2EE roundtrip through the chunk pipeline (encrypt → decrypt → concatenate → decode)
- Multi-byte Unicode (Chinese, Arabic, Cyrillic, emoji)
- Share URL hash excludes `type` for files, includes `&type=text` for text
- Worker resolves inconsistent KV/R2 states (orphan cleanup)

## Security

- **Deploy over HTTPS only.**
- Never hardcode R2 credentials — use `wrangler secret`.
- Restrict CORS `AllowedOrigins` to your production domain.
- Share links contain decryption keys in the fragment — treat them as secrets. Anyone with the link can decrypt.
- The Worker never logs or persists fragment data; fragments are not sent in HTTP requests.

## Known Limitations

- File download fallback (when File System Access API is unavailable) buffers the entire file in memory as a Blob — not suitable for very large files.
- No upload pause/resume or progress persistence.
- No server-side access control beyond the share link's obscurity.
- Single-region R2 — no cross-region replication.
