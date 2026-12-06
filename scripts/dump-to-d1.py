#!/usr/bin/env python3
"""Convert a MySQL dump of MamVan (mamvan-20261126.utf8.sql) into D1/SQLite
migrations: 0001_schema.sql (DDL only) + 0002_seed.sql (data).

Usage:
    python3 scripts/dump-to-d1.py [--dump PATH] [--out-dir migrations]

Rules (see migrations/README.md for the full story):
  * MySQL types -> SQLite: int/tinyint/bigint -> INTEGER, varchar/char/text/
    mediumtext/json -> TEXT, decimal -> NUMERIC, date/datetime/timestamp -> TEXT.
  * ENUM does not occur in this dump (role/status are CHECK constraints).
  * AUTO_INCREMENT only exists on assistant_chat_messages.seq, which is NOT
    a primary key, so it becomes a plain INTEGER (SQLite AUTOINCREMENT only
    works on INTEGER PRIMARY KEY). The app must assign seq explicitly.
  * DEFAULT (uuid()) -> SQLite uuid expression; json_object()/json_array()
    defaults -> '{}' / '[]'; ON UPDATE CURRENT_TIMESTAMP dropped.
  * Plain KEY (...) -> CREATE INDEX after the table.
  * SECRET SAFETY: values of AI keys are NEVER written to the seed. The
    ai_settings 'ai_keys' row and 'workersai_account_id' row, and any
    non-empty teachers.gemini_api_key, are replaced with
    __REPLACE_ME_<NAME>__ placeholders. See scripts/seed-secrets-LOCAL.md.
  * refresh_tokens rows are NOT seeded (562 stale session-token hashes, no
    migration value). The table schema is still created.
  * Seed INSERTs are emitted in topological (FK-safe) order, one row per
    statement, with an explicit column list.
  * D1 LIMIT (official docs, developers.cloudflare.com/d1/platform/limits):
    maximum SQL statement length is 100,000 bytes — per statement, even
    inside a batch. One seed row (ai_sources.content, a ~194KB .docx
    extract) exceeds that, so any INSERT over 90,000 bytes is rewritten
    as INSERT-with-empty-string + follow-up UPDATEs that append the value
    in <=80KB chunks (col = col || '<chunk>'). Row content is preserved
    byte-for-byte; only the statement shape changes.
"""
import argparse
import json
import re
import sys
from collections import defaultdict

# ---------------------------------------------------------------------------
# secret handling -- NAMES ONLY, never values
# ---------------------------------------------------------------------------
# ai_settings rows whose JSON value holds provider API keys -> placeholder per provider
AI_KEYS_ROW = "ai_keys"
# ai_settings rows whose whole value is a secret/account id -> placeholder
SECRET_VALUE_ROWS = {
    "workersai_account_id": "__REPLACE_ME_WORKERSAI_ACCOUNT_ID__",
}
# per-column redaction: (table, column) -> placeholder used when value non-empty
COLUMN_REDACT = {
    ("teachers", "gemini_api_key"): "__REPLACE_ME_GEMINI__",
}
# tables whose DATA is skipped entirely (schema still created)
SKIP_DATA_TABLES = {"refresh_tokens"}

UUID_EXPR = (
    "(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2)))"
    " || '-4' || substr(lower(hex(randomblob(2))), 2)"
    " || '-' || substr('ab89', 1 + (abs(random()) % 4), 1)"
    " || substr(lower(hex(randomblob(2))), 2)"
    " || '-' || lower(hex(randomblob(6))))"
)

# D1 maximum SQL statement length is 100,000 bytes (official D1 limits).
# Stay under it with margin; chunks are sized so each UPDATE stays under
# MAX_STMT_BYTES too.
MAX_STMT_BYTES = 90_000
CHUNK_BYTES = 80_000

TYPE_MAP = {
    "INT": "INTEGER", "TINYINT": "INTEGER", "SMALLINT": "INTEGER",
    "MEDIUMINT": "INTEGER", "BIGINT": "INTEGER",
    "VARCHAR": "TEXT", "CHAR": "TEXT", "TEXT": "TEXT",
    "MEDIUMTEXT": "TEXT", "LONGTEXT": "TEXT", "JSON": "TEXT",
    "DECIMAL": "NUMERIC", "NUMERIC": "NUMERIC",
    "FLOAT": "REAL", "DOUBLE": "REAL",
    "DATE": "TEXT", "DATETIME": "TEXT", "TIMESTAMP": "TEXT",
    "BLOB": "BLOB", "LONGBLOB": "BLOB", "MEDIUMBLOB": "BLOB",
}


