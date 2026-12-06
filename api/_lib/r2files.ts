/**
 * R2 — kho file bài giảng trên Cloudflare (thay đĩa VPS).
 *
 * Thay multer diskStorage + express.static trên FILES_DIR (GĐ3, VPS-only):
 * Workers không có đĩa ghi được nên file lesson-media sống trong bucket
 * R2 `mamvan-files` (tạo sẵn 06/12, không tạo mới ở đây), qua binding
 * `FILES` (wrangler.jsonc). File cũ trên VPS đã mất theo VPS chết 03/12
 * (không có backup /files) — adapter này chỉ phục vụ file upload MỚI.
 *
 * CÁCH LẤY BINDING (giống api/_lib/mysql.ts với D1):
 *   - Đường chính: `env.FILES` từ module 'cloudflare:workers', đọc TẠI
 *     LÚC GỌI (per-request). KHÔNG cache R2Bucket vào biến module và
 *     KHÔNG đọc app.locals.FILES: một isolate phục vụ nhiều request song
 *     song, giá trị cache/locals có thể là của request khác.
 *   - Import 'cloudflare:workers' là DYNAMIC + lazy (chỉ khi gọi đầu
 *     tiên): module này chỉ tồn tại trong workerd — import tĩnh ở đầu
 *     file sẽ làm `tsx api/server.ts` (dev local, Node thuần) chết ngay
 *     lúc load. Dynamic import ngoài Workers sẽ throw, và
 *     getFilesBucket() báo lỗi rõ thay vì crash import.
 *   - `setFilesBucket()` chỉ là cửa thoát cho test/tooling ngoài
 *     Workers: production KHÔNG dùng — worker entry không cần gọi nó.
 *
 * GIỚI HẠN THẬT (đừng tự hạ lặng — xem api/routes/media.ts):
 *   - 1 file tối đa 500MB theo hợp đồng cũ (MAX_FILE_BYTES) — nhưng
 *     request đi QUA Worker bị edge Cloudflare chặn ở 100MB (Free/Pro;
 *     200MB Business, 500MB Enterprise) với 413 TRƯỚC KHI Worker chạy
 *     (streaming trong Worker không vượt được giới hạn này). Nên file
 *     >90MB phải đi đường multipart từng chunk (api/routes/media.ts +
 *     src/services/api/storageClient.ts), mỗi chunk 10MB qua Worker.
 *   - R2 multipart: mỗi part tối thiểu 5MB (trừ part cuối), tối đa
 *     10.000 part; phiên multipart dở dang tự hủy sau 7 ngày.
 *   - R2 single-part PUT là nguyên tử: stream lỗi giữa chừng thì
 *     put() reject và KHÔNG để lại object nửa vời.
 */

import { randomBytes } from 'node:crypto';

export const FILE_FOLDERS = ['videos', 'thumbnails', 'images', 'attachments'] as const;
export type FileFolder = (typeof FILE_FOLDERS)[number];
const FOLDER_SET = new Set<string>(FILE_FOLDERS);

/** 1 file tối đa 500MB — hợp đồng cũ từ GĐ3, giữ nguyên (xem giới hạn edge ở header file). */
export const MAX_FILE_BYTES = 500 * 1024 * 1024;

/** R2 multipart: part tối thiểu 5MB (trừ part cuối), tối đa 10.000 part. */
export const MULTIPART_MIN_PART_BYTES = 5 * 1024 * 1024;
export const MULTIPART_MAX_PARTS = 10_000;

/** Client chia chunk 10MB: vừa ≥5MB tối thiểu, vừa << 100MB giới hạn body qua Worker. */
export const MULTIPART_PART_BYTES = 10 * 1024 * 1024;

/** File lớn hơn mốc này thì client KHÔNG gửi single-shot nữa mà đi multipart (90MB < 100MB giới hạn edge, chừa biên). */
export const SINGLE_SHOT_MAX_BYTES = 90 * 1024 * 1024;

let filesOverride: R2Bucket | null = null;
let cfWorkersModule: Promise<any> | null = null;

