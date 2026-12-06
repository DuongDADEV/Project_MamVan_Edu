/**
 * D1 — DB layer dùng chung cho mọi route API (Cloudflare Workers).
 *
 * Thay pool mysql2 (VPS-only) bằng D1 binding `env.DB` (D1Database).
 * Interface Db giữ nguyên { query, execute } nên các route không phải
 * sửa chữ ký — chỉ SQL bên trong route đổi dialect (xem từng route).
 *
 * CÁCH LẤY BINDING (quan trọng — theo api/worker.ts):
 *   - Đường chính: `env.DB` từ module 'cloudflare:workers', đọc TẠI
 *     LÚC GỌI (per-request). KHÔNG cache D1Database vào biến module
 *     và KHÔNG đọc app.locals.DB: một isolate phục vụ nhiều request
 *     song song, giá trị cache/locals có thể là của request khác.
 *   - Import 'cloudflare:workers' là DYNAMIC + lazy (chỉ khi query
 *     đầu tiên chạy): module này chỉ tồn tại trong workerd — import
 *     tĩnh ở đầu file sẽ làm `tsx api/server.ts` (dev local, Node
 *     thuần) chết ngay lúc load. Dynamic import ngoài Workers sẽ
 *     throw, và getD1Database() báo lỗi rõ thay vì crash import.
 *   - `setD1Database()` chỉ là cửa thoát cho test/tooling ngoài
 *     Workers (vd script kiểm thử gọi trực tiếp): production KHÔNG
 *     dùng — worker entry không cần gọi nó.
 *
 * D1 KHÁC MySQL Ở NHỮNG ĐIỂM SAU (route phải biết):
 *   - Không có kiểu JSON/DATETIME thật: mọi cột lưu TEXT. Cột JSON
 *     luôn về dạng chuỗi → parseJson/parseDbJson parse từ chuỗi
 *     (không còn nhánh "mysql2 đã parse sẵn object"). Cột DATETIME
 *     luôn về dạng chuỗi 'YYYY-MM-DD HH:MM:SS' (không còn Date).
 *   - `query` trả rows (mảng) qua .all(); `execute` trả header dạng
 *     mysql2 OkPacket { affectedRows, insertId } — map từ
 *     D1Result.meta { changes, last_row_id }. Route nào đọc
 *     result.affectedRows (vd teachers PATCH/DELETE, adminUsers
 *     reset-password) giữ nguyên cách đọc.
 *   - Param `undefined` bị D1 từ chối → đổi thành null. boolean →
 *     1/0 (khớp MySQL TINYINT). Date → chuỗi toMySQLDatetime.
 *   - 1 prepare = 1 câu lệnh duy nhất: D1 từ chối chuỗi SQL chứa
 *     nhiều câu (dấu ';' nối câu). Grep toàn api/ đã xác nhận không
 *     còn câu gộp (2026-12-06).
 *   - Datetime lưu UTC dạng TEXT, so sánh lexicographic vẫn đúng
 *     thứ tự thời gian. Không có session timezone (bỏ pool.on
 *     SET time_zone của bản MySQL); mọi hàm giờ trong SQL dùng
 *     CURRENT_TIMESTAMP = UTC, xem các route.
 *
 * TRANSACTION (xem withTransaction bên dưới): D1 không có BEGIN /
 * COMMIT tương tác — chỉ có .batch() nguyên tử. withTransaction giữ
 * được: (a) tất cả write trong 1 batch, commit hoặc rollback toàn
 * bộ; (b) fn throw → không ghi gì (tương đương rollback); (c) cờ
 * isTxDb để helper không mở transaction lồng. KHÔNG giữ được:
 * (a) SELECT ... FOR UPDATE (SQLite không có khóa dòng — đã bỏ ở
 * xp.ts); (b) đọc trong transaction KHÔNG thấy write đã xếp hàng
 * trong cùng transaction (write chỉ chạy ở cuối, lúc batch) — các
 * route đọc-lại-sau-ghi trong cùng tx đã được sửa để tính từ giá
 * trị JS đã biết, xem ghi chú ở từng route.
 */

export interface Db {
  query: <T = any>(sql: string, params?: any[]) => Promise<T>;
  execute: <T = any>(sql: string, params?: any[]) => Promise<T>;
}