def read_dump(path):
    """Dump is UTF-8 (converted from a UTF-16 original); try UTF-8 first."""
    try:
        with open(path, encoding="utf-8-sig") as f:
            return f.read()
    except UnicodeDecodeError:
        with open(path, encoding="utf-16") as f:
            return f.read()


def strip_charset_introducers(sql):
    return re.sub(r"_(?:cp850|utf8mb4|utf8|latin1)'", "'", sql)


def split_top_level(body):
    """Split a comma list at depth 0, respecting '...' literals and (...)."""
    parts, depth, in_str, esc, cur = [], 0, False, False, ""
    for c in body:
        if in_str:
            cur += c
            if esc:
                esc = False
            elif c == "\\":
                esc = True
            elif c == "'":
                in_str = False
        else:
            if c == "'":
                in_str = True
                cur += c
            elif c == "(":
                depth += 1
                cur += c
            elif c == ")":
                depth -= 1
                cur += c
            elif c == "," and depth == 0:
                parts.append(cur.strip())
                cur = ""
            else:
                cur += c
    if cur.strip():
        parts.append(cur.strip())
    return parts


def parse_string_literal(tok):
    """Parse a MySQL '...' literal -> python str (MySQL backslash escapes)."""
    assert tok.startswith("'") and tok.endswith("'"), tok[:60]
    s = tok[1:-1]
    out, i = [], 0
    esc_map = {"n": "\n", "r": "\r", "t": "\t", "0": "\0", "b": "\b",
               "Z": "\x1a", "%": "%", "_": "_", "'": "'", '"': '"', "\\": "\\"}
    while i < len(s):
        c = s[i]
        if c == "\\" and i + 1 < len(s):
            out.append(esc_map.get(s[i + 1], s[i + 1]))
            i += 2
        else:
            out.append(c)
            i += 1
    return "".join(out)


def sqlite_literal(value):
    """python str -> SQLite '...' literal ('' doubling, no backslashes)."""
    return "'" + value.replace("'", "''") + "'"


def convert_value_token(tok):
    """One MySQL value token -> SQLite literal (NULL / number / string)."""
    if tok == "NULL":
        return "NULL"
    if re.fullmatch(r"-?\d+(\.\d+)?", tok):
        return tok
    if tok.startswith("'"):
        return sqlite_literal(parse_string_literal(tok))
    # bare words (TRUE/FALSE etc.) -- pass through uppercased
    return tok.upper()


# ---------------------------------------------------------------------------
# schema conversion
# ---------------------------------------------------------------------------
def parse_create_tables(data):
    tables = []  # (name, [column names], [raw body items], fk refs)
    for m in re.finditer(r"CREATE TABLE `?(\w+)`?\s*\((.*?)\)\s*ENGINE[^;]*;",
                         data, re.S):
        name, body = m.group(1), m.group(2)
        items = split_top_level(body)
        cols = []
        for it in items:
            cm = re.match(r"`(\w+)`", it)
            if cm:
                cols.append(cm.group(1))
        tables.append((name, cols, items))
    return tables


