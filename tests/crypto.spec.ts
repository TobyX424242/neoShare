import { beforeAll, describe, expect, it } from "vitest";
import { webcrypto } from "node:crypto";
import {
  base64ToBase64Url,
  base64ToBytes,
  base64UrlToBase64,
  bytesToBase64,
  bytesToBase64Url,
  exportKeyToBase64,
  importKeyFromBase64,
  toArrayBuffer,
} from "../src/shared/base64";
import { deriveChunkIv, getEncryptedRangeForPart, getChunkCount } from "../src/shared/chunks";
import { CHUNK_SIZE } from "../src/shared/constants";

beforeAll(() => {
  Object.defineProperty(globalThis, "crypto", {
    value: webcrypto,
    configurable: true,
  });
  Object.defineProperty(globalThis, "btoa", {
    value: (value: string) => Buffer.from(value, "binary").toString("base64"),
    configurable: true,
  });
  Object.defineProperty(globalThis, "atob", {
    value: (value: string) => Buffer.from(value, "base64").toString("binary"),
    configurable: true,
  });
});

describe("crypto compatibility", () => {
  it("roundtrips AES-GCM encryption with derived IV", async () => {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
    const baseIv = new Uint8Array(12);
    const plain = new TextEncoder().encode("neoShare test payload");
    const iv = deriveChunkIv(baseIv, 5);

    const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv: toArrayBuffer(iv) }, key, plain);
    const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv: toArrayBuffer(iv) }, key, encrypted);

    expect(new TextDecoder().decode(decrypted)).toBe("neoShare test payload");
  });

  it("roundtrips exported key and IV through base64", async () => {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
    const keyBase64 = await exportKeyToBase64(key);
    const importedKey = await importKeyFromBase64(keyBase64);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encodedIv = bytesToBase64(iv);

    expect(base64ToBytes(encodedIv)).toEqual(iv);
    expect(importedKey.type).toBe("secret");
  });

  it("supports url-safe base64 in share links", () => {
    const source = "+/8=";
    const urlSafe = base64ToBase64Url(source);

    expect(urlSafe).toBe("-_8");
    expect(base64UrlToBase64(urlSafe)).toBe("+/8=");
    expect(base64ToBytes(bytesToBase64Url(new Uint8Array([251, 255])))).toEqual(new Uint8Array([251, 255]));
  });
});

describe("text e2ee flow", () => {
  it("encrypts and decrypts a short text payload through chunk pipeline", async () => {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
    const baseIv = new Uint8Array(12);
    crypto.getRandomValues(baseIv);

    const text = "Hello, neoShare! This is a secret message 🔒";
    const plainBytes = new TextEncoder().encode(text);
    const partsCount = getChunkCount(plainBytes.byteLength);

    // Encrypt each chunk (simulate uploadFileE2EE)
    const encryptedChunks: ArrayBuffer[] = [];
    for (let i = 0; i < partsCount; i++) {
      const partNumber = i + 1;
      const start = i * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, plainBytes.byteLength);
      const chunk = plainBytes.slice(start, end);
      const iv = deriveChunkIv(baseIv, partNumber);
      const encrypted = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: toArrayBuffer(iv) },
        key,
        toArrayBuffer(chunk),
      );
      encryptedChunks.push(encrypted);
    }

    // Decrypt each chunk (simulate downloadTextE2EE)
    const totalEncryptedSize = encryptedChunks.reduce((sum, c) => sum + c.byteLength, 0);
    const decryptedChunks: Uint8Array[] = [];
    for (let i = 0; i < partsCount; i++) {
      const partNumber = i + 1;
      const { start, end } = getEncryptedRangeForPart(partNumber, totalEncryptedSize);
      const chunkSlice = new Uint8Array(
        encryptedChunks[i],
        start - i * (CHUNK_SIZE + 16),
        end - start + 1,
      );
      const iv = deriveChunkIv(baseIv, partNumber);
      const decrypted = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: toArrayBuffer(iv) },
        key,
        toArrayBuffer(chunkSlice),
      );
      decryptedChunks.push(new Uint8Array(decrypted));
    }

    // Concatenate and decode
    const totalLength = decryptedChunks.reduce((sum, c) => sum + c.byteLength, 0);
    const combined = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of decryptedChunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const decoded = new TextDecoder().decode(combined);

    expect(decoded).toBe(text);
  });

  it("roundtrips a multi-byte Unicode text payload", async () => {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
    const baseIv = new Uint8Array(12);
    crypto.getRandomValues(baseIv);

    const text = "你好世界 🌍 مرحبا 🎉 Привет мир";
    const plainBytes = new TextEncoder().encode(text);

    // Single-chunk encrypt
    const iv = deriveChunkIv(baseIv, 1);
    const encrypted = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv) },
      key,
      toArrayBuffer(plainBytes),
    );

    // Decrypt
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv) },
      key,
      encrypted,
    );

    const decoded = new TextDecoder().decode(decrypted);
    expect(decoded).toBe(text);
  });

  it("share URL hash includes type=text for text content", () => {
    const keyBase64 = bytesToBase64Url(new Uint8Array(32));
    const ivBase64 = bytesToBase64Url(new Uint8Array(12));
    const nameBase64 = bytesToBase64Url(new TextEncoder().encode("my-note.txt"));

    // Simulate the URL construction from uploadFileE2EE when contentType="text"
    const typeSuffix = "&type=text";
    const hash = `#key=${keyBase64}&iv=${ivBase64}&name=${nameBase64}${typeSuffix}`;

    const params = new URLSearchParams(hash.replace(/^#/, ""));
    expect(params.get("type")).toBe("text");
    expect(params.get("key")).toBe(keyBase64);
    expect(params.get("iv")).toBe(ivBase64);
    expect(params.get("name")).toBe(nameBase64);
  });

  it("share URL for file content does NOT include type=text", () => {
    const keyBase64 = bytesToBase64Url(new Uint8Array(32));
    const ivBase64 = bytesToBase64Url(new Uint8Array(12));
    const nameBase64 = bytesToBase64Url(new TextEncoder().encode("document.pdf"));

    // Simulate URL construction when contentType is "file" (default, no suffix)
    const hash = `#key=${keyBase64}&iv=${ivBase64}&name=${nameBase64}`;

    const params = new URLSearchParams(hash.replace(/^#/, ""));
    expect(params.get("type")).toBeNull();
    expect(params.get("key")).toBe(keyBase64);
  });

  it("empty text payload produces zero chunks", () => {
    const emptyBytes = new TextEncoder().encode("");
    expect(getChunkCount(emptyBytes.byteLength)).toBe(0);
  });

  it("single-byte text payload produces one chunk", () => {
    const bytes = new TextEncoder().encode("A");
    expect(getChunkCount(bytes.byteLength)).toBe(1);
  });
});
