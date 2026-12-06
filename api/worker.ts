/**
 * Worker entry — Mầm Văn trên Cloudflare Workers (thay VPS/GĐ3-GĐ5).
 *
 * Một Worker duy nhất phục vụ cả frontend (Workers Static Assets, dist/)
 * lẫn API (Express bọc qua Node http server bridge):
 *   - /api/* và /files/*  -> Express app từ ./index (createApp()).
 *   - mọi request còn lại -> env.ASSETS.fetch() (SPA fallback theo
 *     not_found_handling: "single-page-application" trong wrangler.jsonc).
 *
 * CÁCH BỌC EXPRESS ĐÃ VERIFY (docs Cloudflare, đọc 2026-12-06):
 *   - API: `handleAsNodeRequest` từ 'cloudflare:node'
 *     (blog: https://blog.cloudflare.com/bringing-node-js-http-servers-to-cloudflare-workers
 *     — "Manual Integration with handleAsNodeRequest").
 *   - Cần cờ `nodejs_compat` + compatibility_date sau 2025-08-15 để có
 *     node:http server (blog: "available ... with a compatibility date
 *     later than 08-15-2025").
 *   - Tutorial chính thức dùng pattern đơn giản hơn cho app chỉ có API:
 *     `httpServerHandler` từ 'cloudflare:node'
 *     (https://developers.cloudflare.com/workers/tutorials/deploy-an-express-app/
 *     — `app.listen(3000); export default httpServerHandler({ port: 3000 })`).
 *     KHÔNG dùng pattern đó ở đây vì nó không cho viết fetch handler
 *     riêng: worker này còn cần (a) rẽ nhánh sang Static Assets,
 *     (b) đưa env.DB vào từng request, (c) gắn CSP/security headers lên
 *     cả response API lẫn response asset. Nếu sau này bỏ 3 nhu cầu đó,
 *     đổi sang `export default httpServerHandler({ port: 3000 })` +
 *     `run_worker_first: ["/api/*", "/files/*"]` trong wrangler.jsonc là đủ.
 *
 * D1 BINDING (env.DB):
 *   - Mỗi request: worker gán `app.locals.DB = env.DB` trước khi forward
 *     sang Express (xem fetch bên dưới). Đây là cầu nối "best-effort".
 *   - ĐƯỜNG CHÍNH THỨC mà api/_lib/mysql.ts (bản D1) phải dùng là
 *     `import { env } from 'cloudflare:workers'` — đúng pattern của
 *     tutorial Express+D1 (route đọc `env.DB.prepare(...).all()` trực
 *     tiếp). Lý do: app.locals là state chung của cả isolate, một lib
 *     đọc DB sau nhiều lần await có thể thấy giá trị của request khác
 *     chen vào giữa; `cloudflare:workers` env thì luôn đúng theo request.
 *     => mysql.ts KHÔNG được dựa vào app.locals.DB.
 *   - `process.env.*` vẫn đọc được trên Workers: với `nodejs_compat` +
 *     compatibility_date >= 2025-04-01, runtime tự populate process.env
 *     từ vars/secrets (cờ nodejs_compat_populate_process_env, bật mặc
 *     định từ 2025-04-01 — xem wrangler.jsonc). Nên các chỗ đọc
 *     process.env.JWT_SECRET / GEMINI_API_KEY / ... trong api/ giữ
 *     nguyên, không cần sửa.
 *
 * DEPLOY KHÁC VPS (server.cjs / api/server.ts / api/vps-entry.ts KHÔNG
 * nằm trong đường deploy này — giữ nguyên file cho dev local, xem
 * README mục "Deploy Cloudflare Workers"):
 *   - Không có `app.listen(port)` thật: `app.listen(3000)` ở đây chỉ
 *     đăng ký server vào bảng nội bộ của runtime (không mở TCP socket),
 *     port 3000 chỉ là khóa định tuyến nội bộ.
 *   - Không có đĩa ghi được: /api/media/upload và mountFiles() chạy
 *     bằng adapter R2 (api/_lib/r2files.ts + api/routes/media.ts +
 *     api/_lib/filesStatic.ts, bucket `mamvan-files`, binding FILES):
 *     upload single-shot stream thẳng qua busboy sang R2 (file ≤90MB),
 *     file lớn hơn đi multipart từng chunk 10MB (giới hạn body 100MB
 *     của edge Cloudflare — xem media.ts); /files/* phục vụ từ R2 kèm
 *     Range, file không có → 404.
 *   - vercel.json KHÔNG nằm trong đường deploy Cloudflare (không xóa
 *     file, chỉ ghi chú): header CSP/CORS cũ của nó đã chuyển sang đây
 *     (hàm withSecurityHeaders + CSP bên dưới).
 */

