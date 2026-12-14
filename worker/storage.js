export const CHUNK_TTL_SECONDS = 259200;

function chunkKey(itemId, index) {
  return `chunk:${itemId}:${index}`;
}

function coverKey(itemId) {
  return `cover:${itemId}`;
}

/**
 * Creates a KV-backed chunk and cover storage adapter.
 * Strictly avoids `kv.list()`; all enumeration and lifecycle tracking lives in D1.
 *
 * @param {KVNamespace} kv
 */
export function createKvChunkStorage(kv) {
  if (
    !kv ||
    typeof kv.put !== "function" ||
    typeof kv.get !== "function" ||
    typeof kv.delete !== "function"
  ) {
    throw new TypeError("Valid KV namespace binding is required");
  }

  return {
    /**
     * Stores a binary chunk with a 72-hour TTL.
     *
     * @param {string} itemId
     * @param {number} index
     * @param {ArrayBuffer | ArrayBufferView} bytes
     * @returns {Promise<void>}
     */
    async putChunk(itemId, index, bytes) {
      await kv.put(chunkKey(itemId, index), bytes, {
        expirationTtl: CHUNK_TTL_SECONDS,
      });
    },

    /**
     * Reads a binary chunk as an ArrayBuffer, or null if absent.
     *
     * @param {string} itemId
     * @param {number} index
     * @returns {Promise<ArrayBuffer | null>}
     */
    async getChunk(itemId, index) {
      return await kv.get(chunkKey(itemId, index), "arrayBuffer");
    },

    /**
     * Stores an optional cover image with contentType metadata and a 72-hour TTL.
     *
     * @param {string} itemId
     * @param {ArrayBuffer | ArrayBufferView} bytes
     * @param {string} contentType
     * @returns {Promise<void>}
     */
    async putCover(itemId, bytes, contentType) {
      await kv.put(coverKey(itemId), bytes, {
        expirationTtl: CHUNK_TTL_SECONDS,
        metadata: {
          contentType: contentType || "application/octet-stream",
        },
      });
    },

    /**
     * Reads a cover image and its stored contentType, or null if absent.
     *
     * @param {string} itemId
     * @returns {Promise<{ bytes: ArrayBuffer, contentType: string } | null>}
     */
    async getCover(itemId) {
      if (typeof kv.getWithMetadata === "function") {
        const result = await kv.getWithMetadata(coverKey(itemId), "arrayBuffer");
        if (!result || result.value === null || result.value === undefined) {
          return null;
        }
        return {
          bytes: result.value,
          contentType: result.metadata?.contentType || "application/octet-stream",
        };
      }

      const bytes = await kv.get(coverKey(itemId), "arrayBuffer");
      if (!bytes) {
        return null;
      }
      return {
        bytes,
        contentType: "application/octet-stream",
      };
    },

    /**
     * Concurrently deletes chunks `0..count-1` and optionally the cover key.
     *
     * @param {string} itemId
     * @param {number} count
     * @param {boolean} [hasCover=false]
     * @returns {Promise<void>}
     */
    async deleteChunks(itemId, count, hasCover = false) {
      const keys = [];
      const total = Number.isInteger(count) && count > 0 ? count : 0;
      for (let index = 0; index < total; index += 1) {
        keys.push(chunkKey(itemId, index));
      }
      if (hasCover) {
        keys.push(coverKey(itemId));
      }
      if (keys.length === 0) {
        return;
      }
      await Promise.all(keys.map((key) => kv.delete(key)));
    },
  };
}
