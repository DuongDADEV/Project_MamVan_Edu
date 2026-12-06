# Mầm Văn — MySQL → D1 migrations

Nguồn: backup `mamvan-migration/mamvan-20261126.utf8.sql` — MySQL dump 10.13,
DB `mamvan`, MySQL 8.0.41, ngày 26/11/2026. VPS MySQL đã chết 2026-12-03 nên
dữ liệu sau 26/11 đã mất; đây là snapshot cuối cùng.

## Số liệu dump (đếm bằng parser, không phải grep thô)

| | Dump | D1 |
|---|---|---|
| Bảng CREATE TABLE | 31 | 31 |
| Câu INSERT | 22 | 22 file seed → 508 câu INSERT (1 dòng/câu) |
| Dòng dữ liệu | 1070 | 508 |

Lệch duy nhất: **refresh_tokens 562 dòng KHÔNG seed** — đó là hash của
refresh-token phiên đăng nhập cũ, không có giá trị migration và không nên
commit lên repo. Schema bảng vẫn được tạo. 9 bảng còn lại có 0 dòng trong
dump (activity_questions, assistant_chat_messages, dim_date,
learning_activities, reward_requests, reward_tiers,
student_activity_progress, system_settings, video_lessons_backup_20261027).

Chi tiết từng bảng (dump → seed): ai_settings 6→6, ai_sources 2→2,
ai_usage 86→86, answer_reviews 3→3, assignment_questions 13→13,
assignment_targets 16→16, assignments 5→5, attempt_answers 85→85,
attempts 25→25, classes 4→4, essay_submissions 15→15, questions 81→81,
quizzes 36→36, student_sessions 20→20, student_states 12→12, students 12→12,
teachers 6→6, theory_lessons 11→11, topics 26→26, users 33→33,
video_lessons 11→11, refresh_tokens 562→0 (cố ý bỏ).

## File

- `0001_schema.sql` — DDL 31 bảng, 35 CREATE INDEX. Không chứa dữ liệu.
- `0002_seed.sql` — dữ liệu seed, thứ tự topological theo FK nên chạy được
  cả khi `PRAGMA foreign_keys` bật.
- **Giới hạn 100KB/câu của D1** (docs chính thức): 1 dòng seed
  (`ai_sources` id `src_file_1793635949343`, cột `content` 194.007 byte
  UTF-8 — text trích từ file .docx "VĂN 7.BÀI 1.docx") vượt giới hạn nên
  script sinh INSERT với `content=''` + 3 câu UPDATE nối thêm từng chunk
  ≤80KB (`content = content || '<chunk>'`). Nội dung giữ nguyên từng byte
  (đã verify: `length(content)` trong D1 local = 124.199 ký tự, khớp dump);
  file seed có 508 INSERT + 3 UPDATE (+ 3 PRAGMA).

## Quy tắc convert (xem `scripts/dump-to-d1.py`)

- int/tinyint/bigint → INTEGER; varchar/char/text/mediumtext/json → TEXT;
  decimal → NUMERIC; date/datetime/timestamp → TEXT (giữ nguyên chuỗi
  `YYYY-MM-DD HH:MM:SS[.ffffff]`).
- Không có cột ENUM nào trong dump — role/status dùng CHECK constraint,
  giữ nguyên (đã strip charset introducer `_utf8mb4`/`_cp850`).
- `AUTO_INCREMENT` chỉ có ở `assistant_chat_messages.seq`, mà cột này KHÔNG
  phải PK nên SQLite không tự tăng được → giữ INTEGER thường, **app phải tự
  gán seq** (vd `MAX(seq)+1`) hoặc bỏ qua cột này.
- `DEFAULT (uuid())` → biểu thức uuid SQLite; `json_object()` → `'{}'`,
  `json_array()` → `'[]'`; `ON UPDATE CURRENT_TIMESTAMP` bị bỏ (SQLite
  không hỗ trợ — app tự cập nhật `updated_at`); `DEFAULT ((now() +
  interval 3 day))` ở `teachers.trial_expires_at` bị bỏ.