/** D1Result.meta của 1 câu trong batch — dùng để điền placeholder. */
interface D1WriteMeta {
  changes: number;
  last_row_id: number | string | null;
}

/**
 * Header ghi dạng mysql2 OkPacket mà execute() trả về. Trong
 * transaction, affectedRows/insertId chỉ có giá trị THẬT sau khi
 * withTransaction chạy batch xong (xem withTransaction); code trong
 * callback KHÔNG được đọc 2 trường này ngay sau await execute —
 * chỉ được trả chúng ra ngoài để caller đọc sau khi transaction xong
 * (đúng pattern adminUsers reset-password đang dùng).
 */
export interface D1ExecuteResult {
  affectedRows: number | undefined;
  insertId: number | string | null;
  changedRows: number | undefined;
}

let d1Override: D1Database | null = null;
let cfWorkersModule: Promise<any> | null = null;

/**
 * Cửa thoát cho test/tooling ngoài Workers: ép Db dùng 1 D1Database
 * cụ thể. Production không gọi hàm này (xem header file).
 */
export function setD1Database(binding: D1Database | null): void {
  d1Override = binding;
}

/** D1Database của request hiện tại (throw rõ khi chưa có binding). */
export async function getD1Database(): Promise<D1Database> {
  if (d1Override) return d1Override;
  try {
    if (!cfWorkersModule) cfWorkersModule = import('cloudflare:workers');
    const mod = await cfWorkersModule;
    const db = (mod as any)?.env?.DB as D1Database | undefined;
    if (!db) throw new Error('D1_BINDING_MISSING');
    return db;
  } catch (err: any) {
    if (err?.message === 'D1_BINDING_MISSING') throw err;
    throw new Error(
      'D1_BINDING_MISSING: env.DB (D1) is not available in this runtime — ' +
        'run under wrangler/workerd, or call setD1Database() in tests'
    );
  }
}

/** Type-guard cho Node Buffer (không dùng Buffer global trực tiếp để tránh phụ thuộc kiểu Node). */
function isNodeBuffer(v: unknown): v is { toString(encoding: string): string } {
  const B = (globalThis as any).Buffer;
  return typeof B?.isBuffer === 'function' && B.isBuffer(v);
}

/** Chuẩn hóa param cho D1 bind: undefined → null, boolean → 1/0, Date → TEXT UTC. */
function toD1Params(params?: any[]): any[] {
  return (params ?? []).map((p) => {
    if (p === undefined) return null;
    if (typeof p === 'boolean') return p ? 1 : 0;
    if (p instanceof Date) return toMySQLDatetime(p);
    if (isNodeBuffer(p)) {
      const ab = p as unknown as { buffer: ArrayBufferLike; byteOffset: number; byteLength: number };
      return ab.buffer.slice(ab.byteOffset, ab.byteOffset + ab.byteLength);
    }
    return p;
  });
}

async function d1Query<T>(sql: string, params?: any[]): Promise<T> {
  const d1 = await getD1Database();
  const res = await d1
    .prepare(sql)
    .bind(...toD1Params(params))
    .all();
  if (!res.success) throw new Error(res.error || 'D1_QUERY_FAILED');
  return (res.results ?? []) as T;
}

async function d1Execute(sql: string, params?: any[]): Promise<D1ExecuteResult> {
  const d1 = await getD1Database();
  const res = await d1
    .prepare(sql)
    .bind(...toD1Params(params))
    .run();
  if (!res.success) throw new Error(res.error || 'D1_EXECUTE_FAILED');
  return toExecuteResult(res.meta);
}

function toExecuteResult(meta: { changes?: number; last_row_id?: number | string | null } | undefined): D1ExecuteResult {
  return {
    affectedRows: meta?.changes ?? 0,
    insertId: meta?.last_row_id ?? null,
    changedRows: meta?.changes ?? 0,
  };
}

/** Db gắn với D1 binding của request — dùng cho các câu đọc/ghi đơn lẻ, không cần transaction. */
export const db: Db = {
  query: async <T = any>(sql: string, params?: any[]): Promise<T> => d1Query<T>(sql, params),
  execute: async <T = any>(sql: string, params?: any[]): Promise<T> =>
    d1Execute(sql, params) as T,
};

