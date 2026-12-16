/**
 * Per-purchase ebook licenses.
 *
 * The license row (purchase_id + book_id) is the source of truth for:
 *  - download_count / max_downloads (default 2)
 *  - max_devices (default 3)
 *  - active / revoked status
 *
 * Download slots are reserved inside a transaction that locks both the
 * single-use token row and the license row, so concurrent requests cannot
 * exceed the limit.
 */
const crypto = require('crypto');

function makeError(code, message, status = 403) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

function hashDeviceId(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function truncate(value, max) {
  const text = String(value == null ? '' : value);
  return text.length > max ? text.slice(0, max) : text;
}

function makeLicenseKey() {
  return crypto.randomBytes(24).toString('hex');
}

async function ensureLicense(db, { userId, bookId, purchaseId }) {
  const uid = Number(userId);
  const bid = Number(bookId);
  const pid = purchaseId == null ? null : Number(purchaseId);

  let query = db('ticu_book_licenses').where({ user_id: uid, book_id: bid });
  if (pid != null) query = query.where({ purchase_id: pid });
  const existing = await query.orderBy('id', 'desc').first();
  if (existing) return existing;

  try {
    const result = await db('ticu_book_licenses').insert({
      purchase_id: pid,
      user_id: uid,
      book_id: bid,
      license_key: makeLicenseKey(),
      download_count: 0,
      max_downloads: 2,
      max_devices: 3,
      status: 'active',
    });
    const id = Array.isArray(result) ? result[0] : result;
    return db('ticu_book_licenses').where({ id }).first();
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      let retry = db('ticu_book_licenses').where({ user_id: uid, book_id: bid });
      if (pid != null) retry = retry.where({ purchase_id: pid });
      return retry.orderBy('id', 'desc').first();
    }
    throw error;
  }
}

async function ensureLicensesForOrder(db, { orderId, userId, items }) {
  const licenses = [];
  for (const item of items || []) {
    const bookId = Number(item.id);
    if (!Number.isFinite(bookId)) continue;
    licenses.push(await ensureLicense(db, { userId, bookId, purchaseId: orderId }));
  }
  return licenses;
}

async function getLicenseForUserBook(db, userId, bookId) {
  return db('ticu_book_licenses')
    .where({ user_id: Number(userId), book_id: Number(bookId) })
    .orderBy('id', 'desc')
    .first();
}

async function revokeLicensesForOrder(db, orderId, reason = 'revoked') {
  const pid = Number(orderId);
  const now = new Date();
  await db('ticu_book_licenses')
    .where({ purchase_id: pid })
    .update({
      status: 'revoked',
      revoked_at: now,
      revoked_reason: truncate(reason, 255),
      updated_at: now,
    });
  await db('ticu_user_library')
    .where({ order_id: pid })
    .update({ can_download: false, can_read_online: false });
}

/**
 * Register (or touch) a device against a license inside a transaction.
 * Returns { allowed, license, reason }.
 */
async function registerDevice(db, { licenseId, deviceHash, ip, userAgent }) {
  return db.transaction(async (trx) => {
    const license = await trx('ticu_book_licenses')
      .where({ id: Number(licenseId) })
      .forUpdate()
      .first();
    if (!license) return { allowed: false, reason: 'LICENSE_NOT_FOUND' };
    if (license.status !== 'active') return { allowed: false, reason: 'LICENSE_REVOKED', license };

    const hash = truncate(deviceHash, 64);
    const existing = await trx('ticu_license_devices')
      .where({ license_id: license.id, device_id_hash: hash })
      .first();
    if (existing) {
      await trx('ticu_license_devices')
        .where({ id: existing.id })
        .update({
          last_seen_at: new Date(),
          ip_address: truncate(ip, 64),
          user_agent: truncate(userAgent, 512),
        });
      return { allowed: true, license };
    }

    const countRow = await trx('ticu_license_devices')
      .where({ license_id: license.id })
      .count('* as count')
      .first();
    if (Number(countRow?.count || 0) >= Number(license.max_devices || 3)) {
      return { allowed: false, reason: 'DEVICE_LIMIT_REACHED', license };
    }

    await trx('ticu_license_devices').insert({
      license_id: license.id,
      device_id_hash: hash,
      ip_address: truncate(ip, 64),
      user_agent: truncate(userAgent, 512),
    });
    return { allowed: true, license };
  });
}

async function createTokenRecord(db, token) {
  await db('ticu_download_tokens').insert({
    jti: token.jti,
    license_id: Number(token.licenseId),
    user_id: Number(token.userId),
    book_id: Number(token.bookId),
    purchase_id: token.purchaseId == null ? null : Number(token.purchaseId),
    purpose: token.purpose || 'download',
    session_id: truncate(token.sessionId, 64) || null,
    device_id_hash: truncate(token.deviceHash, 64) || null,
    expires_at: new Date(token.expiresAt),
  });
}

/**
 * Verify a token row and atomically reserve one download slot.
 * `payload` is the verified signed-token payload: { u,b,o,l,p,s,j,e }.
 */