- UNIQUE KEY → UNIQUE(...); KEY (...) → CREATE INDEX; FOREIGN KEY giữ
  nguyên kèm ON DELETE CASCADE/SET NULL. Chạy `PRAGMA foreign_keys = ON`
  khi dùng DB này.
- 3 giá trị DEFAULT trong dump đã bị mojibake từ gốc (DB cũ ghi UTF-8 qua
  connection sai charset): `classes.grade`, `teachers.school`,
  `teachers.subject`. Giữ nguyên theo dump cho trung thực; sửa ở tầng app
  nếu cần, đừng sửa tay trong file này (sẽ bị ghi đè khi chạy lại script).

## Bí mật trong seed

- `ai_settings` row `ai_keys` chỉ chứa key của **gemini** và **workersai**
  (groq/openrouter chỉ xuất hiện ở `ai_chain`/`ai_enabled`/`models` dưới
  dạng tên provider + tên model, KHÔNG có key thật trong dump).
- Trong seed, mọi giá trị key AI thật đã thay bằng placeholder
  `__REPLACE_ME_GEMINI__`, `__REPLACE_ME_WORKERSAI__`,
  `__REPLACE_ME_WORKERSAI_ACCOUNT_ID__`. Xem
  `scripts/seed-secrets-LOCAL.md` để import key thật riêng lúc deploy.
- `JWT_SECRET` và `PASSWORD_VIEW_KEY` **không có** trong dump (đã kiểm tra
  bằng đếm chuỗi, không phải đoán).
- `teachers.gemini_api_key`: cả 6 dòng đều trống trong dump.
- `users.encrypted_password` (33/33) và `students.password_enc` (12/12)
  là hash/mã hoá mật khẩu đăng nhập — giữ nguyên để tài khoản cũ vẫn đăng
  nhập được sau migration. Nếu repo này thành public, phải rotate toàn bộ.

## Chạy lại / verify

```bash
# Sinh lại cả 2 file từ dump gốc (ghi đè migrations/*.sql)
python3 scripts/dump-to-d1.py \
  --dump ~/workspace/mamvan-migration/mamvan-20261126.utf8.sql \
  --out-dir migrations

# Verify local bằng SQLite (không cần Cloudflare/D1 thật)
python3 - <<'EOF'
import sqlite3
con = sqlite3.connect(':memory:')
con.execute("PRAGMA foreign_keys = ON")
con.executescript(open('migrations/0001_schema.sql').read())
con.executescript(open('migrations/0002_seed.sql').read())
print("tables:", con.execute(
  "SELECT COUNT(*) FROM sqlite_master WHERE type='table'"
  " AND name NOT LIKE 'sqlite_%'").fetchone()[0])
print("rows:", con.execute(
  "SELECT SUM(n) FROM (SELECT COUNT(*) n FROM ai_settings UNION ALL "
  "SELECT COUNT(*) FROM questions)").fetchone()[0], "(kiểm tra từng bảng khi cần)")
print("fk check:", con.execute("PRAGMA foreign_key_check").fetchall() or "clean")
EOF
```

Kết quả verify ngày 2026-12-06: 31 bảng, 508 dòng, `foreign_key_check`
clean, `integrity_check` ok — khớp 100% với dump trừ refresh_tokens
(562 dòng bỏ có chủ ý). Verify lại bằng D1 local thật
(`wrangler d1 migrations apply mamvan --local`): 0001 ✅, 0002 ✅
(515 commands); đếm lại users 33, topics 26, teachers 6, attempts 25,
questions 81, ai_sources 2, ai_settings 6, refresh_tokens 0;
`length(content)` của dòng ai_sources lớn = 124.199, khớp dump.

## Deploy lên D1 thật (khi cần, chưa làm)

```bash
# 1. Tạo D1 (1 lần duy nhất)
npx wrangler d1 create mamvan
# 2. Chạy migration local trước rồi remote
npx wrangler d1 migrations apply mamvan --local
npx wrangler d1 migrations apply mamvan --remote
# 3. Import key AI thật RIÊNG (file local, không commit) — xem
#    scripts/seed-secrets-LOCAL.md
```
