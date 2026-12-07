require('dotenv').config();
const express = require('express');
const cors = require('cors');
const knex = require('knex');
const knexConfig = require('./knexfile');

const app = express();
const PORT = process.env.PORT || 3002;

// Initialize Knex
const db = knex(knexConfig[process.env.NODE_ENV || 'development']);

// Make db available to routes
app.set('db', db);

// Table name constants
const TABLES = {
  USERS: 'ticu_users',
  ITEMS: 'ticu_items',
  CATEGORIES: 'ticu_categories',
  ITEM_CATEGORIES: 'ticu_item_categories'
};

// Middleware
app.use(cors({
  origin: ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:5500', 'http://127.0.0.1:5500'],
  credentials: true
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Health check endpoint
app.get('/api/health', async (req, res) => {
  try {
    // Test database connection
    await db.raw('SELECT 1');
    res.json({ 
      status: 'ok', 
      timestamp: new Date().toISOString(),
      service: 'ticu-backend',
      database: 'connected'
    });
  } catch (error) {
    res.status(503).json({ 
      status: 'error', 
      timestamp: new Date().toISOString(),
      service: 'ticu-backend',
      database: 'disconnected',
      error: error.message
    });
  }
});

// API Info
app.get('/api', (req, res) => {
  res.json({ 
    message: 'TICU API v1.0',
    endpoints: {
      health: '/api/health',
      users: '/api/users',
      items: '/api/items',
      categories: '/api/categories'
    }
  });
});

// ============ ITEMS ENDPOINTS ============

// Get all items with optional filtering
app.get('/api/items', async (req, res) => {
  try {
    const { user_id, category_id, is_active, limit = 50, offset = 0 } = req.query;
    
    let query = db(TABLES.ITEMS)
      .leftJoin(TABLES.USERS, `${TABLES.ITEMS}.user_id`, `${TABLES.USERS}.id`)
      .select(
        `${TABLES.ITEMS}.*`,
        `${TABLES.USERS}.username`,
        `${TABLES.USERS}.email`
      )
      .orderBy(`${TABLES.ITEMS}.created_at`, 'desc')
      .limit(parseInt(limit))
      .offset(parseInt(offset));

    if (user_id) query = query.where(`${TABLES.ITEMS}.user_id`, user_id);
    if (is_active !== undefined) query = query.where(`${TABLES.ITEMS}.is_active`, is_active === 'true');
    
    if (category_id) {
      query = query
        .join(TABLES.ITEM_CATEGORIES, `${TABLES.ITEMS}.id`, `${TABLES.ITEM_CATEGORIES}.item_id`)
        .where(`${TABLES.ITEM_CATEGORIES}.category_id`, category_id);
    }

    const items = await query;
    
    // Get categories for each item
    for (let item of items) {
      const categories = await db(TABLES.CATEGORIES)
        .join(TABLES.ITEM_CATEGORIES, `${TABLES.CATEGORIES}.id`, `${TABLES.ITEM_CATEGORIES}.category_id`)
        .where(`${TABLES.ITEM_CATEGORIES}.item_id`, item.id)
        .select(`${TABLES.CATEGORIES}.*`);
      item.categories = categories;
    }

    res.json({ success: true, data: items });
  } catch (error) {
    console.error('Error fetching items:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch items' });
  }
});

// Get single item with categories
app.get('/api/items/:id', async (req, res) => {
  try {
    const { id } = req.params;
    
    const item = await db(TABLES.ITEMS)
      .leftJoin(TABLES.USERS, `${TABLES.ITEMS}.user_id`, `${TABLES.USERS}.id`)
      .where(`${TABLES.ITEMS}.id`, id)
      .select(
        `${TABLES.ITEMS}.*`,
        `${TABLES.USERS}.username`,
        `${TABLES.USERS}.email`
      )
      .first();

    if (!item) {
      return res.status(404).json({ success: false, error: 'Item not found' });
    }

    const categories = await db(TABLES.CATEGORIES)
      .join(TABLES.ITEM_CATEGORIES, `${TABLES.CATEGORIES}.id`, `${TABLES.ITEM_CATEGORIES}.category_id`)
      .where(`${TABLES.ITEM_CATEGORIES}.item_id`, id)
      .select(`${TABLES.CATEGORIES}.*`);
    
    item.categories = categories;

    res.json({ success: true, data: item });
  } catch (error) {
    console.error('Error fetching item:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch item' });
  }
});

// Create new item
app.post('/api/items', async (req, res) => {
  try {
    const { name, description, user_id, category_ids = [], is_active = true } = req.body;

    if (!name || !user_id) {
      return res.status(400).json({ success: false, error: 'Name and user_id are required' });
    }

    // Verify user exists
    const user = await db(TABLES.USERS).where('id', user_id).first();
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const [item] = await db(TABLES.ITEMS)
      .insert({ name, description, user_id, is_active })
      .returning('*');

    // Add categories if provided
    if (category_ids.length > 0) {
      const categoryRelations = category_ids.map(catId => ({
        item_id: item.id,
        category_id: catId
      }));
      await db(TABLES.ITEM_CATEGORIES).insert(categoryRelations);
    }

    // Fetch created item with categories
    const categories = await db(TABLES.CATEGORIES)
      .join(TABLES.ITEM_CATEGORIES, `${TABLES.CATEGORIES}.id`, `${TABLES.ITEM_CATEGORIES}.category_id`)
      .where(`${TABLES.ITEM_CATEGORIES}.item_id`, item.id)
      .select(`${TABLES.CATEGORIES}.*`);

    item.categories = categories;

    res.status(201).json({ success: true, data: item });
  } catch (error) {
    console.error('Error creating item:', error);
    res.status(500).json({ success: false, error: 'Failed to create item' });
  }
});

// Update item
app.put('/api/items/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, description, user_id, category_ids, is_active } = req.body;

    const item = await db(TABLES.ITEMS).where('id', id).first();
    if (!item) {
      return res.status(404).json({ success: false, error: 'Item not found' });
    }

    // Update item
    const [updatedItem] = await db(TABLES.ITEMS)
      .where('id', id)
      .update({ 
        name: name ?? item.name,
        description: description ?? item.description,
        user_id: user_id ?? item.user_id,
        is_active: is_active ?? item.is_active,
        updated_at: new Date()
      })
      .returning('*');

    // Update categories if provided
    if (category_ids !== undefined) {
      await db(TABLES.ITEM_CATEGORIES).where('item_id', id).del();
      if (category_ids.length > 0) {
        const categoryRelations = category_ids.map(catId => ({
          item_id: id,
          category_id: catId
        }));
        await db(TABLES.ITEM_CATEGORIES).insert(categoryRelations);
      }
    }

    // Fetch updated item with categories
    const categories = await db(TABLES.CATEGORIES)
      .join(TABLES.ITEM_CATEGORIES, `${TABLES.CATEGORIES}.id`, `${TABLES.ITEM_CATEGORIES}.category_id`)
      .where(`${TABLES.ITEM_CATEGORIES}.item_id`, id)
      .select(`${TABLES.CATEGORIES}.*`);

    updatedItem.categories = categories;

    res.json({ success: true, data: updatedItem });
  } catch (error) {
    console.error('Error updating item:', error);
    res.status(500).json({ success: false, error: 'Failed to update item' });
  }
});

