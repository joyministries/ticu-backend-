/**
 * Initial migration - Create users and items tables with ticu_ prefix
 * Run with: npm run db:migrate
 */
exports.up = function(knex) {
  return knex.schema
    .createTable('ticu_users', function(table) {
      table.increments('id').primary();
      table.string('username', 50).notNullable().unique();
      table.string('email', 100).notNullable().unique();
      table.string('password_hash', 255).notNullable();
      table.string('first_name', 50);
      table.string('last_name', 50);
      table.boolean('is_active').defaultTo(true);
      table.timestamp('created_at').defaultTo(knex.fn.now());
      table.timestamp('updated_at').defaultTo(knex.fn.now());
      
      // Indexes
      table.index('email');
      table.index('username');
    })
    .createTable('ticu_items', function(table) {
      table.increments('id').primary();
      table.string('name', 100).notNullable();
      table.text('description');
      table.integer('user_id').unsigned().references('id').inTable('ticu_users').onDelete('CASCADE');
      table.boolean('is_active').defaultTo(true);
      table.timestamp('created_at').defaultTo(knex.fn.now());
      table.timestamp('updated_at').defaultTo(knex.fn.now());
      
      // Indexes
      table.index('user_id');
      table.index('name');
    })
    .createTable('ticu_categories', function(table) {
      table.increments('id').primary();
      table.string('name', 50).notNullable().unique();
      table.text('description');
      table.string('color', 7); // Hex color code
      table.timestamp('created_at').defaultTo(knex.fn.now());
      table.timestamp('updated_at').defaultTo(knex.fn.now());
    })
    .createTable('ticu_item_categories', function(table) {
      table.increments('id').primary();
      table.integer('item_id').unsigned().references('id').inTable('ticu_items').onDelete('CASCADE');
      table.integer('category_id').unsigned().references('id').inTable('ticu_categories').onDelete('CASCADE');
      table.timestamp('created_at').defaultTo(knex.fn.now());
      
      // Unique constraint to prevent duplicates
      table.unique(['item_id', 'category_id']);
    });
};

exports.down = function(knex) {
  return knex.schema
    .dropTableIfExists('ticu_item_categories')
    .dropTableIfExists('ticu_categories')
    .dropTableIfExists('ticu_items')
    .dropTableIfExists('ticu_users');
};