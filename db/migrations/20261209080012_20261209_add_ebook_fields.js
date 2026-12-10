/**
 * Add ebook-specific fields to ticu_items table
 * Run with: npm run db:migrate
 */
exports.up = function(knex) {
  return knex.schema
    .table('ticu_items', function(table) {
      // Ebook specific fields
      table.string('author', 100).nullable();
      table.string('file_path', 500).nullable(); // Path to PDF file
      table.string('cover_path', 500).nullable(); // Path to cover image
      table.string('format', 20).nullable(); // PDF, EPUB, etc.
      table.integer('category_id').unsigned().nullable().references('id').inTable('ticu_categories').onDelete('SET NULL');
      table.string('isbn', 20).nullable();
      table.integer('page_count').nullable();
      table.string('language', 10).defaultTo('en');
      table.text('short_description').nullable();
      table.boolean('is_featured').defaultTo(false);
      table.boolean('is_free').defaultTo(false);
      table.decimal('file_size_mb', 10, 2).nullable();
    })
    .table('ticu_categories', function(table) {
      // Add category type for ebook categorization
      table.string('type', 20).defaultTo('general'); // 'ebook', 'general', etc.
      table.string('icon', 50).nullable();
      table.integer('sort_order').defaultTo(0);
    });
};

exports.down = function(knex) {
  return knex.schema
    .table('ticu_items', function(table) {
      table.dropColumn('author');
      table.dropColumn('file_path');
      table.dropColumn('cover_path');
      table.dropColumn('format');
      table.dropColumn('category_id');
      table.dropColumn('isbn');
      table.dropColumn('page_count');
      table.dropColumn('language');
      table.dropColumn('short_description');
      table.dropColumn('is_featured');
      table.dropColumn('is_free');
      table.dropColumn('file_size_mb');
    })
    .table('ticu_categories', function(table) {
      table.dropColumn('type');
      table.dropColumn('icon');
      table.dropColumn('sort_order');
    });
};