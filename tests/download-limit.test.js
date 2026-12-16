/**
 * Integration test for the per-purchase download limit.
 *
 * Run with:
 *   cd TICU-BACKEND && NODE_ENV=production node --test tests/download-limit.test.js
 *
 * It creates a temporary user/license/tokens in the configured database and
 * removes everything in the finally block. The race test fires two concurrent
 * reserves at a license with max_downloads=1 and asserts exactly one wins.
 */
const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const knex = require('knex');
const config = require('../knexfile');
const licenses = require('../licenses');

const db = knex(config[process.env.NODE_ENV || 'development']);
const suffix = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
let tempUserId = null;
let licenseId = null;
let bookId = null;

async function createToken({ jti, purpose = 'download', expiresAt }) {
  await db('ticu_download_tokens').insert({
    jti,
    license_id: licenseId,
    user_id: tempUserId,
    book_id: bookId,
    purchase_id: null,
    purpose,
    session_id: `test-session-${suffix}`,
    device_id_hash: licenses.hashDeviceId(`test-device-${suffix}`),
    expires_at: expiresAt,
  });
}

function payloadFor(jti, purpose = 'download') {
  return {
    u: tempUserId,
    b: bookId,
    o: null,
    l: licenseId,
    p: purpose,
    s: `test-session-${suffix}`,
    j: jti,
    e: Date.now() + 5 * 60 * 1000,
  };
}

