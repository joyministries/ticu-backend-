/**
 * Delivery email for purchased ebooks.
 *
 * `delivery_email` is the address the buyer wants the ebook sent to (it may
 * differ from the account email). `email_sent_at` records a successful send so
 * the ITN and the admin "mark completed" path never send twice.
 */
exports.up = async function up(knex) {
  const hasDelivery = await knex.schema.hasColumn('ticu_orders', 'delivery_email');
  const hasSent = await knex.schema.hasColumn('ticu_orders', 'email_sent_at');

  if (!hasDelivery || !hasSent) {
    await knex.schema.alterTable('ticu_orders', (table) => {
      if (!hasDelivery) table.string('delivery_email', 255).nullable().after('payment_method');
      if (!hasSent) table.timestamp('email_sent_at').nullable().after('delivery_email');
    });
  }
};

exports.down = async function down(knex) {
  const hasDelivery = await knex.schema.hasColumn('ticu_orders', 'delivery_email');
  const hasSent = await knex.schema.hasColumn('ticu_orders', 'email_sent_at');

  if (hasDelivery || hasSent) {
    await knex.schema.alterTable('ticu_orders', (table) => {
      if (hasSent) table.dropColumn('email_sent_at');
      if (hasDelivery) table.dropColumn('delivery_email');
    });
  }
};
