/**
 * Add orders and user_library tables for purchase tracking
 * Run with: npm run db:migrate
 */
exports.up = function(knex) {
  return knex.schema
    .createTable('ticu_orders', function(table) {
      table.increments('id').primary();
      table.integer('user_id').unsigned().references('id').inTable('ticu_users').onDelete('CASCADE');
      table.string('currency', 3).notNullable();
      table.decimal('subtotal', 12, 2).notNullable();
      table.decimal('tax', 12, 2).notNullable();
      table.decimal('total', 12, 2).notNullable();
      table.string('status', 20).defaultTo('pending'); // pending, completed, failed, refunded
      table.string('payment_method', 50); // payfast, stripe, etc.
      table.string('payment_reference', 100); // External payment reference
      table.json('items'); // Snapshot of items at purchase time
      table.timestamp('created_at').defaultTo(knex.fn.now());
      table.timestamp('updated_at').defaultTo(knex.fn.now());
      table.timestamp('completed_at');
      
      table.index('user_id');
      table.index('status');
      table.index('payment_reference');
    })
    .createTable('ticu_user_library', function(table) {
      table.increments('id').primary();
      table.integer('user_id').unsigned().references('id').inTable('ticu_users').onDelete('CASCADE');
      table.integer('book_id').unsigned().references('id').inTable('ticu_items').onDelete('CASCADE');
      table.integer('order_id').unsigned().references('id').inTable('ticu_orders').onDelete('SET NULL');
      table.decimal('price_paid', 12, 2).notNullable();
      table.string('currency', 3).notNullable();
      table.boolean('can_download').defaultTo(true);
      table.boolean('can_read_online').defaultTo(true);
      table.timestamp('purchased_at').defaultTo(knex.fn.now());
      table.timestamp('created_at').defaultTo(knex.fn.now());
      
      // Unique constraint - one entry per user per book
      table.unique(['user_id', 'book_id']);
      
      table.index('user_id');
      table.index('book_id');
      table.index('order_id');
    });
};

exports.down = function(knex) {
  return knex.schema
    .dropTableIfExists('ticu_user_library')
    .dropTableIfExists('ticu_orders');
};