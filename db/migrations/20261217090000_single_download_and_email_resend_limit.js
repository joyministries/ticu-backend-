/**
 * Tighten purchase-email delivery rules:
 *  - each purchase license allows 1 website download (was 2)
 *  - an order's purchase email may be resent at most once
 */
exports.up = async function (knex) {
  const hasLicenses = await knex.schema.hasTable('ticu_book_licenses');
  if (hasLicenses) {
    await knex('ticu_book_licenses')
      .where('max_downloads', '!=', 1)
      .update({ max_downloads: 1, updated_at: new Date() });

    await knex.raw(
      'ALTER TABLE `ticu_book_licenses` MODIFY COLUMN `max_downloads` INT UNSIGNED NOT NULL DEFAULT 1'
    );
  }

  const hasOrders = await knex.schema.hasTable('ticu_orders');
  if (hasOrders) {
    const hasColumn = await knex.schema.hasColumn('ticu_orders', 'email_resend_count');
    if (!hasColumn) {
      await knex.schema.alterTable('ticu_orders', (table) => {
        table.integer('email_resend_count').unsigned().notNullable().defaultTo(0);
      });
    }
  }
};

exports.down = async function (knex) {
  const hasOrders = await knex.schema.hasTable('ticu_orders');
  if (hasOrders) {
    const hasColumn = await knex.schema.hasColumn('ticu_orders', 'email_resend_count');
    if (hasColumn) {
      await knex.schema.alterTable('ticu_orders', (table) => {
        table.dropColumn('email_resend_count');
      });
    }
  }

  const hasLicenses = await knex.schema.hasTable('ticu_book_licenses');
  if (hasLicenses) {
    await knex('ticu_book_licenses').update({ max_downloads: 2, updated_at: new Date() });
    await knex.raw(
      'ALTER TABLE `ticu_book_licenses` MODIFY COLUMN `max_downloads` INT UNSIGNED NOT NULL DEFAULT 2'
    );
  }
};
