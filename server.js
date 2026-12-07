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
  ITEM_CATEGORIES: 'ticu_item_categories',
  ORDERS: 'ticu_orders',
  USER_LIBRARY: 'ticu_user_library'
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

// ============ ORDERS ENDPOINTS ============

// Create order (checkout)
app.post('/api/orders', async (req, res) => {
  try {
    const { user_id, currency, items, payment_method = 'payfast' } = req.body;

    if (!user_id || !currency || !items || !items.length) {
      return res.status(400).json({ success: false, error: 'user_id, currency, and items are required' });
    }

    // Verify user exists
    const user = await db(TABLES.USERS).where('id', user_id).first();
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    // Calculate totals
    let subtotal = 0;
    const orderItems = [];

    for (const item of items) {
      const book = await db(TABLES.ITEMS).where('id', item.id).first();
      if (!book) {
        return res.status(404).json({ success: false, error: `Book ${item.id} not found` });
      }
      // Price comes from frontend (item.price) or fallback to 0
      const price = item.price ?? 0;
      const quantity = item.quantity || 1;
      const lineTotal = price * quantity;
      subtotal += lineTotal;
      orderItems.push({
        id: book.id,
        title: book.name,
        author: book.author || '',
        quantity,
        price,
        currency,
        line_total: lineTotal
      });
    }

    const tax = subtotal * 0.16; // 16% VAT
    const total = subtotal + tax;

    // Create order
    const insertResult = await db(TABLES.ORDERS)
      .insert({
        user_id,
        currency,
        subtotal,
        tax,
        total,
        status: 'pending',
        payment_method,
        items: JSON.stringify(orderItems)
      });
    
    // Get the created order (MySQL doesn't support returning)
    const orderId = Array.isArray(insertResult) ? insertResult[0] : insertResult;
    const createdOrder = await db(TABLES.ORDERS).where('id', orderId).first();

    // Add to user library (for each item)
    for (const item of orderItems) {
      await db('ticu_user_library')
        .insert({
          user_id,
          book_id: item.id,
          order_id: orderId,
          price_paid: item.price,
          currency: item.currency,
          can_download: true,
          can_read_online: true
        })
        .onConflict(['user_id', 'book_id'])
        .ignore(); // Skip if already in library
    }

    res.status(201).json({ 
      success: true, 
      data: {
        ...createdOrder,
        items: orderItems
      }
    });
  } catch (error) {
    console.error('Error creating order:', error);
    res.status(500).json({ success: false, error: 'Failed to create order' });
  }
});

// Get user's orders
app.get('/api/orders', async (req, res) => {
  try {
    const { user_id, status, limit = 50, offset = 0 } = req.query;
    
    if (!user_id) {
      return res.status(400).json({ success: false, error: 'user_id is required' });
    }

    let query = db('ticu_orders')
      .where('user_id', user_id)
      .orderBy('created_at', 'desc')
      .limit(parseInt(limit))
      .offset(parseInt(offset));

    if (status) query = query.where('status', status);

    const orders = await query;
    
    // Parse items JSON
    for (let order of orders) {
      order.items = JSON.parse(order.items || '[]');
    }

    res.json({ success: true, data: orders });
  } catch (error) {
    console.error('Error fetching orders:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch orders' });
  }
});

// Get single order
app.get('/api/orders/:id', async (req, res) => {
  try {
    const { id } = req.params;
    
    const order = await db('ticu_orders').where('id', id).first();
    
    if (!order) {
      return res.status(404).json({ success: false, error: 'Order not found' });
    }
    
    order.items = JSON.parse(order.items || '[]');
    
    res.json({ success: true, data: order });
  } catch (error) {
    console.error('Error fetching order:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch order' });
  }
});