export async function query<T = any>(sql: string, params?: any[]): Promise<T> {
  return db.query<T>(sql, params);
}

export async function execute<T = any>(sql: string, params?: any[]): Promise<T> {
  return db.execute<T>(sql, params);
}

const TX_MARKER = '__mamvanTx';

/** True khi Db này đang chạy trong 1 transaction của withTransaction. */
export function isTxDb(candidate: Db): boolean {
  return !!(candidate as any)[TX_MARKER];
}

/**
 * Chạy fn trong 1 "transaction" D1: mọi tx.execute chỉ XẾP HÀNG câu
 * write; tx.query đọc TRỰC TIẾP từ D1 (thấy dữ liệu đã commit, KHÔNG
 * thấy write đã xếp hàng trong cùng transaction). Khi fn xong, toàn
 * bộ hàng đợi chạy trong 1 lần db.batch() — nguyên tử: 1 câu lỗi thì
 * cả batch rollback. fn throw → hàng đợi bị bỏ, không ghi gì
 * (tương đương rollback). Db truyền vào fn đã gắn cờ TX_MARKER để
 * các helper (vd xp.ts) biết là KHÔNG tự mở transaction lồng mà
 * chạy thẳng trên tx này.
 *
 * GIỚI HẠN ĐÃ BIẾT (không giấu):
 *  - Không có khóa dòng: SELECT ... FOR UPDATE không tồn tại trên
 *    D1/SQLite. xp.ts đã bỏ FOR UPDATE — chống cộng trùng XP chỉ
 *    còn dựa vào idempotency key trong xp_logs (đọc-sửa-ghi không
 *    còn khóa): 2 request song song CÙNG key có thể cùng đọc state
 *    cũ rồi cùng cộng (double-award). Hiếm (cần đúng cùng lúc +
 *    cùng học sinh + cùng key) nhưng không còn bị chặn tuyệt đối
 *    như bản MySQL.
 *  - Đọc-sau-ghi trong cùng tx thấy dữ liệu CŨ: các route đã được
 *    sửa để không đọc lại hàng vừa ghi (xem ghi chú D1 ở từng
 *    route). Route nào sau này viết thêm đọc-sau-ghi trong tx sẽ
 *    đọc nhầm dữ liệu cũ — phải tính từ giá trị JS đã biết.
 *  - tx.execute trả placeholder có affectedRows = undefined cho tới
 *    khi batch chạy xong; withTransaction ĐIỀN giá trị thật vào
 *    đúng object placeholder đó sau batch, nên caller đọc
 *    affectedRows SAU khi withTransaction resolve vẫn thấy số thật
 *    (adminUsers reset-password dựa vào đó). Đọc affectedRows
 *    TRONG callback, ngay sau await tx.execute, vẫn là undefined.
 *  - Batch: tài liệu D1 hiện tại (limits, cập nhật 2026-10-30)
 *    không ghi giới hạn số câu/batch; các nguồn cũ ghi 100 câu.
 *    Mọi transaction hiện tại xếp tối đa ~15 câu nên 1 batch là
 *    đủ; nếu sau này có tx xếp >100 câu thì chia nhỏ sẽ MẤT tính
 *    nguyên tử liên-chunk — lúc đó phải tách transaction, không
 *    được tự chia batch lặng lẽ.
 */
