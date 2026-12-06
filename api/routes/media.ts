import { Router, type Request, type Response } from 'express';
import Busboy from 'busboy';
import { requireAuth, httpErr } from '../_lib/auth';
import {
  getFilesBucket,
  isValidFolder,
  makeFileName,
  fileKey,
  contentTypeFor,
  parseFileKey,
  MAX_FILE_BYTES,
  MULTIPART_MAX_PARTS,
  MULTIPART_PART_BYTES,
  type FileFolder,
} from '../_lib/r2files';

/**
 * POST /media/upload (multipart, field `file`, kèm field `folder`) + bộ
 * endpoint multipart từng chunk cho file lớn — lưu vào R2 bucket
 * `mamvan-files` (binding FILES), thay multer diskStorage trên VPS.
 *
 * GIỮ NGUYÊN hợp đồng cũ (GĐ3):
 * - folder whitelist: videos | thumbnails | images | attachments.
 * - client PHẢI gửi field `folder` TRƯỚC field `file` (busboy đọc theo
 *   thứ tự form gửi; file tới trước khi thấy folder → 400 BAD_INPUT).
 * - tên file server tự sinh {Date.now()}_{random}.{ext} (ext làm sạch,
 *   mặc định mp4 cho videos, jpg cho còn lại); không ghi đè (random
 *   48 bit — xem api/_lib/r2files.ts).
 * - giới hạn 500MB/file (MAX_FILE_BYTES).
 * - chỉ teacher/admin (học sinh → 403).
 * - trả { url: '/files/{folder}/{name}', name }.
 *
 * KHÁC bản multer cũ (bắt buộc vì Workers không có đĩa):
 * - Không còn multer: busboy đọc stream multipart, file chảy sang R2
 *   bằng MULTIPART UPLOAD NỘI BỘ (xem streamToR2 bên dưới): đọc từng
 *   chunk, đủ 10MB thì uploadPart 1 lần, cuối complete(). Bộ nhớ chặn
 *   ở ~1 part (10MB) — file KHÔNG bao giờ nằm trọn trong RAM (giới hạn
 *   isolate 128MB), khác hẳn multer memoryStorage (buffer cả file).
 * - Vì sao không `bucket.put(key, stream)` trực tiếp: workerd bắt
 *   stream đưa vào put() phải có độ dài biết trước (request/response
 *   body hoặc FixedLengthStream) — stream từ busboy không có độ dài
 *   nên put() reject "Provided readable stream must have a known
 *   length" (kiểm chứng local 06/12). Multipart nội bộ là cách duy
 *   nhất vừa stream vừa đúng giới hạn (mỗi part là Buffer, dài biết
 *   trước).
 * - Giới hạn body QUA WORKER: edge Cloudflare chặn request >100MB
 *   (Free/Pro; 200MB Business, 500MB Enterprise) bằng 413 TRƯỚC KHI
 *   Worker chạy — streaming trong Worker không vượt được. Nên file
 *   >90MB (SINGLE_SHOT_MAX_BYTES) client phải đi đường multipart:
 *   init → từng part 10MB (POST /multipart/part, body nhị phân thô)
 *   → complete. Mỗi part ≤10MB nên luôn dưới giới hạn edge; R2
 *   multipart cho object tới ~5TiB. Xem src/services/api/storageClient.ts.
 * - R2 multipart là nguyên tử theo nghĩa complete/abort: lỗi giữa
 *   chừng (vd vượt 500MB) thì abort phiên, KHÔNG để lại object nửa vời.
 *
 * KHÔNG có endpoint xóa file: code hiện tại không có đường xóa storage
 * (khảo sát §2.8/§6.4 đã ghi "chưa rõ — cần rà thêm"; rà code storage.ts
 * xác nhận chỉ có upload + getPublicUrl, không có remove). Thêm DELETE
 * /api/media sẽ gây link chết cho payload đang tham chiếu file nên
 * KHÔNG tự thêm.
 */

const MAX_PART_BODY_BYTES = 64 * 1024 * 1024; // part upload: client gửi 10MB; chặn 64MB cho an toàn