// Update order status (for payment webhooks)
app.patch('/api/orders/:id/status', async (req, res) => {
  try {
    const { id } = req.params;
    const { status, payment_reference } = req.body;
    
    const validStatuses = ['pending', 'completed', 'failed', 'refunded'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ success: false, error: 'Invalid status' });
    }
    
    const updateData = { status, updated_at: new Date() };
    if (status === 'completed') {
      updateData.completed_at = new Date();
    }
    if (payment_reference) {
      updateData.payment_reference = payment_reference;
    }
    
    const [affected] = await db('ticu_orders')
      .where('id', id)
      .update(updateData);
    
    if (!affected) {
      return res.status(404).json({ success: false, error: 'Order not found' });
    }
    
    const order = await db('ticu_orders').where('id', id).first();
    
    // If completed, add items to user library
    if (status === 'completed') {
      const items = JSON.parse(order.items || '[]');
      for (const item of items) {
        await db('ticu_user_library')
          .insert({
            user_id: order.user_id,
            book_id: item.id,
            order_id: order.id,
            price_paid: item.price,
            currency: order.currency,
            can_download: true,
            can_read_online: true
          })
          .onConflict(['user_id', 'book_id'])
          .ignore();
      }
    }
    
    res.json({ success: true, data: order });
  } catch (error) {
    console.error('Error updating order status:', error);
    res.status(500).json({ success: false, error: 'Failed to update order status' });
  }
});

// ============ USER LIBRARY ENDPOINTS ============

// Get user's library (purchased books)
app.get('/api/users/:userId/library', async (req, res) => {
  try {
    const { userId } = req.params;
    const { limit = 50, offset = 0 } = req.query;
    
    const library = await db('ticu_user_library')
      .join('ticu_items', 'ticu_user_library.book_id', 'ticu_items.id')
      .where('ticu_user_library.user_id', userId)
      .select(
        'ticu_user_library.*',
        'ticu_items.name as title',
        'ticu_items.description'
      )
      .orderBy('ticu_user_library.purchased_at', 'desc')
      .limit(parseInt(limit))
      .offset(parseInt(offset));
    
    res.json({ success: true, data: library });
  } catch (error) {
    console.error('Error fetching user library:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch library' });
  }
});

// Check if user owns a book
app.get('/api/users/:userId/library/check/:bookId', async (req, res) => {
  try {
    const { userId, bookId } = req.params;
    
    const entry = await db('ticu_user_library')
      .where('user_id', userId)
      .where('book_id', bookId)
      .first();
    
    res.json({ 
      success: true, 
      data: { 
        owned: !!entry,
        can_download: entry?.can_download ?? false,
        can_read_online: entry?.can_read_online ?? false
      } 
    });
  } catch (error) {
    console.error('Error checking library:', error);
    res.status(500).json({ success: false, error: 'Failed to check library' });
  }
});

// Get book download/read URL (after purchase verification)
app.get('/api/users/:userId/library/:bookId/access', async (req, res) => {
  try {
    const { userId, bookId } = req.params;
    const { type } = req.query; // 'download' or 'read'
    
    const entry = await db('ticu_user_library')
      .where('ticu_user_library.user_id', userId)
      .where('ticu_user_library.book_id', bookId)
      .select(
        'ticu_user_library.can_download',
        'ticu_user_library.can_read_online'
      )
      .first();
    
    if (!entry) {
      return res.status(403).json({ success: false, error: 'Book not in your library' });
    }
    
    if (type === 'download') {
      if (!entry.can_download) {
        return res.status(403).json({ success: false, error: 'Download not allowed for this book' });
      }
      // Return placeholder - in production, return signed URL
      return res.json({ 
        success: true, 
        data: { 
          pdf_url: `/api/books/${bookId}/download/pdf`,
          epub_url: `/api/books/${bookId}/download/epub`
        } 
      });
    }
    
    if (type === 'read') {
      if (!entry.can_read_online) {
        return res.status(403).json({ success: false, error: 'Online reading not allowed for this book' });
      }
      return res.json({ 
        success: true, 
        data: { 
          read_url: `/api/books/${bookId}/read`
        } 
      });
    }
    
    res.json({ success: true, data: entry });
  } catch (error) {
    console.error('Error getting book access:', error);
    res.status(500).json({ success: false, error: 'Failed to get book access' });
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