def convert_default(rest, coltype):
    """rest starts right after DEFAULT keyword; return SQLite DEFAULT clause or ''."""
    rest = rest.strip()
    if not rest:
        return ""
    if rest.startswith("("):
        # parenthesised expression: find matching close paren
        depth, i = 0, 0
        while i < len(rest):
            if rest[i] == "(":
                depth += 1
            elif rest[i] == ")":
                depth -= 1
                if depth == 0:
                    break
            i += 1
        expr = rest[1:i].strip()
        low = expr.lower()
        if low == "uuid()":
            return f"DEFAULT {UUID_EXPR}"
        if low == "json_object()":
            return "DEFAULT '{}'"
        if low == "json_array()":
            return "DEFAULT '[]'"
        cm = re.match(r"cast\('((?:[^'\\]|\\.)*)'\s+as\s+json\)", expr, re.I)
        if cm:
            return "DEFAULT " + sqlite_literal(parse_string_literal("'" + cm.group(1) + "'"))
        if low.startswith("now()"):
            return ""  # e.g. trial_expires_at DEFAULT ((now() + interval 3 day))
        return ""  # unknown expression default: drop (column is nullable)
    if rest.startswith("'"):
        # string literal (quote-aware scan)
        i, in_str, esc = 1, True, False
        while i < len(rest):
            c = rest[i]
            if esc:
                esc = False
            elif c == "\\":
                esc = True
            elif c == "'":
                break
            i += 1
        lit = rest[:i + 1]
        val = parse_string_literal(lit)
        if coltype in ("INTEGER", "NUMERIC", "REAL") and re.fullmatch(r"-?\d+(\.\d+)?", val):
            return f"DEFAULT {val}"
        return "DEFAULT " + sqlite_literal(val)
    m = re.match(r"(CURRENT_TIMESTAMP(?:\(\d+\))?|NULL|-?\d+(?:\.\d+)?)", rest, re.I)
    if m:
        tok = m.group(1)
        if tok.upper().startswith("CURRENT_TIMESTAMP"):
            return "DEFAULT CURRENT_TIMESTAMP"
        return f"DEFAULT {tok}"
    return ""


def convert_column(item, pk_single_int):
    """MySQL column definition -> SQLite column definition."""
    m = re.match(r"`(\w+)`\s+([A-Za-z]+)(?:\(([^)]*)\))?\s*(.*)$", item, re.S)
    if not m:
        return None
    name, basetype, _params, rest = m.group(1), m.group(2).upper(), m.group(3), m.group(4) or ""
    rest = re.sub(r"COLLATE\s+\w+", "", rest, flags=re.I)
    rest = re.sub(r"\bunsigned\b", "", rest, flags=re.I)
    rest = re.sub(r"\bON UPDATE CURRENT_TIMESTAMP(?:\(\d+\))?", "", rest, flags=re.I)
    sqltype = TYPE_MAP.get(basetype, "TEXT")
    autoinc = bool(re.search(r"\bAUTO_INCREMENT\b", rest, re.I))
    notnull = bool(re.search(r"\bNOT NULL\b", rest, re.I))
    default = ""
    dm = re.search(r"\bDEFAULT\s+", rest, re.I)
    if dm:
        default = convert_default(rest[dm.end():], sqltype)
    if autoinc and pk_single_int == name and sqltype == "INTEGER":
        return f'"{name}" INTEGER PRIMARY KEY AUTOINCREMENT'
    parts = [f'"{name}"', sqltype]
    if notnull:
        parts.append("NOT NULL")
    if default:
        parts.append(default)
    return " ".join(parts)


