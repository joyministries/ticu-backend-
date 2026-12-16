/**
 * Per-purchase ebook licenses, single-use download tokens, device tracking and
 * download audit logging.
 *
 * The license row is the source of truth for the 2-download limit, so the limit
 * is tracked per paid purchase (order + book), not per user or per book.
 */
const crypto = require('crypto');

function makeLicenseKey() {
  return crypto.randomBytes(24).toString('hex');
}

exports.up = async function (knex) {
  const hasLicenses = await knex.schema.hasTable('ticu_book_licenses');
  if (!hasLicenses) {
    await knex.schema.createTable('ticu_book_licenses', (table) => {
      table.increments('id').primary();
      table.integer('purchase_id').unsigned().nullable();
      table.integer('user_id').unsigned().notNullable().references('id').inTable('ticu_users').onDelete('CASCADE');
      table.integer('book_id').unsigned().notNullable().references('id').inTable('ticu_items').onDelete('CASCADE');
      table.string('license_key', 64).notNullable().unique();
      table.integer('download_count').unsigned().notNullable().defaultTo(0);
      table.integer('max_downloads').unsigned().notNullable().defaultTo(2);
      table.integer('max_devices').unsigned().notNullable().defaultTo(3);
      table.string('status', 20).notNullable().defaultTo('active'); // active | revoked
      table.timestamp('revoked_at').nullable();
      table.string('revoked_reason', 255).nullable();
      table.timestamp('created_at').defaultTo(knex.fn.now());
      table.timestamp('updated_at').defaultTo(knex.fn.now());

      table.unique(['purchase_id', 'book_id'], 'ticu_book_licenses_purchase_book_unique');
      table.index('purchase_id');
      table.index('user_id');
      table.index('book_id');
      table.index('status');
    });
  }

  const hasTokens = await knex.schema.hasTable('ticu_download_tokens');
  if (!hasTokens) {
    await knex.schema.createTable('ticu_download_tokens', (table) => {
      table.increments('id').primary();
      table.string('jti', 64).notNullable().unique();
      table.integer('license_id').unsigned().notNullable().references('id').inTable('ticu_book_licenses').onDelete('CASCADE');
      table.integer('user_id').unsigned().notNullable();
      table.integer('book_id').unsigned().notNullable();
      table.integer('purchase_id').unsigned().nullable();
      table.string('purpose', 20).notNullable().defaultTo('download'); // download | read
      table.string('session_id', 64).nullable();
      table.string('device_id_hash', 64).nullable();
      table.timestamp('expires_at').notNullable();
      table.timestamp('used_at').nullable();
      table.timestamp('created_at').defaultTo(knex.fn.now());

      table.index('jti');
      table.index('license_id');
      table.index('expires_at');
    });
  }

  const hasDevices = await knex.schema.hasTable('ticu_license_devices');
  if (!hasDevices) {
    await knex.schema.createTable('ticu_license_devices', (table) => {
      table.increments('id').primary();
      table.integer('license_id').unsigned().notNullable().references('id').inTable('ticu_book_licenses').onDelete('CASCADE');
      table.string('device_id_hash', 64).notNullable();
      table.string('ip_address', 64).nullable();
      table.string('user_agent', 512).nullable();
      table.timestamp('first_seen_at').defaultTo(knex.fn.now());
      table.timestamp('last_seen_at').defaultTo(knex.fn.now());

      table.unique(['license_id', 'device_id_hash']);
      table.index('last_seen_at');
    });
  }

  const hasLogs = await knex.schema.hasTable('ticu_download_logs');
  if (!hasLogs) {
    await knex.schema.createTable('ticu_download_logs', (table) => {
      table.increments('id').primary();
      table.integer('license_id').unsigned().nullable();
      table.integer('user_id').unsigned().nullable();
      table.integer('book_id').unsigned().nullable();
      table.integer('purchase_id').unsigned().nullable();
      table.string('token_jti', 64).nullable();
      table.string('action', 20).notNullable(); // download | read
      table.boolean('success').notNullable().defaultTo(false);
      table.string('reason', 120).nullable();
      table.string('ip_address', 64).nullable();
      table.string('user_agent', 512).nullable();
      table.timestamp('created_at').defaultTo(knex.fn.now());

      table.index('user_id');
      table.index('book_id');
      table.index('purchase_id');
      table.index('success');
      table.index('created_at');
    });
  }

  // Backfill one license for every existing paid library row that has an order.
  // Safe to run repeatedly: existing (purchase_id, book_id) licenses are kept.
  const hasLibrary = await knex.schema.hasTable('ticu_user_library');
  if (hasLibrary) {
    const rows = await knex('ticu_user_library')
      .whereNotNull('order_id')
      .select('order_id', 'user_id', 'book_id');

    for (const row of rows) {
      const existing = await knex('ticu_book_licenses')
        .where({ purchase_id: row.order_id, book_id: row.book_id })
        .first();
      if (!existing) {
        await knex('ticu_book_licenses')
          .insert({
            purchase_id: row.order_id,
            user_id: row.user_id,
            book_id: row.book_id,
            license_key: makeLicenseKey(),
            download_count: 0,
            max_downloads: 2,
            max_devices: 3,
            status: 'active',
          })
          .onConflict(['purchase_id', 'book_id'])
          .ignore();
      }
    }
  }
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('ticu_download_logs');
  await knex.schema.dropTableIfExists('ticu_license_devices');
  await knex.schema.dropTableIfExists('ticu_download_tokens');
  await knex.schema.dropTableIfExists('ticu_book_licenses');
};
