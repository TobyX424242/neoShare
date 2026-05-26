export type ContentType = "file" | "text";

export interface UploadSessionRecord {
  uploadId: string;
  key: string;
  totalParts: number;
  chunkSize: number;
  encryptedChunkSize: number;
  remainingReads: number;
  expiresAt: string;
  createdAt: string;
  status: "initiated" | "completed" | "aborted";
  contentType: ContentType;
}

export interface CleanupRecord {
  key: string;
  sessionKey: string;
  deleteAt: string;
}

export interface InitUploadRequest {
  filename: string;
  partsCount: number;
  chunkSize: number;
  maxReads: number;
  expiresInHours: number;
  contentType?: ContentType;
}

export interface InitUploadResponse {
  uploadId: string;
  key: string;
}

export interface PresignedUrlsRequest {
  filename: string;
  uploadId: string;
  partsCount: number;
}

export interface PresignedUrlItem {
  partNumber: number;
  url: string;
}

export interface PresignedUrlsResponse {
  urls: PresignedUrlItem[];
}

export interface CompletedPart {
  ETag: string;
  PartNumber: number;
}

export interface CompleteUploadRequest {
  filename: string;
  uploadId: string;
  parts: CompletedPart[];
}

export interface CompleteUploadResponse {
  success: true;
  key: string;
}

export interface DownloadMetadataResponse {
  key: string;
  size: number;
  chunkSize: number;
  encryptedChunkSize: number;
  downloadUrl: string;
  remainingReads: number;
  expiresAt: string;
  lastReadIssued: boolean;
  contentType: ContentType;
}

export interface DownloadStatusResponse {
  exists: boolean;
  remainingReads: number;
  expiresAt: string | null;
  lastReadWarning: boolean;
}

export interface UploadPolicyResponse {
  minExpiryHours: number;
  maxExpiryHours: number;
  maxReadsUpperBound: number;
  defaultExpiryHours: number;
}