function requireTeacherOrAdmin(req: Request, res: Response): boolean {
  const caller: any = (req as any).caller;
  const role = String(caller?.role || '');
  if (role !== 'teacher' && role !== 'admin') {
    httpErr(res, 403, 'FORBIDDEN');
    return false;
  }
  return true;
}

class UploadError extends Error {
  code: string;
  status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

/**
 * Stream 1 file part sang R2 bằng multipart upload nội bộ (xem header
 * file): đọc stream từng chunk, đủ MULTIPART_PART_BYTES (10MB) thì
 * uploadPart 1 lần, cuối complete(). Trả tổng số byte đã ghi.
 * Lỗi giữa chừng (vượt 500MB / R2 lỗi / client ngắt) thì abort phiên
 * rồi ném lại lỗi gốc — không để lại object nửa vời.
 */
async function streamToR2(
  fileStream: any,
  bucket: R2Bucket,
  key: string,
  contentType: string,
): Promise<number> {
  const mp = await bucket.createMultipartUpload(key, { httpMetadata: { contentType } });
  const parts: R2UploadedPart[] = [];
  let partNumber = 0;
  let totalBytes = 0;
  // Bộ đệm cắt part: busboy trả chunk cỡ bất kỳ, nhưng mỗi part (trừ
  // part cuối) PHẢI đúng MULTIPART_PART_BYTES byte — miniflare/R2 bắt
  // các part giữa bằng nhau (complete() ném BadUpload 10048 nếu lệch,
  // kiểm chứng local 06/12 với part 10MB + overshoot 1 chunk).
  // Chỉ concat khi đủ 1 part nên tổng copy là O(n), không phải O(n²).
  let bufs: Buffer[] = [];
  let bufsBytes = 0;
  const take = (n: number): Buffer => {
    const out: Buffer[] = [];
    let need = n;
    while (need > 0) {
      const b = bufs[0];
      if (b.byteLength <= need) {
        out.push(b);
        bufs.shift();
        need -= b.byteLength;
      } else {
        out.push(b.subarray(0, need));
        bufs[0] = b.subarray(need);
        need = 0;
      }
    }
    return Buffer.concat(out);
  };
  try {
    for await (const chunk of fileStream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as any);
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_FILE_BYTES) throw new UploadError(413, 'FILE_TOO_LARGE');
      bufs.push(buf);
      bufsBytes += buf.byteLength;
      while (bufsBytes >= MULTIPART_PART_BYTES) {
        const partBuf = take(MULTIPART_PART_BYTES);
        bufsBytes -= MULTIPART_PART_BYTES;
        partNumber += 1;
        const part = await mp.uploadPart(partNumber, partBuf);
        parts.push(part);
      }
    }
    if (totalBytes === 0) {
      // File rỗng: multipart không nhận 0 part — hủy phiên, put thường
      // với buffer rỗng (độ dài biết trước = 0 nên put() nhận).
      await mp.abort();
      await bucket.put(key, new Uint8Array(0), { httpMetadata: { contentType } });
      return 0;
    }
    if (bufsBytes > 0) {
      partNumber += 1;
      const part = await mp.uploadPart(partNumber, take(bufsBytes));
      parts.push(part);
      bufs = [];
      bufsBytes = 0;
    }
    await mp.complete(parts);
    return totalBytes;
  } catch (e) {
    try {
      await mp.abort();
    } catch {
      /* ignore */
    }
    throw e;
  }
}

/**
 * Đọc 1 lần upload single-shot: busboy parse multipart theo thứ tự,
 * file stream chảy sang R2 qua streamToR2 (multipart nội bộ).
 * Resolve khi complete() xong; reject UploadError (BAD_INPUT /
 * FILE_TOO_LARGE / UPLOAD_FAILED) khi lỗi.
 */
