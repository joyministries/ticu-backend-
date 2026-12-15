/**
 * Per-book percentage discount. The backend always recalculates the charge from
 * this column, so the discounted price cannot be bypassed by a crafted checkout.
 *
 * Run with: npm run db:migrate
 */
exports.up = function(knex) {
  return knex.schema.table('ticu_items', function(table) {
    table.decimal('discount_percent', 5, 2).notNullable().defaultTo(0).after('prices');
  });
};

exports.down = function(knex) {
  return knex.schema.table('ticu_items', function(table) {
    table.dropColumn('discount_percent');
  });
};