export async function withTransaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
  const d1 = await getD1Database();
  const queue: { sql: string; params: any[]; slot: D1ExecuteResult }[] = [];
  const tx: Db = {
    query: async <T = any>(sql: string, params?: any[]): Promise<T> => {
      const res = await d1
        .prepare(sql)
        .bind(...toD1Params(params))
        .all();
      if (!res.success) throw new Error(res.error || 'D1_QUERY_FAILED');
      return (res.results ?? []) as T;
    },
    execute: async <T = any>(sql: string, params?: any[]): Promise<T> => {
      // Chưa chạy: chỉ xếp hàng + trả placeholder; giá trị thật
      // được điền vào slot này sau khi batch() xong (xem dưới).
      const slot: D1ExecuteResult = {
        affectedRows: undefined,
        insertId: null,
        changedRows: undefined,
      };
      queue.push({ sql, params: toD1Params(params), slot });
      return slot as T;
    },
  };
  (tx as any)[TX_MARKER] = true;
  const result = await fn(tx);
  if (queue.length) {
    const stmts = queue.map((q) => d1.prepare(q.sql).bind(...q.params));
    const results = await d1.batch(stmts);
    for (let i = 0; i < queue.length; i++) {
      const r = results[i];
      if (!r.success) throw new Error(r.error || 'D1_BATCH_FAILED');
      const filled = toExecuteResult(r.meta as D1WriteMeta | undefined);
      queue[i].slot.affectedRows = filled.affectedRows;
      queue[i].slot.insertId = filled.insertId;
      queue[i].slot.changedRows = filled.changedRows;
    }
  }
  return result;
}

/**
 * Parse 1 cột JSON từ D1: SQLite không có kiểu JSON — cột JSON luôn
 * về dạng TEXT (chuỗi JSON nguyên văn). Trả fallback khi giá trị
 * null/undefined, sai kiểu, hoặc chuỗi JSON hỏng — không bao giờ
 * throw, để route tự quyết khi dữ liệu hỏng.
 */
export function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') {
    if (isNodeBuffer(value)) {
      const buf: { toString(encoding: string): string } = value;
      try {
        return JSON.parse(buf.toString('utf8')) as T;
      } catch {
        return fallback;
      }
    }
    return value as T;
  }
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

/** Chuẩn hóa giá trị ghi vào cột JSON: luôn ghi chuỗi JSON (hoặc NULL). */
export function toJson(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return JSON.stringify(value);
}

/**
 * Chuẩn hóa giá trị ghi vào cột DATETIME (D1 lưu TEXT dạng
 * 'YYYY-MM-DD HH:MM:SS', UTC). Giữ nguyên tên + format cũ
 * (toMySQLDatetime) để route không phải sửa — so sánh TEXT theo
 * thứ tự lexicographic vẫn đúng thứ tự thời gian.
 * Bối cảnh (bug GĐ4, 2026-10-27): chuỗi ISO-8601 kèm 'Z'
 * ('2026-10-27T21:07:30.721Z') bị MySQL strict mode từ chối
 * (Incorrect datetime value) → handler không có try/catch →
 * rejection không được bắt → Node crash → Caddy 502. SQLite TEXT
 * không từ chối ISO, nhưng chuẩn hóa về 1 format duy nhất vẫn cần
 * để so sánh chuỗi và hiển thị nhất quán.
 */
export function toMySQLDatetime(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return value.toISOString().slice(0, 19).replace('T', ' ');
  }
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?(\.\d+)?$/.test(s)) {
    return s.length === 16 ? s + ':00' : s;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s + ' 00:00:00';
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Parse 1 giá trị cột JSON từ D1 — KHÁC parseJson ở chỗ KHÔNG bao
 * giờ parse lại một chuỗi đã là giá trị thật.
 *
 * Bản MySQL: mysql2 tự parse cột JSON (object về object, chuỗi JSON
 * "..." về chuỗi TRẦN mất dấu ngoặc) nên hàm này phải phân biệt
 * chuỗi-trần với chuỗi-JSON. Bản D1: cột JSON luôn về TEXT nguyên
 * văn (kèm dấu ngoặc kép nếu là chuỗi JSON) nên nhánh parse theo
 * ký tự đầu ({, [, ") vẫn đúng, còn chuỗi trần không bắt đầu bằng
 * 3 ký tự đó được trả nguyên — hành vi giữ nguyên cho mọi caller
 * (ai_settings, ai/chat, ai-test, health, aiKeys).
 */
export function parseDbJson(value: unknown): any {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const t = value.trim();
    if (t.startsWith('{') || t.startsWith('[') || t.startsWith('"')) {
      try {
        return JSON.parse(value);
      } catch {
        return value;
      }
    }
    return value;
  }
  if (isNodeBuffer(value)) {
    const buf: { toString(encoding: string): string } = value;
    try {
      return JSON.parse(buf.toString('utf8'));
    } catch {
      return null;
    }
  }
  if (typeof value === 'object') return value;
  return value;
}