function parseSingleUpload(req: Request, bucket: R2Bucket): Promise<{ folder: FileFolder; name: string; key: string; size: number }> {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const settleOk = (v: { folder: FileFolder; name: string; key: string; size: number }) => {
      if (!settled) {
        settled = true;
        resolvePromise(v);
      }
    };
    const settleErr = (e: unknown) => {
      if (!settled) {
        settled = true;
        rejectPromise(e instanceof UploadError ? e : new UploadError(400, 'UPLOAD_FAILED'));
      }
    };
    // Hủy request khi folder sai (file tới trước folder): CHỈ hủy stream
    // request, KHÔNG gọi bb.destroy() — busboy đang ở giữa callback parse
    // thì destroy() ném "Unexpected end of file" không bắt được (uncaught,
    // kiểm chứng local 06/12). Hủy request xong busboy tự phát 'error',
    // handler dưới gom lỗi (đã guard settled nên không trả 2 lần).
    const abortRequest = (e: unknown) => {
      try {
        (req as any).destroy?.();
      } catch {
        /* ignore */
      }
      settleErr(e);
    };

    let folder: string | null = null;
    let fileCount = 0;
    let fileStreamRef: any = null;
    let processPromise: Promise<{ folder: FileFolder; name: string; key: string; size: number }> | null = null;

    const bb = Busboy({
      headers: req.headers,
      limits: { files: 1, fields: 10, parts: 12 },
    });

    bb.on('field', (name: string, value: string) => {
      if (name === 'folder' && folder === null) folder = value;
    });

    bb.on('file', (_fieldName: string, fileStream: any, info: { filename?: string; mimeType?: string }) => {
      fileCount += 1;
      if (_fieldName !== 'file' || fileCount > 1) {
        // Field file thừa / sai tên: bỏ qua nội dung để busboy còn chạy tới 'finish'.
        fileStream.resume();
        return;
      }
      // Hợp đồng cũ: folder phải tới TRƯỚC file. File tới trước (hoặc
      // folder sai) thì hủy ngay, không ghi file mồ côi vào R2.
      if (folder === null || !isValidFolder(folder)) {
        fileStream.resume();
        abortRequest(new UploadError(400, 'BAD_INPUT'));
        return;
      }
      const f: FileFolder = folder;
      const name = makeFileName(f, info.filename || '');
      const key = fileKey(f, name);
      const contentType = contentTypeFor(name, info.mimeType);
      fileStreamRef = fileStream;
      processPromise = streamToR2(fileStream, bucket, key, contentType).then((size) => ({
        folder: f,
        name,
        key,
        size,
      }));
      // Đánh dấu đã xử lý rejection để không thành unhandled rejection
      // khi busboy 'error'/'finish' tới trước (lỗi thật gom ở 2 handler dưới).
      processPromise.catch(() => {
        /* gom ở 'finish'/'error' */
      });
      fileStream.on('error', (e: unknown) => {
        // Stream file lỗi (vd client ngắt): hủy phiên multipart trong
        // streamToR2 qua việc destroy stream — lỗi thật nằm ở processPromise.
        try {
          fileStream.destroy();
        } catch {
          /* ignore */
        }
        if (processPromise) {
          processPromise.then(
            () => settleErr(new UploadError(400, 'UPLOAD_FAILED')),
            (pe: unknown) => settleErr(pe instanceof UploadError ? pe : new UploadError(400, 'UPLOAD_FAILED')),
          );
        } else {
          settleErr(e instanceof UploadError ? e : new UploadError(400, 'UPLOAD_FAILED'));
        }
      });
    });

    bb.on('error', (e: unknown) => {
      // Lỗi parse (vd client ngắt giữa chừng): hủy stream file để vòng
      // for-await trong streamToR2 thoát, rồi lấy lỗi THẬT từ
      // processPromise (vd FILE_TOO_LARGE) thay vì lỗi parse chung chung.
      try {
        fileStreamRef?.destroy();
      } catch {
        /* ignore */
      }
      if (processPromise) {
        processPromise.then(
          () => settleErr(e instanceof UploadError ? e : new UploadError(400, 'UPLOAD_FAILED')),
          (pe: unknown) => settleErr(pe instanceof UploadError ? pe : new UploadError(400, 'UPLOAD_FAILED')),
        );
      } else {
        settleErr(e instanceof UploadError ? e : new UploadError(400, 'UPLOAD_FAILED'));
      }
    });

    bb.on('finish', () => {
      if (settled) return;
      if (!processPromise) {
        settleErr(new UploadError(400, 'BAD_INPUT'));
        return;
      }
      processPromise.then(settleOk, (e: unknown) => {
        if (e instanceof UploadError) {
          settleErr(e);
          return;
        }
        settleErr(new UploadError(400, 'UPLOAD_FAILED'));
      });
    });

    req.pipe(bb);
  });
}

