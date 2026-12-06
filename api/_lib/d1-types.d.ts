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
