/**
 * Maps a `cloud_items` D1 row to the camelCase API representation.
 *
 * @param {Record<string, unknown> | null | undefined} row
 */
export function mapItemRow(row) {
  if (!row) {
    return null;
  }

  return {
    id: String(row.id),
    kind: String(row.kind),
    direction: String(row.direction || "phone_to_pc"),
    status: String(row.status),
    platform: String(row.platform ?? ""),
    title: String(row.title ?? ""),
    textContent: String(row.text_content ?? ""),
    url: String(row.url ?? ""),
    filename: String(row.filename ?? ""),
    mimeType: String(row.mime_type ?? ""),
    totalBytes: Number(row.total_bytes ?? 0),
    chunkSize: Number(row.chunk_size ?? 0),
    totalChunks: Number(row.total_chunks ?? 0),
    hasCoverChunk: Boolean(row.has_cover_chunk),
    coverMime: String(row.cover_mime ?? ""),
    createdAt: Number(row.created_at),
    syncedAt:
      row.synced_at === null || row.synced_at === undefined
        ? null
        : Number(row.synced_at),
    expiresAt: Number(row.expires_at),
  };
}

/**
 * Queries aggregate queue stats from D1 without ever touching KV.
 *
 * @param {D1Database} db
 * @returns {Promise<{ pendingCount: number, usedBytes: number }>}
 */
export async function getQueueStats(db) {
  const row = await db
    .prepare(
      `SELECT
        COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count,
        COALESCE(SUM(total_bytes), 0) AS used_bytes
      FROM cloud_items
      WHERE status IN ('uploading', 'pending')`,
    )
    .first();

  return {
    pendingCount: Number(row?.pending_count ?? 0),
    usedBytes: Number(row?.used_bytes ?? 0),
  };
}

/**
 * Lazily deletes expired D1 cloud item and chunk rows (capped at 50 items per call).
 * KV chunks/covers expire automatically via their 72-hour `expirationTtl`.
 *
 * @param {D1Database} db
 * @param {number} now
 * @returns {Promise<number>}
 */
export async function cleanupExpired(db, now) {
  const { results } = await db
    .prepare(
      "SELECT id FROM cloud_items WHERE expires_at <= ? ORDER BY expires_at ASC LIMIT 50",
    )
    .bind(now)
    .all();

  if (!results || results.length === 0) {
    return 0;
  }

  const d1Statements = [];
  for (const row of results) {
    const id = String(row.id);
    d1Statements.push(
      db.prepare("DELETE FROM cloud_chunks WHERE item_id = ?").bind(id),
      db.prepare("DELETE FROM cloud_items WHERE id = ?").bind(id),
    );
  }

  await db.batch(d1Statements);
  return results.length;
}

/**
 * Fetches a single cloud item by ID.
 *
 * @param {D1Database} db
 * @param {string} id
 */
export async function getItemById(db, id) {
  const row = await db
    .prepare("SELECT * FROM cloud_items WHERE id = ?")
    .bind(id)
    .first();
  return mapItemRow(row);
}