test('two concurrent downloads cannot exceed the per-purchase limit', async () => {
  try {
    const [userResult] = await db('ticu_users').insert({
      username: `limit-test-${suffix}`.slice(0, 50),
      email: `limit-test-${suffix}@example.test`,
      password_hash: 'not-a-real-hash',
      first_name: 'Limit',
      last_name: 'Test',
      role: 'user',
      is_active: true,
    });
    tempUserId = userResult;

    const book = await db('ticu_items').select('id').orderBy('id', 'asc').first();
    assert.ok(book, 'an existing book is required for the license FK');
    bookId = book.id;

    const [licenseResult] = await db('ticu_book_licenses').insert({
      purchase_id: null,
      user_id: tempUserId,
      book_id: bookId,
      license_key: crypto.randomBytes(24).toString('hex'),
      download_count: 0,
      max_downloads: 1,
      max_devices: 3,
      status: 'active',
    });
    licenseId = licenseResult;

    const jtiA = crypto.randomBytes(16).toString('hex');
    const jtiB = crypto.randomBytes(16).toString('hex');
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    await createToken({ jti: jtiA, expiresAt });
    await createToken({ jti: jtiB, expiresAt });

    const results = await Promise.allSettled([
      licenses.reserveAccess(db, payloadFor(jtiA), 'download'),
      licenses.reserveAccess(db, payloadFor(jtiB), 'download'),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'exactly one concurrent download should win');
    assert.equal(rejected.length, 1, 'the second concurrent download should be rejected');
    assert.equal(rejected[0].reason.code, 'DOWNLOAD_LIMIT_REACHED');

    const license = await db('ticu_book_licenses').where({ id: licenseId }).first();
    assert.equal(Number(license.download_count), 1, 'limit counter must not exceed max');

    const tokens = await db('ticu_download_tokens').where({ license_id: licenseId });
    const used = tokens.filter((t) => t.used_at);
    assert.equal(used.length, 1, 'only the winning token is consumed');

    // Reusing the winning token must be rejected as single-use.
    const winningJti = used[0].jti;
    await assert.rejects(
      () => licenses.reserveAccess(db, payloadFor(winningJti), 'download'),
      (error) => error.code === 'TOKEN_USED'
    );

    // A download token minted for the same license after the limit is reached
    // must be denied even before it is used.
    const jtiC = crypto.randomBytes(16).toString('hex');
    await createToken({ jti: jtiC, expiresAt });
    await assert.rejects(
      () => licenses.reserveAccess(db, payloadFor(jtiC), 'download'),
      (error) => error.code === 'DOWNLOAD_LIMIT_REACHED'
    );
  } finally {
    if (licenseId) {
      await db('ticu_download_tokens').where({ license_id: licenseId }).del();
      await db('ticu_license_devices').where({ license_id: licenseId }).del();
      await db('ticu_download_logs').where({ license_id: licenseId }).del();
      await db('ticu_book_licenses').where({ id: licenseId }).del();
    }
    if (tempUserId) {
      await db('ticu_users').where({ id: tempUserId }).del();
    }
  }
});

test('default 2-download allowance allows exactly two copies then blocks the third', async () => {
  const s = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  let uid = null;
  let lid = null;
  try {
    const [userResult] = await db('ticu_users').insert({
      username: `limit-two-${s}`.slice(0, 50),
      email: `limit-two-${s}@example.test`,
      password_hash: 'not-a-real-hash',
      first_name: 'Limit',
      last_name: 'Two',
      role: 'user',
      is_active: true,
    });
    uid = userResult;
    const book = await db('ticu_items').select('id').orderBy('id', 'asc').first();
    const [licenseResult] = await db('ticu_book_licenses').insert({
      purchase_id: null,
      user_id: uid,
      book_id: book.id,
      license_key: crypto.randomBytes(24).toString('hex'),
      download_count: 0,
      max_downloads: 2,
      max_devices: 3,
      status: 'active',
    });
    lid = licenseResult;

    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    const jtis = [0, 1, 2].map(() => crypto.randomBytes(16).toString('hex'));
    for (const jti of jtis) {
      await db('ticu_download_tokens').insert({
        jti,
        license_id: lid,
        user_id: uid,
        book_id: book.id,
        purchase_id: null,
        purpose: 'download',
        session_id: `test-two-${s}`,
        device_id_hash: licenses.hashDeviceId(`device-two-${s}`),
        expires_at: expiresAt,
      });
    }
    const payload = (jti) => ({
      u: uid,
      b: book.id,
      o: null,
      l: lid,
      p: 'download',
      s: `test-two-${s}`,
      j: jti,
      e: Date.now() + 5 * 60 * 1000,
    });
    const results = await Promise.allSettled(
      jtis.map((jti) => licenses.reserveAccess(db, payload(jti), 'download'))
    );
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2);
    assert.equal(results.filter((r) => r.status === 'rejected').length, 1);
    const rejected = results.find((r) => r.status === 'rejected');
    assert.equal(rejected.reason.code, 'DOWNLOAD_LIMIT_REACHED');
    const license = await db('ticu_book_licenses').where({ id: lid }).first();
    assert.equal(Number(license.download_count), 2);
  } finally {
    if (lid) {
      await db('ticu_download_tokens').where({ license_id: lid }).del();
      await db('ticu_license_devices').where({ license_id: lid }).del();
      await db('ticu_download_logs').where({ license_id: lid }).del();
      await db('ticu_book_licenses').where({ id: lid }).del();
    }
    if (uid) await db('ticu_users').where({ id: uid }).del();
  }
});