import { handleAsNodeRequest } from 'cloudflare:node';
import { createApp } from './index';

// Port nội bộ duy nhất — chỉ là khóa định tuyến giữa fetch handler và
// Node http server, không phải cổng public (xem header file).
const EXPRESS_PORT = 3000;

const app = createApp();
// Đăng ký Express server vào bảng nội bộ của Workers runtime.
// (Express app.listen() -> http.createServer(app).listen(port).)
app.listen(EXPRESS_PORT);

interface WorkerEnv {
  /** D1 binding — database `mamvan` (xem wrangler.jsonc). */
  DB: D1Database;
  /** R2 binding — bucket `mamvan-files` (xem wrangler.jsonc). */
  FILES: R2Bucket;
  /** Static Assets binding — dist/ (xem wrangler.jsonc). */
  ASSETS: Fetcher;
  /** CLOUDFLARE_ACCOUNT_ID — var không secret (nấc Workers AI REST). */
  CLOUDFLARE_ACCOUNT_ID?: string;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Security headers — thay thế block "headers" trong vercel.json (Vercel-only,
// không còn nằm trong đường deploy Cloudflare). Áp cho cả response API
// (Express) lẫn response asset (dist/).
//
// CSP = CSP cũ trong vercel.json, chỉ đổi connect-src:
//   - BỎ: https://mktrtiqawvhettiwcels.supabase.co +
//     wss://mktrtiqawvhettiwcels.supabase.co (Supabase đã bỏ, runtime
//     không còn gọi Supabase).
//   - THÊM: origin Cloudflare của app — workers.dev (xem ghi chú
//     WORKERS_DEV_ORIGIN) + mamvan.pro.vn (custom domain, ĐÃ gắn 06/12/2026
//     qua Workers Routes).
//   - GIỮ: generativelanguage.googleapis.com, commondatastorage.googleapis.com,
//     r.jina.ai, noembed.com (trình duyệt vẫn có thể gọi trực tiếp).
//   - 'self' đã bao phủ /api same-origin (frontend gọi API tương đối).
// Access-Control-Allow-Origin: KHÔNG set — API + frontend cùng origin
// (same-origin) nên CORS không cần thiết; nếu sau này tách API ra origin
// riêng thì mới set ACAO về đúng origin frontend, không dùng '*'
// (API dùng Bearer JWT).
// ---------------------------------------------------------------------------

// workers.dev subdomain đã xác nhận: mamvan.vut08905.workers.dev.
const WORKERS_DEV_ORIGIN = 'https://mamvan.vut08905.workers.dev';
// Custom domain mamvan.pro.vn đã gắn 06/12/2026 (Workers Routes).
const CUSTOM_ORIGIN = 'https://mamvan.pro.vn';

const CSP = [
  "default-src 'self'",
  "script-src 'self' https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: blob: https:",
  "media-src 'self' data: blob: https:",
  `connect-src 'self' ${WORKERS_DEV_ORIGIN} ${CUSTOM_ORIGIN} https://static.cloudflareinsights.com https://generativelanguage.googleapis.com https://commondatastorage.googleapis.com https://r.jina.ai https://noembed.com`,
  "frame-src 'self' https://www.youtube.com https://www.youtube-nocookie.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');

/** Gắn CSP + security headers (y hệt vercel.json cũ) lên một Response. */
function withSecurityHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.set('Content-Security-Policy', CSP);
  headers.set('X-Frame-Options', 'SAMEORIGIN');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set(
    'Permissions-Policy',
    'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  );
  headers.set('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  // Không set Access-Control-Allow-Origin: same-origin (xem ghi chú trên).
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/**
 * Lấy 1 asset qua binding ASSETS, đi theo redirect nội bộ của máy chủ
 * asset (clean-URL: yêu cầu '/landing.html' thì máy chủ trả 307 về
 * '/landing', '/index.html' thì 307 về '/'). Redirect chỉ xử lý trong
 * worker — trình duyệt vẫn thấy URL gốc (/ và /app) không đổi.
 * Trả về response cuối (thường 200) hoặc response gốc nếu hết 5 lần.
 */
async function fetchAsset(env: WorkerEnv, request: Request, path: string): Promise<Response> {
  let url = new URL(path, request.url);
  let res = await env.ASSETS.fetch(new Request(url, request));
  for (let i = 0; i < 5 && res.status >= 300 && res.status < 400; i++) {
    const loc = res.headers.get('Location');
    if (!loc) break;
    url = new URL(loc, url);
    res = await env.ASSETS.fetch(new Request(url, request));
  }
  return res;
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // /api/* + /files/* -> Express (kể cả khi wrangler.jsonc chưa áp
    // run_worker_first, nhánh này vẫn đúng; khi đã áp thì request ngoài
    // 2 nhánh này không tới được worker mà platform phục vụ asset trực
    // tiếp). /files/* đi qua Express để giữ nguyên route tương thích
    // của mountFiles() (xem header file về giới hạn đĩa trên Workers).
    if (path === '/api' || path.startsWith('/api/') || path.startsWith('/files/')) {
      // Đưa D1 + R2 binding vào app.locals cho request này (best-effort —
      // đường chính thức vẫn là `env` từ 'cloudflare:workers' trong
      // api/_lib/mysql.ts và api/_lib/r2files.ts, xem header file).
      (app.locals as Record<string, unknown>).DB = env.DB;
      (app.locals as Record<string, unknown>).FILES = env.FILES;
      const res = await handleAsNodeRequest(EXPRESS_PORT, request);
      return withSecurityHeaders(res);
    }

    // Còn lại -> Static Assets (dist/). env.ASSETS.fetch áp dụng
    // not_found_handling "single-page-application": path không khớp file
    // nào sẽ trả index.html (SPA fallback, thay rewrites "/(.*)" của
    // vercel.json).
    //
    // ĐIỀU HƯỚNG TRANG CHỦ / APP (06/12/2026 — xem public/landing.html):
    //   /            -> landing page (dist/landing.html, file tĩnh)
    //   /app, /app/* -> SPA (dist/index.html; App.tsx đọc route logic
    //                    sau tiền tố /app: /app/admin, /app/teacher)
    //   /admin, /teacher (link cũ) -> redirect 302 về /app/admin, /app/teacher
    // Các file tĩnh khác (/assets/*, /landing.html, /landing.js, logo...)
    // đi thẳng qua ASSETS bên dưới.
    if (path === '/') {
      const res = await fetchAsset(env, request, '/landing.html');
      return withSecurityHeaders(res);
    }
    if (path === '/app' || path.startsWith('/app/')) {
      const res = await fetchAsset(env, request, '/index.html');
      return withSecurityHeaders(res);
    }
    if (path === '/admin' || path === '/teacher') {
      const dest = new URL(`/app${path}`, request.url);
      return withSecurityHeaders(Response.redirect(dest, 302));
    }
    if (env.ASSETS) {
      const res = await env.ASSETS.fetch(request);
      return withSecurityHeaders(res);
    }
    return new Response('Not Found', { status: 404 });
  },
} satisfies ExportedHandler<WorkerEnv>;
