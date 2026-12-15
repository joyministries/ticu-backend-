/**
 * Track the merchant notification separately from the buyer receipt so a
 * failed buyer email does not suppress the internal purchase alert, and a
 * retry does not send the alert twice.
 *
 * Run with: npm run db:migrate
 */
exports.up = function(knex) {
  return knex.schema.table('ticu_orders', function(table) {
    table.timestamp('admin_notified_at').nullable().after('email_sent_at');
  });
};

exports.down = function(knex) {
  return knex.schema.table('ticu_orders', function(table) {
    table.dropColumn('admin_notified_at');
  });
};
