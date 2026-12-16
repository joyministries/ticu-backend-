/**
 * Add optional profile fields to ticu_users so members can keep their contact
 * details up to date. Idempotent for databases that already have the columns.
 */
exports.up = async function (knex) {
  const hasPhone = await knex.schema.hasColumn('ticu_users', 'phone');
  const hasCountry = await knex.schema.hasColumn('ticu_users', 'country');
  if (!hasPhone || !hasCountry) {
    await knex.schema.alterTable('ticu_users', (table) => {
      if (!hasPhone) table.string('phone', 30).nullable();
      if (!hasCountry) table.string('country', 80).nullable();
    });
  }
};

exports.down = async function (knex) {
  const hasPhone = await knex.schema.hasColumn('ticu_users', 'phone');
  const hasCountry = await knex.schema.hasColumn('ticu_users', 'country');
  if (hasPhone || hasCountry) {
    await knex.schema.alterTable('ticu_users', (table) => {
      if (hasPhone) table.dropColumn('phone');
      if (hasCountry) table.dropColumn('country');
    });
  }
};
