/**
 * Upload media bài giảng qua API (R2 bucket `mamvan-files` trên
 * Cloudflare Workers — thay storage.ts Supabase GĐ2 và multer disk VPS GĐ3).
 *
 * - File ≤90MB: POST /api/media/upload, multipart FormData với field
 *   'file' + 'folder' (folder: 'videos' | 'thumbnails' | 'images' |
 *   'attachments'), kèm Bearer từ http.ts (getAccessToken). Trả về URL
 *   /files/... của server.
 * - File >90MB: edge Cloudflare chặn request qua Worker ở 100MB
 *   (Free/Pro) nên đi đường multipart: POST /api/media/multipart/init
 *   → từng part 10MB (POST /api/media/multipart/part, body nhị phân
 *   thô) → POST /api/media/multipart/complete. Xem api/routes/media.ts.
 * - KHÔNG import supabase, KHÔNG hardcode URL Supabase.
 * - Thất bại (mất mạng, HTTP lỗi) → fallback DataURL base64, cap 5 MB như
 *   cũ; file lớn hơn 5 MB mà upload lỗi thì báo lỗi rõ, không phình
 *   localStorage. File >90MB lỗi thì báo lỗi rõ (không DataURL được).
 */
import { API_BASE_URL, getAccessToken } from './http.ts';

export type LessonMediaFolder = 'videos' | 'thumbnails' | 'images' | 'attachments';

const MAX_DATAURL_BYTES = 5 * 1024 * 1024;

// Dưới giới hạn body 100MB của edge Cloudflare (Free/Pro) — file lớn
// hơn mốc này đi multipart từng chunk (xem uploadChunked bên dưới).
const SINGLE_SHOT_MAX_BYTES = 90 * 1024 * 1024;
// Mỗi part 10MB: ≥5MB tối thiểu của R2 multipart (trừ part cuối),
// << 100MB giới hạn body qua Worker.
const MULTIPART_PART_BYTES = 10 * 1024 * 1024;

function fileToDataUrl(file: File): Promise<string> {
  // DataURL dự phòng bị giới hạn 5MB: file lớn hơn sẽ phình localStorage
  // và làm trình duyệt treo — thà báo lỗi rõ ràng để GV dùng file nhỏ hơn.
  // Thông báo phải nói rõ nguyên nhân thật (tải lên máy chủ thất bại) chứ
  // không để người đọc tưởng 5MB là giới hạn chung của hệ thống.
  if (file.size > MAX_DATAURL_BYTES) {
    return Promise.reject(
      new Error(
        `Không tải được file "${file.name}" (${(file.size / 1024 / 1024).toFixed(1)}MB) lên máy chủ, mà chế độ lưu dự phòng chỉ nhận file tới 5MB. Hãy kiểm tra mạng, đăng nhập lại rồi thử tải lại, hoặc nén file nhỏ hơn.`
      )
    );
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function resolveUploadUrl(): string {
  const base = API_BASE_URL || '';
  return `${base}/api/media/upload`;
}

function authHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  const token = getAccessToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

/**
 * Upload file lớn (>90MB) từng chunk 10MB qua R2 multipart (server chỉ
 * làm trung gian từng part, không giữ cả file). Lỗi ở bước nào thì hủy
 * phiên dở dang (best-effort) rồi ném lỗi rõ — file lớn không DataURL
 * fallback được nên caller KHÔNG được nuốt lỗi này sang fallback.
 */
async function uploadChunked(file: File, folder: LessonMediaFolder): Promise<string> {
  const base = API_BASE_URL || '';
  const jsonHeaders = { ...authHeaders(), 'Content-Type': 'application/json' };
  const initRes = await fetch(`${base}/api/media/multipart/init`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ folder, filename: file.name, contentType: file.type || undefined, size: file.size }),
  });
  if (!initRes.ok) {
    throw new Error(`Không khởi tạo được phiên tải file lớn (HTTP ${initRes.status}).`);
  }
  const init = (await initRes.json()) as { uploadId?: string; key?: string; url?: string };
  if (!init.uploadId || !init.key || !init.url) {
    throw new Error('Máy chủ đã nhận file nhưng không trả về phiên tải lên dùng được.');
  }
  const { uploadId, key } = init;
  const totalParts = Math.ceil(file.size / MULTIPART_PART_BYTES);
  const parts: Array<{ partNumber: number; etag: string }> = [];
  try {
    for (let i = 0; i < totalParts; i++) {
      const start = i * MULTIPART_PART_BYTES;
      const chunk = file.slice(start, Math.min(start + MULTIPART_PART_BYTES, file.size));
      const partRes = await fetch(`${base}/api/media/multipart/part`, {
        method: 'POST',
        headers: {
          ...authHeaders(),
          'X-Upload-Id': uploadId,
          'X-Key': key,
          'X-Part-Number': String(i + 1),
          'Content-Type': 'application/octet-stream',
        },
        body: chunk,
      });
      if (!partRes.ok) {
        throw new Error(`Tải đoạn ${i + 1}/${totalParts} thất bại (HTTP ${partRes.status}).`);
      }
      const pj = (await partRes.json()) as { etag?: string };
      if (!pj?.etag) {
        throw new Error(`Đoạn ${i + 1}/${totalParts} không trả về etag.`);
      }
      parts.push({ partNumber: i + 1, etag: pj.etag });
    }
    const doneRes = await fetch(`${base}/api/media/multipart/complete`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ uploadId, key, parts }),
    });
    if (!doneRes.ok) {
      throw new Error(`Hoàn tất tải file lớn thất bại (HTTP ${doneRes.status}).`);
    }
    const done = (await doneRes.json()) as { url?: string };
    if (done?.url && (done.url.startsWith('/files/') || /^https?:\/\//i.test(done.url))) return done.url;
    throw new Error('Máy chủ đã nhận file nhưng không trả về đường dẫn /files/ dùng được.');
  } catch (err) {
    // Hủy phiên dở dang để R2 không giữ part mồ côi (lỗi abort không che lỗi gốc).
    try {
      await fetch(`${base}/api/media/multipart/abort`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ uploadId, key }),
      });
    } catch {
      /* ignore */
    }
    throw err;
  }
}