test('license device limit and revocation are enforced', async () => {
  const s = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  let uid = null;
  let lid = null;
  try {
    const [userResult] = await db('ticu_users').insert({
      username: `limit-dev-${s}`.slice(0, 50),
      email: `limit-dev-${s}@example.test`,
      password_hash: 'not-a-real-hash',
      first_name: 'Limit',
      last_name: 'Device',
      role: 'user',
      is_active: true,
    });
    uid = userResult;
    const book = await db('ticu_items').select('id').orderBy('id', 'asc').first();
    const [licenseResult] = await db('ticu_book_licenses').insert({
      purchase_id: null,
      user_id: uid,
      book_id: book.id,
      license_key: crypto.randomBytes(24).toString('hex'),
      download_count: 0,
      max_downloads: 2,
      max_devices: 1,
      status: 'active',
    });
    lid = licenseResult;

    const first = await licenses.registerDevice(db, {
      licenseId: lid,
      deviceHash: licenses.hashDeviceId(`device-a-${s}`),
      ip: '127.0.0.1',
      userAgent: 'test',
    });
    assert.equal(first.allowed, true);
    const second = await licenses.registerDevice(db, {
      licenseId: lid,
      deviceHash: licenses.hashDeviceId(`device-b-${s}`),
      ip: '127.0.0.1',
      userAgent: 'test',
    });
    assert.equal(second.allowed, false);
    assert.equal(second.reason, 'DEVICE_LIMIT_REACHED');

    const jti = crypto.randomBytes(16).toString('hex');
    await db('ticu_download_tokens').insert({
      jti,
      license_id: lid,
      user_id: uid,
      book_id: book.id,
      purchase_id: null,
      purpose: 'download',
      session_id: `test-dev-${s}`,
      device_id_hash: licenses.hashDeviceId(`device-a-${s}`),
      expires_at: new Date(Date.now() + 5 * 60 * 1000),
    });
    await db('ticu_book_licenses').where({ id: lid }).update({
      status: 'revoked',
      revoked_at: new Date(),
      revoked_reason: 'test-refund',
    });
    await assert.rejects(
      () =>
        licenses.reserveAccess(
          db,
          {
            u: uid,
            b: book.id,
            o: null,
            l: lid,
            p: 'download',
            s: `test-dev-${s}`,
            j: jti,
            e: Date.now() + 5 * 60 * 1000,
          },
          'download'
        ),
      (error) => error.code === 'LICENSE_REVOKED'
    );
  } finally {
    if (lid) {
      await db('ticu_download_tokens').where({ license_id: lid }).del();
      await db('ticu_license_devices').where({ license_id: lid }).del();
      await db('ticu_download_logs').where({ license_id: lid }).del();
      await db('ticu_book_licenses').where({ id: lid }).del();
    }
    if (uid) await db('ticu_users').where({ id: uid }).del();
  }
});

after(async () => {
  await db.destroy();
});

test('email delivery reserves and releases download slots', async () => {
  const s = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  let uid = null;
  let lid = null;
  try {
    const [userResult] = await db('ticu_users').insert({
      username: `limit-email-${s}`.slice(0, 50),
      email: `limit-email-${s}@example.test`,
      password_hash: 'not-a-real-hash',
      first_name: 'Limit',
      last_name: 'Email',
      role: 'user',
      is_active: true,
    });
    uid = userResult;
    const book = await db('ticu_items').select('id').orderBy('id', 'asc').first();
    const [licenseResult] = await db('ticu_book_licenses').insert({
      purchase_id: null,
      user_id: uid,
      book_id: book.id,
      license_key: crypto.randomBytes(24).toString('hex'),
      download_count: 0,
      max_downloads: 2,
      max_devices: 3,
      status: 'active',
    });
    lid = licenseResult;

    const first = await licenses.reserveDownloadSlot(db, {
      licenseId: lid,
      userId: uid,
      bookId: book.id,
    });
    assert.equal(first.downloadNumber, 1);

    const second = await licenses.reserveDownloadSlot(db, {
      licenseId: lid,
      userId: uid,
      bookId: book.id,
    });
    assert.equal(second.downloadNumber, 2);

    await assert.rejects(
      () =>
        licenses.reserveDownloadSlot(db, {
          licenseId: lid,
          userId: uid,
          bookId: book.id,
        }),
      (error) => error.code === 'DOWNLOAD_LIMIT_REACHED'
    );

    // A failed email releases the slot it reserved.
    await licenses.releaseDownloadSlot(db, lid);
    let license = await db('ticu_book_licenses').where({ id: lid }).first();
    assert.equal(Number(license.download_count), 1);

    const third = await licenses.reserveDownloadSlot(db, {
      licenseId: lid,
      userId: uid,
      bookId: book.id,
    });
    assert.equal(third.downloadNumber, 2);
    license = await db('ticu_book_licenses').where({ id: lid }).first();
    assert.equal(Number(license.download_count), 2);
  } finally {
    if (lid) {
      await db('ticu_download_tokens').where({ license_id: lid }).del();
      await db('ticu_license_devices').where({ license_id: lid }).del();
      await db('ticu_download_logs').where({ license_id: lid }).del();
      await db('ticu_book_licenses').where({ id: lid }).del();
    }
    if (uid) await db('ticu_users').where({ id: uid }).del();
  }
});
