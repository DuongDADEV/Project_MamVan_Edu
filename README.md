<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://ai.google.dev/static/site-assets/images/share-ais-513315318.png" />
</div>

# Run and deploy your AI Studio app

This contains everything you need to run your app locally.

View your app in AI Studio: https://ai.studio/apps/d65847ea-bad3-4bcd-8c30-41626a113c14

## Run Locally

**Prerequisites:**  Node.js


1. Install dependencies:
   `npm install`
2. Set the `GEMINI_API_KEY` in [.env.local](.env.local) to your Gemini API key
3. Run the app:
   `npm run dev`

## Deploy Cloudflare Workers (đường deploy hiện tại — thay VPS + Vercel)

Một Worker phục vụ cả frontend lẫn API (xem `api/worker.ts` + `wrangler.jsonc`):

- Build frontend: `npm run build` (Vite -> `dist/`), rồi `npx wrangler deploy`.
- Entry: `api/worker.ts` — bọc Express `createApp()` (ở `api/index.ts`) qua
  `handleAsNodeRequest` từ `cloudflare:node` (cần `nodejs_compat`,
  `compatibility_date` sau 2025-08-15; docs:
  https://developers.cloudflare.com/workers/tutorials/deploy-an-express-app/).
  `/api/*` + `/files/*` vào Express, còn lại phục vụ Static Assets `dist/`.
- DB: D1 binding tên `DB`, database `mamvan`. Tạo DB rồi điền
  `database_id` trong `wrangler.jsonc` (đang là placeholder
  `__FILL_AFTER_D1_CREATE__` — deploy lỗi cho tới khi điền đúng):
  `npx wrangler d1 create mamvan`
- Secrets (không commit giá trị): `npx wrangler secret put JWT_SECRET`,
  `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`,
  `WORKERS_AI_API_KEY`, `PASSWORD_VIEW_KEY`. Tên biến đầy đủ xem `.env.example`.
- CSP/security headers sống trong `api/worker.ts` (`withSecurityHeaders`).
  Custom domain `mamvan.pro.vn` chưa gắn (placeholder trong CSP); workers.dev
  dự kiến `https://mamvan.vut08905.workers.dev` — xác nhận lại sau deploy đầu.

File cũ KHÔNG còn trong đường deploy (giữ nguyên file, chỉ ghi chú):
- `vercel.json` — header/CSP/rewrites Vercel-only; CSP đã chuyển sang `api/worker.ts`.
- `server.cjs` — bundle build VPS cũ (file build, không sửa).
- `api/server.ts` — entry listen TCP, chỉ dùng dev local.
- `api/vps-entry.ts` — entry VPS (Express + `express.static(dist/)`).

Giới hạn đang chờ subagent khác: upload file (`POST /api/media/upload`,
multer ghi đĩa + `GET /files/*` từ `FILES_DIR`) chưa chạy được trên Workers
(không có đĩa ghi) cho tới khi có adapter storage R2 — route `/files/*`
và contract `{ url: '/files/{folder}/{ts}_{random6}.{ext}' }` được giữ nguyên.

