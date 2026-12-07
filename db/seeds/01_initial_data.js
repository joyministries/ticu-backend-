/**
 * Seed file for initial data
 * Run with: npm run db:seed
 */
exports.seed = async function(knex) {
  // Deletes ALL existing entries
  await knex('ticu_item_categories').del();
  await knex('ticu_categories').del();
  await knex('ticu_items').del();
  await knex('ticu_users').del();

  // Insert users - MySQL returns array of IDs directly
  const userIds = await knex('ticu_users').insert([
    {
      username: 'admin',
      email: 'admin@ticu.local',
      password_hash: '$2b$10$examplehashedpassword', // In production, use bcrypt
      first_name: 'Admin',
      last_name: 'User',
      is_active: true
    },
    {
      username: 'demo_user',
      email: 'demo@ticu.local',
      password_hash: '$2b$10$examplehashedpassword',
      first_name: 'Demo',
      last_name: 'User',
      is_active: true
    }
  ]);

  // Insert categories
  const categoryIds = await knex('ticu_categories').insert([
    { name: 'Work', description: 'Work related items', color: '#3B82F6' },
    { name: 'Personal', description: 'Personal items', color: '#10B981' },
    { name: 'Urgent', description: 'Urgent priority items', color: '#EF4444' },
    { name: 'Learning', description: 'Learning and development', color: '#8B5CF6' }
  ]);

  // Insert items
  const itemIds = await knex('ticu_items').insert([
    {
      name: 'Setup Development Environment',
      description: 'Configure IDE, install dependencies, setup database',
      user_id: userIds[0],
      is_active: true
    },
    {
      name: 'Create API Endpoints',
      description: 'Build RESTful API for frontend consumption',
      user_id: userIds[0],
      is_active: true
    },
    {
      name: 'Design Database Schema',
      description: 'Plan tables, relationships, and migrations',
      user_id: userIds[0],
      is_active: true
    },
    {
      name: 'Write Documentation',
      description: 'Document API endpoints and setup process',
      user_id: userIds[1],
      is_active: true
    },
    {
      name: 'Test Frontend Integration',
      description: 'Verify frontend connects to backend correctly',
      user_id: userIds[1],
      is_active: true
    }
  ]);

  // Insert item_categories relationships
  await knex('ticu_item_categories').insert([
    { item_id: itemIds[0], category_id: categoryIds[0] }, // Setup -> Work
    { item_id: itemIds[0], category_id: categoryIds[3] }, // Setup -> Learning
    { item_id: itemIds[1], category_id: categoryIds[0] }, // API -> Work
    { item_id: itemIds[1], category_id: categoryIds[2] }, // API -> Urgent
    { item_id: itemIds[2], category_id: categoryIds[0] }, // Schema -> Work
    { item_id: itemIds[2], category_id: categoryIds[3] }, // Schema -> Learning
    { item_id: itemIds[3], category_id: categoryIds[1] }, // Docs -> Personal
    { item_id: itemIds[4], category_id: categoryIds[0] }, // Test -> Work
    { item_id: itemIds[4], category_id: categoryIds[2] }  // Test -> Urgent
  ]);
};