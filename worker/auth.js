import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Extracts the bearer or custom header token from an incoming Request.
 * Prefers `Authorization: Bearer <token>`, then falls back to `X-Drop-Token`.
 *
 * @param {Request} req
 * @returns {string}
 */
export function extractToken(req) {
  const headers = req?.headers;
  if (!headers || typeof headers.get !== "function") {
    return "";
  }

  const authHeader = headers.get("authorization");
  if (typeof authHeader === "string") {
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (bearerMatch && bearerMatch[1].trim().length > 0) {
      return bearerMatch[1].trim();
    }
  }

  const dropToken = headers.get("x-drop-token");
  if (typeof dropToken === "string" && dropToken.trim().length > 0) {
    return dropToken.trim();
  }

  return "";
}

/**
 * Compares two tokens in constant time by hashing both to fixed 32-byte SHA-256 digests.
 * Empty or non-string values always return false.
 *
 * @param {string} provided
 * @param {string} expected
 * @returns {Promise<boolean>}
 */
export async function safeTokenEquals(provided, expected) {
  if (
    typeof provided !== "string" ||
    typeof expected !== "string" ||
    provided.length === 0 ||
    expected.length === 0
  ) {
    return false;
  }

  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

/**
 * Validates request authentication against the expected server token.
 * Returns a 503 JSON Response when unconfigured, 401 JSON Response on mismatch,
 * or null when authorized.
 *
 * @param {Request} req
 * @param {string | undefined} expectedToken
 * @returns {Promise<Response | null>}
 */
export async function requireAuth(req, expectedToken) {
  if (typeof expectedToken !== "string" || expectedToken.trim().length === 0) {
    return Response.json(
      { error: "Server auth token is not configured" },
      { status: 503 },
    );
  }

  const provided = extractToken(req);
  const authorized = await safeTokenEquals(provided, expectedToken.trim());
  if (!authorized) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  return null;
}
