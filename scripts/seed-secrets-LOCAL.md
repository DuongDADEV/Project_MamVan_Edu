# Seed secrets — HƯỚNG DẪN LOCAL (không chứa giá trị thật)

File này chỉ nói **lấy key thật từ đâu và import như thế nào**. Nó không chứa
bất kỳ giá trị key/token/mật khẩu nào, và không bao giờ được chứa.

## Key nào đang là placeholder trong `migrations/0002_seed.sql`

| Placeholder trong seed | Key thật nằm ở đâu |
|---|---|
| `__REPLACE_ME_GEMINI__` | Dump gốc `~/workspace/mamvan-migration/mamvan-20261126.utf8.sql`, bảng `ai_settings`, row `key='ai_keys'`, JSON field `gemini` |
| `__REPLACE_ME_WORKERSAI__` | Cùng row `ai_keys`, JSON field `workersai` |
| `__REPLACE_ME_WORKERSAI_ACCOUNT_ID__` | Cùng bảng `ai_settings`, row `key='workersai_account_id'` (giá trị là chuỗi JSON) |

Lưu ý: **groq / openrouter không có key trong dump** — dump chỉ có tên
provider trong `ai_chain` / `ai_enabled` / `models`. Muốn bật 2 leg này thì
lấy key từ nơi khác (dashboard Groq / OpenRouter của chủ dự án), không tìm
trong dump.

`JWT_SECRET` và `PASSWORD_VIEW_KEY` cũng **không có** trong dump — chúng sống
ở `.env` của server cũ (nằm trong `app-live.zip`, không giải nén/đọc ở đây).
Khi deploy Worker mới thì sinh `JWT_SECRET` mới, đặt `PASSWORD_VIEW_KEY` mới.

## Cách import key thật (lúc deploy, làm trên máy local của bạn)

**Không sửa `0002_seed.sql`, không commit file chứa key thật.**

1. Trích key từ dump gốc ra file local tạm (file này KHÔNG commit —
   kiểm tra `git status` trước khi commit bất cứ thứ gì):

```bash
python3 - <<'EOF'
import re, json
data = open('/home/hatch/workspace/mamvan-migration/mamvan-20261126.utf8.sql',
            encoding='utf-8').read()
# Lấy row ai_keys, chỉ in ra file local — KHÔNG in ra terminal/log
m = re.search(r"\('ai_keys','((?:[^'\\]|\\.)*)',", data)
def unesc(s):
    out, i = [], 0
    mp = {"n": "\n", "r": "\r", "t": "\t", "0": "\0", "'": "'", '"': '"', "\\": "\\"}
    while i < len(s):
        if s[i] == "\\" and i + 1 < len(s):
            out.append(mp.get(s[i+1], s[i+1])); i += 2
        else:
            out.append(s[i]); i += 1
    return "".join(out)
keys = json.loads(unesc(m.group(1)))
m2 = re.search(r"\('workersai_account_id','((?:[^'\\]|\\.)*)',", data)
acc = json.loads(unesc(m2.group(1)))
with open('/tmp/mamvan-secrets.sql', 'w') as f:
    f.write("UPDATE ai_settings SET value = json_object(\n")
    f.write("  'gemini', '{}',\n".format(keys['gemini'].replace("'", "''")))
    f.write("  'workersai', '{}'\n".format(keys['workersai'].replace("'", "''")))
    f.write(") WHERE key = 'ai_keys';\n")
    f.write("UPDATE ai_settings SET value = '{}' WHERE key = 'workersai_account_id';\n"
            .format(json.dumps(acc).replace("'", "''")))
print("wrote /tmp/mamvan-secrets.sql (LOCAL ONLY, delete after use)")
EOF
```

2. Import file đó vào D1 (local trước, remote sau — file chỉ tồn tại ở
   `/tmp`, không nằm trong repo):

```bash
npx wrangler d1 execute mamvan --local  --file /tmp/mamvan-secrets.sql
npx wrangler d1 execute mamvan --remote --file /tmp/mamvan-secrets.sql
```

3. Xoá file tạm + kiểm tra (chỉ kiểm tra placeholder đã biến mất, không in
   giá trị ra):

```bash
rm /tmp/mamvan-secrets.sql
npx wrangler d1 execute mamvan --local --command \
  "SELECT key, value LIKE '%__REPLACE_ME__%' AS still_placeholder FROM ai_settings;"
# still_placeholder phải = 0 cho cả 2 row ai_keys và workersai_account_id
```

## Quy tắc an toàn

- Không bao giờ paste key thật vào chat, log, issue, hay file trong repo.
- File `/tmp/mamvan-secrets.sql` phải xoá ngay sau khi import xong.
- Nếu lỡ commit key thật: rotate key đó ngay ở dashboard provider
  (Gemini / Cloudflare), rồi mới xoá khỏi git history.