export async function uploadLessonMedia(
  file: File,
  folder: LessonMediaFolder
): Promise<string> {
  // File lớn: đi multipart từng chunk, KHÔNG qua single-shot (edge chặn
  // request >100MB) và KHÔNG fallback DataURL (file >5MB không nhét vừa).
  if (file.size > SINGLE_SHOT_MAX_BYTES) {
    return uploadChunked(file, folder);
  }

  const form = new FormData();
  // QUAN TRỌNG: server (busboy) cần field 'folder' TRƯỚC field 'file'
  // để biết thư mục đích trước khi file chảy vào R2 — gửi ngược thứ
  // tự sẽ bị từ chối folder không hợp lệ.
  form.append('folder', folder);
  form.append('file', file);

  try {
    const headers: Record<string, string> = {};
    const token = getAccessToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(resolveUploadUrl(), {
      method: 'POST',
      headers,
      body: form,
    });
    if (!res.ok) {
      console.warn(
        '[ApiStorage] Lỗi tải file lên /api/media/upload (HTTP',
        res.status,
        '), chuyển sang DataURL dự phòng.'
      );
      return fileToDataUrl(file);
    }
    const text = await res.text().catch(() => '');
    let url: string | undefined;
    if (text) {
      try {
        const json = JSON.parse(text);
        if (typeof json === 'string') url = json;
        else if (json && typeof json === 'object') {
          url = json.url || json.path || json.fileUrl || json.location || undefined;
        }
      } catch {
        // Trả về text thuần (chính là URL).
        url = text.trim();
      }
    }
    if (url && (url.startsWith('/files/') || /^https?:\/\//i.test(url))) return url;
    // Upload thành công nhưng server không trả về URL dùng được: không
    // lặng lẽ đổi sang DataURL (sẽ lệch tham chiếu file) — báo lỗi rõ.
    throw new Error('Máy chủ đã nhận file nhưng không trả về đường dẫn /files/ dùng được.');
  } catch (err: any) {
    if (err instanceof Error && /không trả về đường dẫn/.test(err.message)) throw err;
    console.warn('[ApiStorage] Ngoại lệ khi upload, fallback sang DataURL:', err?.message);
    return fileToDataUrl(file);
  }
}