// Delete item
app.delete('/api/items/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const deleted = await db(TABLES.ITEMS).where('id', id).del();
    
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Item not found' });
    }

    res.json({ success: true, message: `Item ${id} deleted` });
  } catch (error) {
    console.error('Error deleting item:', error);
    res.status(500).json({ success: false, error: 'Failed to delete item' });
  }
});

// ============ USERS ENDPOINTS ============

// Get all users
app.get('/api/users', async (req, res) => {
  try {
    const { is_active, limit = 50, offset = 0 } = req.query;
    
    let query = db(TABLES.USERS)
      .select('id', 'username', 'email', 'first_name', 'last_name', 'is_active', 'created_at')
      .orderBy('created_at', 'desc')
      .limit(parseInt(limit))
      .offset(parseInt(offset));

    if (is_active !== undefined) query = query.where('is_active', is_active === 'true');

    const users = await query;
    res.json({ success: true, data: users });
  } catch (error) {
    console.error('Error fetching users:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch users' });
  }
});

// Get single user
app.get('/api/users/:id', async (req, res) => {
  try {
    const { id } = req.params;
    
    const user = await db(TABLES.USERS)
      .where('id', id)
      .select('id', 'username', 'email', 'first_name', 'last_name', 'is_active', 'created_at')
      .first();

    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    // Get user's items count
    const itemsCount = await db(TABLES.ITEMS).where('user_id', id).count('* as count').first();
    user.items_count = parseInt(itemsCount.count);

    res.json({ success: true, data: user });
  } catch (error) {
    console.error('Error fetching user:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch user' });
  }
});

// Create user
app.post('/api/users', async (req, res) => {
  try {
    const { username, email, password_hash, first_name, last_name, is_active = true } = req.body;

    if (!username || !email || !password_hash) {
      return res.status(400).json({ success: false, error: 'Username, email, and password_hash are required' });
    }

    const [user] = await db(TABLES.USERS)
      .insert({ username, email, password_hash, first_name, last_name, is_active })
      .returning(['id', 'username', 'email', 'first_name', 'last_name', 'is_active', 'created_at']);

    res.status(201).json({ success: true, data: user });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') { // MySQL unique violation
      return res.status(409).json({ success: false, error: 'Username or email already exists' });
    }
    console.error('Error creating user:', error);
    res.status(500).json({ success: false, error: 'Failed to create user' });
  }
});

// ============ CATEGORIES ENDPOINTS ============

// Get all categories
app.get('/api/categories', async (req, res) => {
  try {
    const categories = await db(TABLES.CATEGORIES).orderBy('name').select('*');
    res.json({ success: true, data: categories });
  } catch (error) {
    console.error('Error fetching categories:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch categories' });
  }
});

// Create category
app.post('/api/categories', async (req, res) => {
  try {
    const { name, description, color } = req.body;

    if (!name) {
      return res.status(400).json({ success: false, error: 'Name is required' });
    }

    const [category] = await db(TABLES.CATEGORIES)
      .insert({ name, description, color })
      .returning('*');

    res.status(201).json({ success: true, data: category });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, error: 'Category name already exists' });
    }
    console.error('Error creating category:', error);
    res.status(500).json({ success: false, error: 'Failed to create category' });
  }
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({ 
    success: false, 
    error: 'Internal server error',
    message: process.env.NODE_ENV === 'development' ? err.message : undefined
  });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({ 
    success: false, 
    error: 'Not found',
    path: req.originalUrl
  });
});

// Graceful shutdown
process.on('SIGINT', async () => {
  console.log('\nShutting down gracefully...');
  await db.destroy();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  console.log('\nShutting down gracefully...');
  await db.destroy();
  process.exit(0);
});

app.listen(PORT, () => {
  console.log(`🚀 TICU Backend running on http://localhost:${PORT}`);
  console.log(`📚 API Documentation: http://localhost:${PORT}/api`);
  console.log(`❤️  Health Check: http://localhost:${PORT}/api/health`);
  console.log(`🗄️  Database: ${knexConfig[process.env.NODE_ENV || 'development'].connection.database} (MySQL)`);
});

module.exports = app;