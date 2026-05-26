import { describe, expect, it } from "vitest";
import {
  deriveChunkIv,
  formatRangeHeader,
  getChunkCount,
  getEncryptedRangeForPart,
  sortCompletedParts,
} from "../src/shared/chunks";
import { CHUNK_SIZE, GCM_TAG_BYTES } from "../src/shared/constants";

describe("chunk helpers", () => {
  it("derives a stable IV using part number in big-endian", () => {
    const baseIv = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 0, 0, 0, 0]);
    const iv = deriveChunkIv(baseIv, 7);
    expect(Array.from(iv)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 0, 0, 0, 7]);
  });

  it("calculates chunk count for non-aligned file size", () => {
    expect(getChunkCount(CHUNK_SIZE * 2 + 123)).toBe(3);
  });

  it("computes correct ranges including auth tag expansion", () => {
    const encryptedObjectSize = CHUNK_SIZE * 2 + GCM_TAG_BYTES * 2 + 100;
    expect(getEncryptedRangeForPart(1, encryptedObjectSize)).toEqual({
      start: 0,
      end: CHUNK_SIZE + GCM_TAG_BYTES - 1,
    });
    expect(getEncryptedRangeForPart(3, encryptedObjectSize)).toEqual({
      start: (CHUNK_SIZE + GCM_TAG_BYTES) * 2,
      end: encryptedObjectSize - 1,
    });
  });

  it("sorts completed parts before complete request", () => {
    expect(
      sortCompletedParts([
        { PartNumber: 3, ETag: '"c"' },
        { PartNumber: 1, ETag: '"a"' },
        { PartNumber: 2, ETag: '"b"' },
      ]),
    ).toEqual([
      { PartNumber: 1, ETag: '"a"' },
      { PartNumber: 2, ETag: '"b"' },
      { PartNumber: 3, ETag: '"c"' },
    ]);
  });

  it("formats byte ranges for HTTP requests", () => {
    expect(formatRangeHeader(0, 15)).toBe("bytes=0-15");
  });
});