def convert_table(name, items):
    """Return (create_table_sql, [create_index_sql, ...], [referenced tables])."""
    pk_cols = []
    for it in items:
        pm = re.match(r"PRIMARY KEY\s*\(([^)]*)\)", it, re.I)
        if pm:
            pk_cols = [c.strip().strip("`") for c in pm.group(1).split(",")]
    pk_single_int = None
    if len(pk_cols) == 1:
        for it in items:
            cm = re.match(r"`(\w+)`\s+([A-Za-z]+)", it)
            if cm and cm.group(1) == pk_cols[0] and TYPE_MAP.get(cm.group(2).upper()) == "INTEGER":
                if re.search(r"\bAUTO_INCREMENT\b", it, re.I):
                    pk_single_int = pk_cols[0]
    out_lines, indexes, refs = [], [], []
    for it in items:
        if re.match(r"`\w+`", it):
            conv = convert_column(it, pk_single_int)
            if conv:
                out_lines.append("  " + conv)
        elif re.match(r"PRIMARY KEY", it, re.I):
            if pk_single_int:
                continue  # folded into the column
            cols = ", ".join(f'"{c.strip().strip("`")}"'
                            for c in re.match(r"PRIMARY KEY\s*\(([^)]*)\)", it, re.I).group(1).split(","))
            out_lines.append(f"  PRIMARY KEY ({cols})")
        elif re.match(r"UNIQUE KEY", it, re.I):
            cols = ", ".join(f'"{c.strip().strip("`")}"'
                            for c in re.match(r"UNIQUE KEY\s+`?\w+`?\s*\(([^)]*)\)", it, re.I).group(1).split(","))
            out_lines.append(f"  UNIQUE ({cols})")
        elif re.match(r"KEY", it, re.I):
            km = re.match(r"KEY\s+`?(\w+)`?\s*\(([^)]*)\)", it, re.I)
            cols = ", ".join(f'"{c.strip().strip("`")}"' for c in km.group(2).split(","))
            indexes.append(f'CREATE INDEX IF NOT EXISTS "{km.group(1)}" ON "{name}" ({cols});')
        elif re.match(r"CONSTRAINT", it, re.I):
            fm = re.match(r"CONSTRAINT\s+`?(\w+)`?\s+FOREIGN KEY\s*\(([^)]*)\)\s+REFERENCES\s+`?(\w+)`?\s*\(([^)]*)\)(.*)$",
                          it, re.I | re.S)
            if fm:
                cols = ", ".join(f'"{c.strip().strip("`")}"' for c in fm.group(2).split(","))
                rcols = ", ".join(f'"{c.strip().strip("`")}"' for c in fm.group(4).split(","))
                tail = re.sub(r"\s+", " ", fm.group(5)).strip()
                out_lines.append(f'  CONSTRAINT "{fm.group(1)}" FOREIGN KEY ({cols}) '
                                 f'REFERENCES "{fm.group(3)}" ({rcols}){(" " + tail) if tail else ""}')
                refs.append(fm.group(3))
                continue
            cm = re.match(r"CONSTRAINT\s+`?(\w+)`?\s+CHECK\s*\((.*)\)\s*$", it, re.I | re.S)
            if cm:
                out_lines.append(f'  CONSTRAINT "{cm.group(1)}" CHECK ({cm.group(2).strip()})')
    body = ",\n".join(out_lines)
    create = f'CREATE TABLE IF NOT EXISTS "{name}" (\n{body}\n);'
    return create, indexes, refs


# ---------------------------------------------------------------------------
# seed conversion
# ---------------------------------------------------------------------------
def parse_inserts(data):
    """Return list of (table, [tuple-strings]) for each INSERT statement."""
    stmts, i, n = [], 0, len(data)
    while True:
        m = re.search(r"INSERT INTO `?(\w+)`?\s+VALUES\s*", data[i:])
        if not m:
            break
        tbl = m.group(1)
        j = i + m.end()
        depth, in_str, esc, k = 0, False, False, j
        while k < n:
            c = data[k]
            if in_str:
                if esc:
                    esc = False
                elif c == "\\":
                    esc = True
                elif c == in_str:
                    in_str = False
            else:
                if c in ("'", '"'):
                    in_str = c
                elif c == "(":
                    depth += 1
                elif c == ")":
                    depth -= 1
                elif c == ";" and depth == 0:
                    break
            k += 1
        stmts.append((tbl, data[j:k]))
        i = k + 1
    # split each VALUES block into top-level tuples
    out = []
    for tbl, vals in stmts:
        tuples = []
        depth, in_str, esc, cur = 0, False, False, ""
        for c in vals:
            if in_str:
                cur += c
                if esc:
                    esc = False
                elif c == "\\":
                    esc = True
                elif c == "'":
                    in_str = False
            else:
                if c == "'":
                    in_str = True
                    cur += c
                elif c == "(":
                    depth += 1
                    cur += c
                elif c == ")":
                    depth -= 1
                    cur += c
                    if depth == 0:
                        tuples.append(cur.strip())
                        cur = ""
                elif c == "," and depth == 0:
                    continue
                else:
                    cur += c
        out.append((tbl, tuples))
    return out


def redact_value(table, col, raw_tok, decoded_key=None):
    """Return the SQLite literal for a value, applying secret redaction.

    decoded_key: for ai_settings, the decoded 'key' column of the same row.
    Only KEY NAMES are used to decide; values are never printed/logged.
    """
    if table == "ai_settings" and col == "value" and decoded_key == AI_KEYS_ROW:
        # value is a JSON object {provider: api_key, ...} -> placeholder per provider
        obj = json.loads(parse_string_literal(raw_tok))
        redacted = {k: f"__REPLACE_ME_{k.upper()}__" for k in obj}
        return sqlite_literal(json.dumps(redacted, ensure_ascii=False))
    if table == "ai_settings" and col == "value" and decoded_key in SECRET_VALUE_ROWS:
        return sqlite_literal(json.dumps(SECRET_VALUE_ROWS[decoded_key], ensure_ascii=False))
    if (table, col) in COLUMN_REDACT and raw_tok not in ("NULL", "''"):
        return sqlite_literal(COLUMN_REDACT[(table, col)])
    return convert_value_token(raw_tok)


