import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  text_content TEXT NOT NULL DEFAULT '',
  original_filename TEXT NOT NULL DEFAULT '',
  local_path TEXT NOT NULL DEFAULT '',
  cover_path TEXT NOT NULL DEFAULT '',
  preview_path TEXT NOT NULL DEFAULT '',
  mime_type TEXT NOT NULL DEFAULT '',
  file_size INTEGER NOT NULL DEFAULT 0,
  duration_sec REAL NOT NULL DEFAULT 0,
  width INTEGER NOT NULL DEFAULT 0,
  height INTEGER NOT NULL DEFAULT 0,
  enrich_status TEXT NOT NULL DEFAULT 'pending',
  enrich_error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  synced_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_items_kind_created ON items(kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_created ON items(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_enrich_status ON items(enrich_status);
`;

function escapeLike(value) {
  return value.replace(/[\\%_]/g, "\\$&");
}

function normalizeRow(row) {
  if (!row) {
    return null;
  }
  return {
    id: String(row.id),
    kind: String(row.kind),
    platform: String(row.platform ?? ""),
    title: String(row.title ?? ""),
    summary: String(row.summary ?? ""),
    author: String(row.author ?? ""),
    url: String(row.url ?? ""),
    text_content: String(row.text_content ?? ""),
    original_filename: String(row.original_filename ?? ""),
    local_path: String(row.local_path ?? ""),
    cover_path: String(row.cover_path ?? ""),
    preview_path: String(row.preview_path ?? ""),
    mime_type: String(row.mime_type ?? ""),
    file_size: Number(row.file_size ?? 0),
    duration_sec: Number(row.duration_sec ?? 0),
    width: Number(row.width ?? 0),
    height: Number(row.height ?? 0),
    enrich_status: String(row.enrich_status ?? "pending"),
    enrich_error: String(row.enrich_error ?? ""),
    created_at: Number(row.created_at),
    synced_at: Number(row.synced_at),
  };
}

/**
 * Opens or creates the local SQLite database for Desktop Drop and returns a LocalStore API.
 *
 * @param {string} dbPath
 */
export function openLocalDb(dbPath) {
  if (dbPath !== ":memory:") {
    mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA_SQL);

  const upsertStmt = db.prepare(`
    INSERT INTO items (
      id, kind, platform, title, summary, author, url, text_content,
      original_filename, local_path, cover_path, preview_path, mime_type,
      file_size, duration_sec, width, height, enrich_status, enrich_error,
      created_at, synced_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?
    )
    ON CONFLICT(id) DO UPDATE SET
      kind = excluded.kind,
      platform = excluded.platform,
      title = excluded.title,
      summary = excluded.summary,
      author = excluded.author,
      url = excluded.url,
      text_content = excluded.text_content,
      original_filename = excluded.original_filename,
      local_path = excluded.local_path,
      cover_path = excluded.cover_path,
      preview_path = excluded.preview_path,
      mime_type = excluded.mime_type,
      file_size = excluded.file_size,
      duration_sec = excluded.duration_sec,
      width = excluded.width,
      height = excluded.height,
      enrich_status = excluded.enrich_status,
      enrich_error = excluded.enrich_error,
      created_at = excluded.created_at,
      synced_at = excluded.synced_at
  `);

  const getStmt = db.prepare("SELECT * FROM items WHERE id = ?");
  const countStmt = db.prepare("SELECT COUNT(*) AS total FROM items");
  const updateCoverStmt = db.prepare(
    "UPDATE items SET cover_path = ? WHERE id = ?",
  );
  const deleteStmt = db.prepare("DELETE FROM items WHERE id = ?");

  function getItem(id) {
    return normalizeRow(getStmt.get(String(id)));
  }

  function upsertItem(item) {
    const now = Date.now();
    upsertStmt.run(
      String(item.id),
      String(item.kind),
      String(item.platform ?? ""),
      String(item.title ?? ""),
      String(item.summary ?? ""),
      String(item.author ?? ""),
      String(item.url ?? ""),
      String(item.text_content ?? item.textContent ?? ""),
      String(item.original_filename ?? item.originalFilename ?? item.filename ?? ""),
      String(item.local_path ?? item.localPath ?? ""),
      String(item.cover_path ?? item.coverPath ?? ""),
      String(item.preview_path ?? item.previewPath ?? ""),
      String(item.mime_type ?? item.mimeType ?? ""),
      Number(item.file_size ?? item.fileSize ?? item.totalBytes ?? 0),
      Number(item.duration_sec ?? item.durationSec ?? 0),
      Number(item.width ?? 0),
      Number(item.height ?? 0),
      String(item.enrich_status ?? item.enrichStatus ?? "pending"),
      String(item.enrich_error ?? item.enrichError ?? ""),
      Number(item.created_at ?? item.createdAt ?? now),
      Number(item.synced_at ?? item.syncedAt ?? now),
    );
    return getItem(item.id);
  }

  function listItems({ kind, q, limit = 200 } = {}) {
    const conditions = [];
    const params = [];

    if (typeof kind === "string" && kind.trim() !== "" && kind !== "all") {
      conditions.push("kind = ?");
      params.push(kind.trim());
    }

    if (typeof q === "string" && q.trim() !== "") {
      const pattern = `%${escapeLike(q.trim())}%`;
      conditions.push(
        "(title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR author LIKE ? ESCAPE '\\' OR original_filename LIKE ? ESCAPE '\\' OR text_content LIKE ? ESCAPE '\\' OR platform LIKE ? ESCAPE '\\' OR url LIKE ? ESCAPE '\\')",
      );
      params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const parsedLimit =
      Number.isInteger(limit) && limit > 0 ? limit : 200;

    const rows = db
      .prepare(
        `SELECT * FROM items ${whereClause} ORDER BY created_at DESC, synced_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...params, parsedLimit);

    return rows.map(normalizeRow);
  }

  function updateEnrichment(id, patch = {}) {
    const existing = getItem(id);
    if (!existing) {
      return null;
    }

    const fieldMap = [
      ["title", patch.title],
      ["summary", patch.summary],
      ["author", patch.author],
      ["cover_path", patch.cover_path ?? patch.coverPath],
      ["preview_path", patch.preview_path ?? patch.previewPath],
      ["duration_sec", patch.duration_sec ?? patch.durationSec],
      ["width", patch.width],
      ["height", patch.height],
      ["enrich_status", patch.enrich_status ?? patch.enrichStatus],
      ["enrich_error", patch.enrich_error ?? patch.enrichError],
    ];

    const assignments = [];
    const values = [];
    for (const [col, val] of fieldMap) {
      if (val !== undefined) {
        assignments.push(`${col} = ?`);
        values.push(
          col === "duration_sec" || col === "width" || col === "height"
            ? Number(val)
            : String(val ?? ""),
        );
      }
    }

    if (assignments.length === 0) {
      return existing;
    }

    db.prepare(
      `UPDATE items SET ${assignments.join(", ")} WHERE id = ?`,
    ).run(...values, String(id));

    return getItem(id);
  }

  function updateCover(id, coverPath) {
    updateCoverStmt.run(String(coverPath ?? ""), String(id));
    return getItem(id);
  }

  function deleteItem(id) {
    const info = deleteStmt.run(String(id));
    return Number(info.changes ?? 0) > 0;
  }

  function countItems() {
    const row = countStmt.get();
    return Number(row?.total ?? 0);
  }

  function close() {
    db.close();
  }

  return {
    db,
    upsertItem,
    getItem,
    listItems,
    countItems,
    updateEnrichment,
    updateCover,
    deleteItem,
    close,
  };
}