/**
 * Cửa thoát cho test/tooling ngoài Workers: ép lib dùng 1 R2Bucket cụ
 * thể. Production không gọi hàm này (xem header file).
 */
export function setFilesBucket(bucket: R2Bucket | null): void {
  filesOverride = bucket;
}

/** R2Bucket của request hiện tại (throw rõ khi chưa có binding). */
export async function getFilesBucket(): Promise<R2Bucket> {
  if (filesOverride) return filesOverride;
  try {
    if (!cfWorkersModule) cfWorkersModule = import('cloudflare:workers');
    const mod = await cfWorkersModule;
    const bucket = (mod as any)?.env?.FILES as R2Bucket | undefined;
    if (!bucket) throw new Error('FILES_BINDING_MISSING');
    return bucket;
  } catch (err: any) {
    if (err?.message === 'FILES_BINDING_MISSING') throw err;
    throw new Error(
      'FILES_BINDING_MISSING: env.FILES (R2 bucket mamvan-files) is not available in this runtime — ' +
        'run under wrangler/workerd, or call setFilesBucket() in tests'
    );
  }
}

export function isValidFolder(folder: unknown): folder is FileFolder {
  return typeof folder === 'string' && FOLDER_SET.has(folder);
}

/** Tên file server tự sinh: {Date.now()}_{12 hex}.{ext} — KHÔNG dùng tên gốc của user (tránh traversal + ghi đè). */
export function makeFileName(folder: FileFolder, originalName: string): string {
  const raw = (originalName.split('.').pop() || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const ext = raw || (folder === 'videos' ? 'mp4' : 'jpg');
  // Random 12 hex (48 bit) thay vì 6 như bản multer cũ: streaming không
  // head-check trùng trước khi ghi được (stream đã chảy), nên tên phải đủ
  // dài để va chạm cùng-mili-giây thực tế không xảy ra (1/2^48).
  return `${Date.now()}_${randomBytes(6).toString('hex')}.${ext}`;
}

/** Key R2: {folder}/{name} — khớp URL public /files/{folder}/{name} mà payload cũ trong D1 đang tham chiếu. */
export function fileKey(folder: FileFolder, name: string): string {
  return `${folder}/${name}`;
}

/** Tên object an toàn: không '/', không '..', không bắt đầu bằng '.' (dotfile — giữ semantics dotfiles:deny của express.static cũ). */
export function isSafeObjectName(name: string): boolean {
  if (!name) return false;
  if (name.startsWith('.')) return false;
  if (name.includes('/') || name.includes('\\') || name.includes('..')) return false;
  return true;
}

const MIME_BY_EXT: Record<string, string> = {
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  mkv: 'video/x-matroska',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  zip: 'application/zip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument-wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument-spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument-presentationml.presentation',
  txt: 'text/plain',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
};

/**
 * Content-Type lưu vào R2 (để /files trả đúng cho trình duyệt/video).
 * Ưu tiên đuôi file do server suy ra (không tin mime client khai — client
 * có thể khai sai); đuôi lạ thì dùng mime upload nếu đúng dạng, cuối cùng
 * là application/octet-stream.
 */
export function contentTypeFor(name: string, mimeFromUpload?: string): string {
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (ext && MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  const m = (mimeFromUpload || '').trim();
  if (/^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*\/[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*$/.test(m)) return m;
  return 'application/octet-stream';
}

/**
 * Parse key 'folder/name' từ multipart init/complete/abort — validate chặt
 * cả 2 phía (folder whitelist + tên an toàn). Key không hợp lệ → null.
 */
export function parseFileKey(key: unknown): { folder: FileFolder; name: string } | null {
  if (typeof key !== 'string') return null;
  const idx = key.indexOf('/');
  if (idx <= 0) return null;
  const folder = key.slice(0, idx);
  const name = key.slice(idx + 1);
  if (!isValidFolder(folder) || !isSafeObjectName(name)) return null;
  return { folder, name };
}
