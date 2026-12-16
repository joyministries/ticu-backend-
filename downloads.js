/**
 * Signed, short-lived ebook access tokens + private ebook path resolution.
 *
 * The PDFs live in ./private/ebooks and are never served statically. The only
 * way to read one is a signed token minted after the library row and purchase
 * license say the buyer paid. Tokens expire after 5 minutes. Download tokens
 * also carry a one-time jti that is consumed atomically in the database.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PRIVATE_DIR = path.join(__dirname, 'private', 'ebooks');
const DEFAULT_TTL_MS = 5 * 60 * 1000; // 5 minutes

function secret() {
  return (
    process.env.DOWNLOAD_SECRET ||
    process.env.PAYFAST_PASSPHRASE ||
    'ticu-download-dev-secret'
  );
}

function base64url(input) {
  return Buffer.from(input).toString('base64url');
}

function timingSafeEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * Mint a signed token and return it together with its jti/payload so the
 * caller can persist the token row used for single-use enforcement.
 */
function signAccessToken(opts = {}) {
  const ttlMs = opts.ttlMs == null ? DEFAULT_TTL_MS : Number(opts.ttlMs);
  const jti = opts.jti || crypto.randomBytes(24).toString('base64url');
  const payload = {
    u: Number(opts.userId),
    b: Number(opts.bookId),
    o: opts.orderId == null ? null : Number(opts.orderId),
    l: opts.licenseId == null ? null : Number(opts.licenseId),
    p: opts.purpose || 'download',
    s: opts.sessionId || null,
    j: jti,
    e: Date.now() + ttlMs,
  };
  const encoded = base64url(JSON.stringify(payload));
  const signature = crypto.createHmac('sha256', secret()).update(encoded).digest('base64url');
  return {
    token: `${encoded}.${signature}`,
    jti,
    payload,
    expiresAt: payload.e,
  };
}

/** Backwards-compatible helper for callers that only need the token string. */
function signDownloadToken(userId, bookId, ttlMs = DEFAULT_TTL_MS) {
  return signAccessToken({ userId, bookId, purpose: 'download', ttlMs }).token;
}

/**
 * Verify a token signature/expiry. Returns the payload when valid and, when
 * `bookId` is given, when it was minted for that exact book. Returns null otherwise.
 */
function verifyDownloadToken(token, bookId) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  const expected = crypto.createHmac('sha256', secret()).update(payload).digest('base64url');
  if (!timingSafeEqual(signature, expected)) return null;

  let data;
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!data || !Number.isFinite(Number(data.u)) || !Number.isFinite(Number(data.b))) return null;
  if (!Number.isFinite(Number(data.e)) || Number(data.e) < Date.now()) return null;
  if (bookId != null && Number(data.b) !== Number(bookId)) return null;
  return data;
}

/**
 * Resolve the private PDF for an item. Only the basename of the stored
 * file_path is used, and the result must stay inside PRIVATE_DIR, so a crafted
 * row cannot traverse out of the ebook directory.
 */
function privatePdfPath(book) {
  const base = path.basename(String(book?.file_path || ''));
  if (!base || !/\.pdf$/i.test(base)) return null;

  const root = path.resolve(PRIVATE_DIR);
  const resolved = path.resolve(root, base);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) return null;
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return null;
  return resolved;
}

function apiBase() {
  return (
    process.env.PUBLIC_API_ORIGIN ||
    process.env.BACKEND_URL ||
    ''
  ).replace(/\/+$/, '');
}

/** Absolute URL for a download/read token, or a relative path locally. */
function tokenUrl(kind, bookId, token) {
  const suffix = `/api/books/${encodeURIComponent(bookId)}/${kind}?token=${encodeURIComponent(token)}`;
  return `${apiBase()}${suffix}`;
}

module.exports = {
  PRIVATE_DIR,
  DEFAULT_TTL_MS,
  signAccessToken,
  signDownloadToken,
  verifyDownloadToken,
  privatePdfPath,
  tokenUrl
};