/** Đọc body nhị phân thô của 1 part (giới hạn MAX_PART_BODY_BYTES, vượt → 413). */
async function readRawBody(req: Request): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req as any) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_PART_BODY_BYTES) {
      try {
        (req as any).destroy?.();
      } catch {
        /* ignore */
      }
      throw new UploadError(413, 'FILE_TOO_LARGE');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function parsePartNumber(raw: unknown): number | null {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MULTIPART_MAX_PARTS) return null;
  return n;
}

export const mediaRouter = Router();
mediaRouter.use(requireAuth);

mediaRouter.post('/media/upload', async (req: Request, res: Response) => {
  if (!requireTeacherOrAdmin(req, res)) return;
  if (res.headersSent) return;
  let bucket: R2Bucket;
  try {
    bucket = await getFilesBucket();
  } catch {
    return httpErr(res, 500, 'SERVER_NOT_CONFIGURED');
  }
  const ct = String(req.headers['content-type'] || '');
  if (!ct.startsWith('multipart/form-data')) {
    return httpErr(res, 400, 'BAD_INPUT');
  }
  try {
    const done = await parseSingleUpload(req, bucket);
    if (res.headersSent) return;
    return res.status(200).json({ url: `/files/${done.folder}/${done.name}`, name: done.name });
  } catch (e: any) {
    if (res.headersSent) return;
    if (e instanceof UploadError) return httpErr(res, e.status, e.code);
    return httpErr(res, 400, 'UPLOAD_FAILED');
  }
});

/**
 * POST /media/multipart/init { folder, filename, contentType?, size }
 * Mở phiên multipart R2 cho file lớn. Trả { uploadId, key, name, url }
 * (url là đường dẫn /files/... cuối cùng, dùng được SAU complete).
 */
mediaRouter.post('/media/multipart/init', async (req: Request, res: Response) => {
  if (!requireTeacherOrAdmin(req, res)) return;
  const folder = req.body?.folder;
  const filename = String(req.body?.filename || '');
  const size = Number(req.body?.size);
  if (!isValidFolder(folder) || !filename || !Number.isFinite(size) || size < 1 || size > MAX_FILE_BYTES) {
    return httpErr(res, 400, 'BAD_INPUT');
  }
  let bucket: R2Bucket;
  try {
    bucket = await getFilesBucket();
  } catch {
    return httpErr(res, 500, 'SERVER_NOT_CONFIGURED');
  }
  const name = makeFileName(folder, filename);
  const key = fileKey(folder, name);
  const contentType = contentTypeFor(name, typeof req.body?.contentType === 'string' ? req.body.contentType : undefined);
  try {
    const mp = await bucket.createMultipartUpload(key, { httpMetadata: { contentType } });
    return res.status(200).json({ uploadId: mp.uploadId, key, name, url: `/files/${folder}/${name}` });
  } catch {
    return httpErr(res, 400, 'UPLOAD_FAILED');
  }
});

/**
 * POST /media/multipart/part — body nhị phân thô (1 part, client gửi
 * 10MB/part), kèm header X-Upload-Id / X-Key / X-Part-Number.
 * Trả { etag, partNumber } — client gom lại để complete.
 */