def topo_sort(tables_with_rows, fk_refs):
    """FK-safe order: referenced tables first (Kahn)."""
    order, done = [], set()
    remaining = list(tables_with_rows)
    while remaining:
        progressed = False
        for t in list(remaining):
            if all(r in done or r not in tables_with_rows for r in fk_refs.get(t, [])):
                order.append(t)
                done.add(t)
                remaining.remove(t)
                progressed = True
        if not progressed:  # cycle (shouldn't happen here): keep dump order
            order.extend(remaining)
            break
    return order


def unescape_sqlite_literal(lit):
    """SQLite '...' literal -> python str (only '' doubling is used)."""
    assert lit.startswith("'") and lit.endswith("'"), lit[:60]
    return lit[1:-1].replace("''", "'")


def chunk_string(value, budget_bytes):
    """Split a python str into chunks whose SQLite-escaped literal fits budget_bytes.

    Splits on code-point boundaries (never mid-character); a single quote
    costs 2 bytes in the literal (doubled), other chars cost their UTF-8 size.
    """
    chunks, cur, cur_bytes = [], [], 0
    for ch in value:
        cost = 2 if ch == "'" else len(ch.encode("utf-8"))
        if cur and cur_bytes + cost > budget_bytes:
            chunks.append("".join(cur))
            cur, cur_bytes = [], 0
        cur.append(ch)
        cur_bytes += cost
    if cur:
        chunks.append("".join(cur))
    return chunks