async function reserveAccess(db, payload, action) {
  if (!payload || !payload.j || !payload.l) {
    throw makeError('TOKEN_INVALID', 'This download link is invalid or has expired.');
  }

  return db.transaction(async (trx) => {
    const token = await trx('ticu_download_tokens')
      .where({ jti: String(payload.j) })
      .forUpdate()
      .first();
    if (!token) {
      throw makeError('TOKEN_INVALID', 'This download link is invalid or has expired.');
    }
    if (
      token.purpose !== payload.p ||
      Number(token.user_id) !== Number(payload.u) ||
      Number(token.book_id) !== Number(payload.b) ||
      Number(token.license_id) !== Number(payload.l)
    ) {
      throw makeError('TOKEN_INVALID', 'This download link is invalid or has expired.');
    }
    if (new Date(token.expires_at).getTime() < Date.now()) {
      throw makeError('TOKEN_EXPIRED', 'This download link has expired. Please request a new one.');
    }
    if (action === 'download' && token.used_at) {
      throw makeError('TOKEN_USED', 'This download link has already been used. Please request a new one.');
    }

    const license = await trx('ticu_book_licenses')
      .where({ id: token.license_id })
      .forUpdate()
      .first();
    if (!license) {
      throw makeError('LICENSE_NOT_FOUND', 'This purchase license could not be found.');
    }
    if (license.status !== 'active') {
      throw makeError('LICENSE_REVOKED', 'This purchase license has been revoked.');
    }
    if (
      Number(license.user_id) !== Number(payload.u) ||
      Number(license.book_id) !== Number(payload.b)
    ) {
      throw makeError('TOKEN_INVALID', 'This download link is invalid or has expired.');
    }

    if (action === 'download') {
      if (Number(license.download_count) >= Number(license.max_downloads)) {
        throw makeError(
          'DOWNLOAD_LIMIT_REACHED',
          'Download limit reached. You can continue reading online.'
        );
      }
      await trx('ticu_book_licenses')
        .where({ id: license.id })
        .update({
          download_count: trx.raw('download_count + 1'),
          updated_at: new Date(),
        });
      await trx('ticu_download_tokens')
        .where({ jti: token.jti })
        .update({ used_at: new Date() });
      const updated = await trx('ticu_book_licenses').where({ id: license.id }).first();
      return {
        license: updated,
        token,
        downloadNumber: Number(updated.download_count),
      };
    }

    // Read tokens are short-lived and tied to a license, but may be requested
    // more than once by the browser's PDF viewer (e.g. range requests).
    return { license, token, downloadNumber: Number(license.download_count) };
  });
}

/**
 * Reserve a download slot without a signed URL. Used when the purchase email
 * attaches a protected copy of the book: that attachment is download 1 of 2.
 */
async function reserveDownloadSlot(db, { licenseId, userId, bookId }) {
  return db.transaction(async (trx) => {
    const license = await trx('ticu_book_licenses')
      .where({ id: Number(licenseId) })
      .forUpdate()
      .first();
    if (!license) {
      throw makeError('LICENSE_NOT_FOUND', 'This purchase license could not be found.');
    }
    if (license.status !== 'active') {
      throw makeError('LICENSE_REVOKED', 'This purchase license has been revoked.');
    }
    if (
      Number(license.user_id) !== Number(userId) ||
      Number(license.book_id) !== Number(bookId)
    ) {
      throw makeError('TOKEN_INVALID', 'This download link is invalid or has expired.');
    }
    if (Number(license.download_count) >= Number(license.max_downloads)) {
      throw makeError(
        'DOWNLOAD_LIMIT_REACHED',
        'Download limit reached. You can continue reading online.'
      );
    }
    await trx('ticu_book_licenses')
      .where({ id: license.id })
      .update({
        download_count: trx.raw('download_count + 1'),
        updated_at: new Date(),
      });
    const updated = await trx('ticu_book_licenses').where({ id: license.id }).first();
    return {
      license: updated,
      downloadNumber: Number(updated.download_count),
    };
  });
}

/** Put an email-delivery slot back if the email could not be sent. */
async function releaseDownloadSlot(db, licenseId) {
  await db.transaction(async (trx) => {
    await trx('ticu_book_licenses')
      .where({ id: Number(licenseId) })
      .where('download_count', '>', 0)
      .update({
        download_count: trx.raw('download_count - 1'),
        updated_at: new Date(),
      });
  });
}

/**
 * If PDF processing fails before delivery starts, put the reserved slot and
 * one-time token back so a transient error does not cost the buyer a download.
 */
async function releaseDownloadReservation(db, { jti, licenseId }) {
  await db.transaction(async (trx) => {
    await trx('ticu_book_licenses')
      .where({ id: Number(licenseId) })
      .where('download_count', '>', 0)
      .update({
        download_count: trx.raw('download_count - 1'),
        updated_at: new Date(),
      });
    await trx('ticu_download_tokens')
      .where({ jti: String(jti) })
      .update({ used_at: null });
  });
}

async function logAttempt(db, entry) {
  try {
    await db('ticu_download_logs').insert({
      license_id: entry.licenseId == null ? null : Number(entry.licenseId),
      user_id: entry.userId == null ? null : Number(entry.userId),
      book_id: entry.bookId == null ? null : Number(entry.bookId),
      purchase_id: entry.purchaseId == null ? null : Number(entry.purchaseId),
      token_jti: truncate(entry.jti, 64) || null,
      action: entry.action || 'download',
      success: Boolean(entry.success),
      reason: truncate(entry.reason, 120) || null,
      ip_address: truncate(entry.ip, 64) || null,
      user_agent: truncate(entry.userAgent, 512) || null,
    });
  } catch (error) {
    console.error('Failed to write download audit log:', error.message);
  }
}

module.exports = {
  hashDeviceId,
  ensureLicense,
  ensureLicensesForOrder,
  getLicenseForUserBook,
  revokeLicensesForOrder,
  registerDevice,
  createTokenRecord,
  reserveAccess,
  reserveDownloadSlot,
  releaseDownloadSlot,
  releaseDownloadReservation,
  logAttempt,
};
