// Minimal Cloudflare Workers/D1 types used by this repo — LOCAL, no
// @cloudflare/workers-types import.
//
// WHY: importing the full @cloudflare/workers-types package (via the
// `/// <reference types="..." />` in mysql.ts, or via the generated
// worker-configuration.d.ts) pollutes the global scope: its Response
// declares json() as returning unknown, which breaks typecheck of
// src/ (19 errors in AdminAiSettings.tsx / GeminiAIService.ts —
// verified 0 errors on a clean tree without workers-types).
// Only the surface actually used by api/ is declared here; the
// generated worker-configuration.d.ts is excluded from tsconfig
// (see "exclude") and is NOT committed.
//
// If api/ ever needs more Workers surface (R2, KV, Queues...),
// extend this file minimally instead of re-adding the full package.

// ---- R2 (thêm 06/12 cho adapter file mamvan-files, xem api/_lib/r2files.ts) ----
// Chỉ khai bề mặt R2 mà api/ dùng (put/get/head + multipart upload).
// Kiểu lấy theo @cloudflare/workers-types (không import package đó).

interface R2HTTPMetadata {
  contentType?: string;
  contentLanguage?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  cacheControl?: string;
  cacheExpiry?: Date;
  [key: string]: unknown;
}

type R2PutValue =
  | string
  | ArrayBuffer
  | ArrayBufferView
  | Blob
  | ReadableStream
  | FormData
  | URLSearchParams
  | null;

interface R2PutOptions {
  httpMetadata?: R2HTTPMetadata;
  [key: string]: unknown;
}

interface R2Range {
  offset?: number;
  length?: number;
}

interface R2GetOptions {
  onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string; uploadedBefore?: Date; uploadedAfter?: Date };
  range?: R2Range;
  [key: string]: unknown;
}

interface R2Object {
  key: string;
  version: string;
  size: number;
  etag: string;
  httpEtag: string;
  httpMetadata?: R2HTTPMetadata;
  uploaded: Date;
  checksums: Record<string, string>;
  [key: string]: unknown;
}

interface R2ObjectBody extends R2Object {
  body: ReadableStream;
  bodyUsed: boolean;
  range?: { offset: number; end: number };
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
  blob(): Promise<Blob>;
}

interface R2UploadedPart {
  partNumber: number;
  etag: string;
}

interface R2MultipartUpload {
  uploadId: string;
  key: string;
  uploadPart(partNumber: number, value: R2PutValue, options?: R2PutOptions): Promise<R2UploadedPart>;
  complete(uploadedParts: R2UploadedPart[]): Promise<R2Object>;
  abort(): Promise<void>;
}

interface R2Bucket {
  put(key: string, value: R2PutValue, options?: R2PutOptions): Promise<R2Object>;
  get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null>;
  head(key: string): Promise<R2Object | null>;
  createMultipartUpload(key: string, options?: R2PutOptions): Promise<R2MultipartUpload>;
  resumeMultipartUpload(key: string, uploadId: string): R2MultipartUpload;
}

interface D1Result<T = unknown> {
  results?: T[];
  success: boolean;
  meta: {
    changes: number;
    last_row_id: number | string | null;
    served_by?: string;
    duration?: number;
    [key: string]: unknown;
  };
  error?: string;
}

interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run(): Promise<D1Result>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  raw<T = unknown[]>(): Promise<T[]>;
}

interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  exec(query: string): Promise<{ count: number; duration: number }>;
}

interface Fetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

interface ExportedHandler<Env = unknown> {
  fetch?(
    request: Request,
    env: Env,
    ctx: { waitUntil(promise: Promise<unknown>): void; passThroughOnException(): void }
  ): Promise<Response>;
}

declare module 'cloudflare:workers' {
  const env: {
    DB?: D1Database;
    FILES?: R2Bucket;
    ASSETS?: Fetcher;
    [key: string]: unknown;
  };
  export { env };
}

declare module 'cloudflare:node' {
  // Chuyển 1 fetch Request của Workers thành 1 request tới Node http
  // server nội bộ (Express app.listen(port)) và trả Response về.
  // Signature theo tutorial chính thức của Cloudflare
  // (developers.cloudflare.com/workers/tutorials/deploy-an-express-app/).
  function handleAsNodeRequest(port: number, request: Request): Promise<Response>;
  function httpServerHandler(options: { port: number }): {
    fetch(request: Request): Promise<Response>;
  };
  export { handleAsNodeRequest, httpServerHandler };
}
