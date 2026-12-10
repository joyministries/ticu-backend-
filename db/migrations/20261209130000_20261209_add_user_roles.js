/**
 * Add role column to ticu_users for role-based access (user | admin).
 * Idempotent so it is safe to run against a database that may already have it.
 */
exports.up = async function (knex) {
  const hasRole = await knex.schema.hasColumn('ticu_users', 'role');
  if (!hasRole) {
    await knex.schema.alterTable('ticu_users', (table) => {
      table.string('role', 20).notNullable().defaultTo('user');
      table.index('role');
    });
  }
};

exports.down = async function (knex) {
  const hasRole = await knex.schema.hasColumn('ticu_users', 'role');
  if (hasRole) {
    await knex.schema.alterTable('ticu_users', (table) => {
      table.dropColumn('role');
    });
  }
};
