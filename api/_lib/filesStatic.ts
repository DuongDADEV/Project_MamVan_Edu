import type { NextFunction, Request, Response } from 'express';
import { Readable } from 'node:stream';
import { getFilesBucket, isValidFolder, isSafeObjectName, contentTypeFor, fileKey, type FileFolder } from './r2files';

/**
 * Phục vụ file lesson-media từ R2 bucket `mamvan-files` (thay đĩa VPS
 * GĐ3 — express.static trên FILES_DIR đã chết cùng VPS, và Workers
 * không có đĩa đọc được). URL giữ nguyên /files/{folder}/{name} nên
 * payload cũ trong D1 vẫn trỏ đúng.
 *
 * Semantics giữ nguyên bản static cũ:
 * - Không yêu cầu auth (đúng §2.8 khảo sát: file lesson-media public).
 * - dotfiles: deny — tên bắt đầu bằng '.' → 404.
 * - Không liệt kê thư mục (chỉ phục vụ đúng 1 object theo key).
 * - Chặn path traversal: folder whitelist + tên không chứa '/'/'..'.
 * - File không tồn tại → 404 JSON { error: 'NOT_FOUND' } (trả trực
 *   tiếp thay vì fall-through như express.static cũ — kết quả cuối
 *   vẫn là 404, nhưng rõ ràng và test được).
 *
 * Thêm hỗ trợ Range (video seek): trình phát video của học sinh gửi
 * `Range: bytes=a-b`; R2 trả đúng lát cắt với 206 + Content-Range.
 * Range sai định dạng hoặc nhiều khoảng → bỏ qua, trả full 200.
 * HEAD trả đúng header (dùng bucket.head, không tải body).
 */

/** Express 5: req.params có thể là string | string[] — lấy chuỗi đầu tiên. */
function paramStr(v: string | string[] | undefined): string {
  if (Array.isArray(v)) return v[0] ?? '';
  return v ?? '';
}

/**
 * Parse `Range: bytes=start-end` (1 khoảng).
 * - null: không có Range / sai định dạng / nhiều khoảng → phục vụ full 200.
 * - 'unsatisfiable': khoảng nằm ngoài file (vd start >= size) → 416.
 */
function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const startStr = m[1];
  const endStr = m[2];
  if (startStr === '' && endStr === '') return null;
  let start: number;
  let end: number;
  if (startStr === '') {
    // bytes=-N: N byte cuối.
    const suffix = Number(endStr);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startStr);
    end = endStr === '' ? size - 1 : Number(endStr);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0) return null;
    // start >= size PHẢI kiểm tra TRƯỚC end < start: với "bytes=N-"
    // (end mặc định = size-1) thì start >= size luôn kéo theo end < start,
    // kiểm tra sau sẽ nuốt mất 416 thành full 200 (bug tìm ra 06/12).
    if (start >= size) return 'unsatisfiable';
    if (end < start) return null;
    end = Math.min(end, size - 1);
  }
  return { start, end };
}

async function serveFile(req: Request, res: Response, headOnly: boolean): Promise<void> {
  const folder = paramStr((req.params as any).folder);
  const name = paramStr((req.params as any).name);
  if (!isValidFolder(folder) || !isSafeObjectName(name)) {
    res.status(404).json({ error: 'NOT_FOUND' });
    return;
  }
  const f: FileFolder = folder;
  const key = fileKey(f, name);

  let bucket: R2Bucket;
  try {
    bucket = await getFilesBucket();
  } catch {
    res.status(500).json({ error: 'SERVER_NOT_CONFIGURED' });
    return;
  }

  if (headOnly) {
    const meta = await bucket.head(key);
    if (!meta) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }
    res.status(200);
    res.set('Content-Type', meta.httpMetadata?.contentType || contentTypeFor(name));
    res.set('Content-Length', String(meta.size));
    res.set('Accept-Ranges', 'bytes');
    res.end();
    return;
  }

  // Lấy size trước để tính Range: head() rẻ, tránh get() cả object khi
  // client chỉ xin 1 lát cắt (video seek).
  const meta = await bucket.head(key);
  if (!meta) {
    res.status(404).json({ error: 'NOT_FOUND' });
    return;
  }
  const size = meta.size;
  const contentType = meta.httpMetadata?.contentType || contentTypeFor(name);
  const range = parseRange(req.headers.range, size);

  if (range === 'unsatisfiable') {
    res.status(416);
    res.set('Content-Range', `bytes */${size}`);
    res.end();
    return;
  }

  let obj: R2ObjectBody | null;
  try {
    obj = range
      ? await bucket.get(key, { range: { offset: range.start, length: range.end - range.start + 1 } })
      : await bucket.get(key);
  } catch {
    res.status(500).json({ error: 'SERVER_ERROR' });
    return;
  }
  if (!obj) {
    res.status(404).json({ error: 'NOT_FOUND' });
    return;
  }
  if (!obj.body) {
    res.status(404).json({ error: 'NOT_FOUND' });
    return;
  }

  res.set('Content-Type', obj.httpMetadata?.contentType || contentType);
  res.set('Accept-Ranges', 'bytes');
  if (range) {
    res.status(206);
    res.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    res.set('Content-Length', String(range.end - range.start + 1));
  } else {
    res.status(200);
    res.set('Content-Length', String(obj.size));
  }
  // Web ReadableStream (R2) -> Node Readable (Express res). Không buffer
  // cả file vào RAM — video lớn stream thẳng về client.
  Readable.fromWeb(obj.body as any).pipe(res);
}

/**
 * Gắn phục vụ /files lên app Express. Route GET + HEAD cho cùng 1 key.
 * (Không còn resolveFilesDir()/FILES_DIR: đĩa VPS đã bỏ hẳn.)
 */
export function mountFiles(app: any): void {
  app.get('/files/:folder/:name', (req: Request, res: Response, _next: NextFunction) => {
    serveFile(req, res, false).catch(() => {
      if (!res.headersSent) res.status(500).json({ error: 'SERVER_ERROR' });
    });
  });
  app.head('/files/:folder/:name', (req: Request, res: Response, _next: NextFunction) => {
    serveFile(req, res, true).catch(() => {
      if (!res.headersSent) res.status(500).json({ error: 'SERVER_ERROR' });
    });
  });
}