function buildInsertItemStatement(db, item) {
  return db
    .prepare(
      `INSERT INTO cloud_items (
        id, kind, status, platform, title, text_content, url,
        filename, mime_type, total_bytes, chunk_size, total_chunks,
        has_cover_chunk, cover_mime, created_at, synced_at, expires_at, direction
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      item.id,
      item.kind,
      item.status,
      item.platform ?? "",
      item.title ?? "",
      item.textContent ?? "",
      item.url ?? "",
      item.filename ?? "",
      item.mimeType ?? "",
      item.totalBytes ?? 0,
      item.chunkSize ?? 0,
      item.totalChunks ?? 0,
      item.hasCoverChunk ? 1 : 0,
      item.coverMime ?? "",
      item.createdAt,
      item.syncedAt ?? null,
      item.expiresAt,
      item.direction ?? "phone_to_pc",
    );
}

/**
 * Inserts a new `cloud_items` record and returns the persisted item.
 *
 * @param {D1Database} db
 * @param {object} item
 */
export async function createItem(db, item) {
  await buildInsertItemStatement(db, item).run();
  return await getItemById(db, item.id);
}

/**
 * Atomically inserts a single-chunk direct-upload item and its chunk 0 record.
 *
 * @param {D1Database} db
 * @param {object} item
 * @param {{ byteLength: number, sha256: string, uploadedAt: number }} chunk
 */
export async function createDirectFileItem(db, item, chunk) {
  const insertItem = buildInsertItemStatement(db, item);
  const insertChunk = db
    .prepare(
      `INSERT INTO cloud_chunks (item_id, chunk_index, byte_length, sha256, uploaded_at)
       VALUES (?, 0, ?, ?, ?)`,
    )
    .bind(item.id, chunk.byteLength, chunk.sha256, chunk.uploadedAt);

  await db.batch([insertItem, insertChunk]);
  return await getItemById(db, item.id);
}

/**
 * Upserts a chunk record idempotently without altering `cloud_items.total_bytes`.
 *
 * @param {D1Database} db
 * @param {{ itemId: string, index: number, byteLength: number, sha256: string, uploadedAt: number }} params
 */
export async function upsertChunkRecord(
  db,
  { itemId, index, byteLength, sha256, uploadedAt },
) {
  await db
    .prepare(
      `INSERT INTO cloud_chunks (item_id, chunk_index, byte_length, sha256, uploaded_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(item_id, chunk_index) DO UPDATE SET
         byte_length = excluded.byte_length,
         sha256 = excluded.sha256,
         uploaded_at = excluded.uploaded_at`,
    )
    .bind(itemId, index, byteLength, sha256, uploadedAt)
    .run();
}

/**
 * Returns total chunk count and summed byte length received so far for an item.
 *
 * @param {D1Database} db
 * @param {string} itemId
 */
export async function getReceivedChunkSummary(db, itemId) {
  const row = await db
    .prepare(
      `SELECT
        COUNT(*) AS chunk_count,
        COALESCE(SUM(byte_length), 0) AS received_bytes
      FROM cloud_chunks
      WHERE item_id = ?`,
    )
    .bind(itemId)
    .first();

  return {
    chunkCount: Number(row?.chunk_count ?? 0),
    receivedBytes: Number(row?.received_bytes ?? 0),
  };
}

/**
 * Transitions an uploading item to `pending` and returns the updated item.
 *
 * @param {D1Database} db
 * @param {string} id
 */
export async function markItemPending(db, id) {
  await db
    .prepare("UPDATE cloud_items SET status = 'pending' WHERE id = ?")
    .bind(id)
    .run();
  return await getItemById(db, id);
}

/**
 * Lists all `pending` items in chronological order, each hydrated with ordered `chunks`.
 *
 * @param {D1Database} db
 */
export async function listPendingQueue(db, direction = "phone_to_pc") {
  const { results: itemRows } = await db
    .prepare(
      "SELECT * FROM cloud_items WHERE status = 'pending' AND direction = ? ORDER BY created_at ASC, rowid ASC",
    )
    .bind(direction)
    .all();

  if (!itemRows || itemRows.length === 0) {
    return [];
  }

  const { results: chunkRows } = await db
    .prepare(
      `SELECT c.item_id, c.chunk_index, c.byte_length, c.sha256
       FROM cloud_chunks c
       INNER JOIN cloud_items i ON i.id = c.item_id
       WHERE i.status = 'pending' AND i.direction = ?
       ORDER BY c.item_id ASC, c.chunk_index ASC`,
    )
    .bind(direction)
    .all();

  const chunksByItem = new Map();
  for (const row of chunkRows || []) {
    const itemId = String(row.item_id);
    if (!chunksByItem.has(itemId)) {
      chunksByItem.set(itemId, []);
    }
    chunksByItem.get(itemId).push({
      index: Number(row.chunk_index),
      byteLength: Number(row.byte_length),
      sha256: String(row.sha256),
    });
  }

  return itemRows.map((row) => {
    const item = mapItemRow(row);
    item.chunks = chunksByItem.get(item.id) || [];
    return item;
  });
}

/**
 * Lists the most recent items (up to `limit`, default 20) ordered newest first.
 *
 * @param {D1Database} db
 * @param {number} [limit=20]
 */
export async function listRecentItems(db, limit = 20, direction = "all") {
  const stmt =
    direction === "all"
      ? db
          .prepare(
            "SELECT * FROM cloud_items ORDER BY created_at DESC, rowid DESC LIMIT ?",
          )
          .bind(limit)
      : db
          .prepare(
            "SELECT * FROM cloud_items WHERE direction = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
          )
          .bind(direction, limit);
  const { results } = await stmt.all();
  return (results || []).map(mapItemRow);
}

/**
 * Marks an item `synced`, cleans up its D1 chunk metadata, and sets the 24-hour expiry.
 *
 * @param {D1Database} db
 * @param {string} id
 * @param {number} now
 * @param {number} syncedTtlMs
 */
export async function markItemSynced(db, id, now, syncedTtlMs) {
  await db.batch([
    db.prepare("DELETE FROM cloud_chunks WHERE item_id = ?").bind(id),
    db
      .prepare(
        "UPDATE cloud_items SET status = 'synced', synced_at = ?, expires_at = ? WHERE id = ?",
      )
      .bind(now, now + syncedTtlMs, id),
  ]);
  return await getItemById(db, id);
}

/**
 * Permanently removes an item and its D1 chunk rows.
 *
 * @param {D1Database} db
 * @param {string} id
 */
export async function deleteItemRecords(db, id) {
  await db.batch([
    db.prepare("DELETE FROM cloud_chunks WHERE item_id = ?").bind(id),
    db.prepare("DELETE FROM cloud_items WHERE id = ?").bind(id),
  ]);
}

/**
 * Cleans expired/old claimed pairing codes and inserts a new one-time pairing code.
 *
 * @param {D1Database} db
 * @param {{ code: string, now: number, ttlMs?: number }} params
 */
export async function createPairCode(db, { code, now, ttlMs = 90000 }) {
  const expiresAt = now + ttlMs;
  const oldClaimedCutoff = now - ttlMs;
  await db.batch([
    db
      .prepare(
        "DELETE FROM cloud_pair_codes WHERE expires_at <= ? OR claimed_at IS NOT NULL AND claimed_at <= ?",
      )
      .bind(now, oldClaimedCutoff),
    db
      .prepare(
        "INSERT INTO cloud_pair_codes (code, created_at, expires_at, claimed_at) VALUES (?, ?, ?, NULL)",
      )
      .bind(code, now, expiresAt),
  ]);
  return { code, createdAt: now, expiresAt };
}

/**
 * Atomically claims an active, unclaimed pairing code once.
 *
 * @param {D1Database} db
 * @param {{ code: string, now: number }} params
 * @returns {Promise<boolean>}
 */
export async function claimPairCode(db, { code, now }) {
  const result = await db
    .prepare(
      "UPDATE cloud_pair_codes SET claimed_at = ? WHERE code = ? AND claimed_at IS NULL AND expires_at > ?",
    )
    .bind(now, code, now)
    .run();
  return result?.meta?.changes === 1;
}