mediaRouter.post('/media/multipart/part', async (req: Request, res: Response) => {
  if (!requireTeacherOrAdmin(req, res)) return;
  const uploadId = String(req.headers['x-upload-id'] || '');
  const parsed = parseFileKey(req.headers['x-key']);
  const partNumber = parsePartNumber(req.headers['x-part-number']);
  if (!uploadId || uploadId.length > 256 || !parsed || partNumber === null) {
    return httpErr(res, 400, 'BAD_INPUT');
  }
  let bucket: R2Bucket;
  try {
    bucket = await getFilesBucket();
  } catch {
    return httpErr(res, 500, 'SERVER_NOT_CONFIGURED');
  }
  let body: Buffer;
  try {
    body = await readRawBody(req);
  } catch (e: any) {
    if (e instanceof UploadError) return httpErr(res, e.status, e.code);
    return httpErr(res, 400, 'UPLOAD_FAILED');
  }
  if (body.byteLength === 0) {
    return httpErr(res, 400, 'BAD_INPUT');
  }
  try {
    const mp = bucket.resumeMultipartUpload(fileKey(parsed.folder, parsed.name), uploadId);
    const part = await mp.uploadPart(partNumber, body);
    return res.status(200).json({ etag: part.etag, partNumber });
  } catch {
    return httpErr(res, 400, 'UPLOAD_FAILED');
  }
});

/**
 * POST /media/multipart/complete { uploadId, key, parts: [{ partNumber, etag }] }
 * Chốt phiên multipart → object hoàn chỉnh trong R2. Trả { url, name }.
 */
mediaRouter.post('/media/multipart/complete', async (req: Request, res: Response) => {
  if (!requireTeacherOrAdmin(req, res)) return;
  const uploadId = String(req.body?.uploadId || '');
  const parsed = parseFileKey(req.body?.key);
  const rawParts = req.body?.parts;
  if (!uploadId || uploadId.length > 256 || !parsed || !Array.isArray(rawParts) || rawParts.length === 0 || rawParts.length > MULTIPART_MAX_PARTS) {
    return httpErr(res, 400, 'BAD_INPUT');
  }
  const parts: R2UploadedPart[] = [];
  for (const p of rawParts) {
    const n = parsePartNumber(p?.partNumber);
    const etag = typeof p?.etag === 'string' && p.etag ? p.etag : '';
    if (n === null || !etag) return httpErr(res, 400, 'BAD_INPUT');
    parts.push({ partNumber: n, etag });
  }
  parts.sort((a, b) => a.partNumber - b.partNumber);
  let bucket: R2Bucket;
  try {
    bucket = await getFilesBucket();
  } catch {
    return httpErr(res, 500, 'SERVER_NOT_CONFIGURED');
  }
  try {
    const mp = bucket.resumeMultipartUpload(fileKey(parsed.folder, parsed.name), uploadId);
    await mp.complete(parts);
    return res.status(200).json({ url: `/files/${parsed.folder}/${parsed.name}`, name: parsed.name });
  } catch {
    return httpErr(res, 400, 'UPLOAD_FAILED');
  }
});

/**
 * POST /media/multipart/abort { uploadId, key } — hủy phiên dở dang
 * (client gọi khi 1 part lỗi, để R2 không giữ part mồ côi tới 7 ngày).
 */
mediaRouter.post('/media/multipart/abort', async (req: Request, res: Response) => {
  if (!requireTeacherOrAdmin(req, res)) return;
  const uploadId = String(req.body?.uploadId || '');
  const parsed = parseFileKey(req.body?.key);
  if (!uploadId || uploadId.length > 256 || !parsed) {
    return httpErr(res, 400, 'BAD_INPUT');
  }
  let bucket: R2Bucket;
  try {
    bucket = await getFilesBucket();
  } catch {
    return httpErr(res, 500, 'SERVER_NOT_CONFIGURED');
  }
  try {
    const mp = bucket.resumeMultipartUpload(fileKey(parsed.folder, parsed.name), uploadId);
    await mp.abort();
    return res.status(200).json({ ok: true });
  } catch {
    return httpErr(res, 400, 'UPLOAD_FAILED');
  }
});