def chunked_insert(table, cols, vals, pk_cols):
    """One row -> [INSERT, ...]. Over-long INSERTs are split (see docstring).

    Only a non-PK string column may be chunked (the PK literals are needed
    in the UPDATE ... WHERE clause). Raises if no chunkable column exists.
    """
    collist = ", ".join(f'"{c}"' for c in cols)
    stmt = f'INSERT INTO "{table}" ({collist}) VALUES ({", ".join(vals)});'
    if len(stmt.encode("utf-8")) <= MAX_STMT_BYTES:
        return [stmt]
    # longest quoted literal on a non-PK column
    best_idx, best_len = None, -1
    for i, (col, v) in enumerate(zip(cols, vals)):
        if col in pk_cols or not (v.startswith("'") and v.endswith("'")):
            continue
        if len(v.encode("utf-8")) > best_len:
            best_idx, best_len = i, len(v.encode("utf-8"))
    if best_idx is None:
        raise ValueError(f"{table}: over-long INSERT with no chunkable column: {stmt[:80]}")
    col = cols[best_idx]
    raw = unescape_sqlite_literal(vals[best_idx])
    vals2 = list(vals)
    vals2[best_idx] = "''"
    out = [f'INSERT INTO "{table}" ({collist}) VALUES ({", ".join(vals2)});']
    where = " AND ".join(
        f'"{pk}" = {vals[cols.index(pk)]}' for pk in pk_cols)
    for chunk in chunk_string(raw, CHUNK_BYTES):
        upd = (f'UPDATE "{table}" SET "{col}" = "{col}" || '
               f'{sqlite_literal(chunk)} WHERE {where};')
        assert len(upd.encode("utf-8")) <= MAX_STMT_BYTES, f"{table}: chunk still too long"
        out.append(upd)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dump", default="mamvan-20261126.utf8.sql")
    ap.add_argument("--out-dir", default="migrations")
    args = ap.parse_args()

    data = strip_charset_introducers(read_dump(args.dump))
    tables = parse_create_tables(data)
    colnames = {name: cols for name, cols, _ in tables}
    # primary-key columns per table (for chunked UPDATE ... WHERE)
    pk_map = {}
    for name, _cols, items in tables:
        pk_cols = []
        for it in items:
            pm = re.match(r"PRIMARY KEY\s*\(([^)]*)\)", it, re.I)
            if pm:
                pk_cols = [c.strip().strip("`") for c in pm.group(1).split(",")]
        pk_map[name] = pk_cols
    fk_refs = {}
    schema_parts, all_indexes = [], []
    for name, _cols, items in tables:
        create, indexes, refs = convert_table(name, items)
        schema_parts.append(create)
        all_indexes.extend(indexes)
        fk_refs[name] = refs

    inserts = parse_inserts(data)
    dump_counts = {}
    seed_lines = []
    for tbl, tuples in inserts:
        dump_counts[tbl] = dump_counts.get(tbl, 0) + len(tuples)
    seed_counts = {}
    seed_by_table = defaultdict(list)
    for tbl, tuples in inserts:
        if tbl in SKIP_DATA_TABLES:
            continue
        cols = colnames[tbl]
        key_idx = cols.index("key") if "key" in cols else None
        for tup in tuples:
            fields = split_top_level(tup[1:-1])
            assert len(fields) == len(cols), f"{tbl}: {len(fields)} values vs {len(cols)} cols"
            decoded_key = None
            if key_idx is not None:
                decoded_key = parse_string_literal(fields[key_idx])
            vals = [redact_value(tbl, col, tok, decoded_key)
                    for col, tok in zip(cols, fields)]
            seed_by_table[tbl].extend(
                chunked_insert(tbl, cols, vals, pk_map[tbl]))
        seed_counts[tbl] = len(tuples)  # rows, not statements (chunked rows add UPDATEs)

    order = topo_sort([t for t in seed_by_table], fk_refs)
    for t in order:
        seed_lines.extend(seed_by_table[t])

    import os
    os.makedirs(args.out_dir, exist_ok=True)
    schema_path = os.path.join(args.out_dir, "0001_schema.sql")
    seed_path = os.path.join(args.out_dir, "0002_seed.sql")

    header = ("-- Mầm Văn — MySQL dump 2026-11-26 (DB mamvan, MySQL 8.0.41) -> D1/SQLite\n"
              "-- Generated by scripts/dump-to-d1.py — do NOT hand-edit; re-run the script.\n"
              "-- Source dump: mamvan-migration/mamvan-20261126.utf8.sql (VPS DB died 2026-12-03;\n"
              "-- data after 26/11 is lost).\n\n"
              "PRAGMA foreign_keys = ON;\n\n")
    with open(schema_path, "w", encoding="utf-8") as f:
        f.write(header)
        f.write("\n\n".join(schema_parts))
        f.write("\n\n-- Plain MySQL KEY (...) indexes\n")
        f.write("\n".join(all_indexes))
        f.write("\n")
    with open(seed_path, "w", encoding="utf-8") as f:
        f.write(header.replace("0001_schema", "0002_seed"))
        f.write("-- SEED DATA from the 2026-11-26 dump. AI key values are placeholders\n"
                "-- (__REPLACE_ME_<NAME>__); import the real keys separately from the local\n"
                "-- dump — see scripts/seed-secrets-LOCAL.md. refresh_tokens rows are NOT\n"
                "-- seeded (stale session-token hashes, 562 rows).\n"
                "-- Rows are in FK-safe (topological) order; PRAGMA foreign_keys is a no-op\n"
                "-- inside a D1 migration transaction, the ordering is what keeps it safe.\n\n"
                "PRAGMA foreign_keys = OFF;\n\n")
        f.write("\n".join(seed_lines))
        f.write("\n\nPRAGMA foreign_keys = ON;\n")

    print(f"tables: {len(tables)}")
    print(f"schema: {schema_path} ({len(schema_parts)} CREATE TABLE, {len(all_indexes)} CREATE INDEX)")
    print(f"seed:   {seed_path} ({sum(seed_counts.values())} rows, {len(seed_counts)} tables)")
    print("dump rows per table (table: dump -> seed):")
    for name, _cols, _items in tables:
        d, s = dump_counts.get(name, 0), seed_counts.get(name, 0)
        flag = "" if d == s else ("   <-- SKIPPED (refresh_tokens, see README)" if name in SKIP_DATA_TABLES else "   <-- MISMATCH!")
        print(f"  {name}: {d} -> {s}{flag}")
    print(f"TOTAL: dump {sum(dump_counts.values())} -> seed {sum(seed_counts.values())}")


if __name__ == "__main__":
    main()
