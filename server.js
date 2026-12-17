require('dotenv').config();
const express = require('express');
const cors = require('cors');
const knex = require('knex');
const knexConfig = require('./knexfile');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const payfast = require('./payfast');
const downloads = require('./downloads');
const licenses = require('./licenses');
const { protectPdf } = require('./pdf-protect');
const {
  sendPurchaseEmail,
  sendAdminPurchaseNotification,
  claimEmailResend,
  releaseEmailResend,
} = require('./email');

const app = express();
const PORT = process.env.PORT || 3002;
const JWT_SECRET = process.env.JWT_SECRET || 'ticu-secret-key-change-in-production';
const JWT_EXPIRES_IN = '7d';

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

/**
 * Order items live in a longtext column. Depending on the row/driver they can
 * come back as a JSON string, a Buffer, or an already-parsed array — accept
 * all three so order reads and the PayFast ITN never throw.
 */
function parseItems(value) {
  if (Array.isArray(value)) return value;
  if (Buffer.isBuffer(value)) {
    try {
      const parsed = JSON.parse(value.toString('utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

// Public origins used to convert stored relative media paths into absolute URLs
// for external API consumers. Book covers live in the frontend's public folder;
// locally uploaded files (dev only) are served by this API.
// Public origin that serves the storefront's static assets (public/covers).
// Kept separate from FRONTEND_URL so a bad/missing app URL can't break images.
// The old ticu-frontend.vercel.app deployment now returns 404; map it to the
// live custom domain even if Vercel still has the legacy value configured.
const STOREFRONT_ORIGIN = 'https://www.ticuonlinestore.com';
const configuredAssetBase = (process.env.ASSET_BASE_URL || '').replace(/\/+$/, '');
const ASSET_BASE_URL =
  !configuredAssetBase ||
  configuredAssetBase === 'https://ticu-frontend.vercel.app' ||
  configuredAssetBase === 'https://ticu.vercel.app'
    ? STOREFRONT_ORIGIN
    : configuredAssetBase;
const PUBLIC_API_ORIGIN = (process.env.PUBLIC_API_ORIGIN || 'https://ticu-backend.vercel.app').replace(/\/+$/, '');

function encodePathSegments(p) {
  return p
    .split('/')
    .map((segment) => {
      try {
        return encodeURIComponent(decodeURIComponent(segment));
      } catch {
        return encodeURIComponent(segment);
      }
    })
    .join('/');
}

// Turn a stored cover/media path into an absolute URL an external app can load.
// Absolute URLs are returned untouched. Legacy seed data used /ebooks/covers/…
// while the files are actually served from /covers/…
function absoluteMediaUrl(value) {
  if (!value) return null;
  if (/^(?:https?:)?\/\//i.test(value) || /^(?:data|blob):/i.test(value)) return value;
  let p = value.startsWith('/ebooks/covers/')
    ? value.replace('/ebooks/covers/', '/covers/')
    : value;
  if (!p.startsWith('/')) p = `/${p}`;
  const encoded = encodePathSegments(p);
  if (p.startsWith('/uploads/')) return `${PUBLIC_API_ORIGIN}${encoded}`;
  return `${ASSET_BASE_URL}${encoded}`;
}

// Parse a JSON column that MySQL may hand back as a string.
function safeJson(value) {
  if (value == null) return {};
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return {}; }
}

// ---- Sales reporting helpers ------------------------------------------------
// The store is South African, so month/year boundaries are grouped in SAST even
// though Vercel runs in UTC. Revenue is normalised to USD using the price_usd
// snapshot written when the order was created.
const SALES_REPORT_TZ = 'Africa/Johannesburg';
const SALES_MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SALES_DATE_KEY_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: SALES_REPORT_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const SALES_YEAR_MONTH_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: SALES_REPORT_TZ,
  year: 'numeric',
  month: '2-digit',
});

function salesRound(value) {
  return Number((Number(value) || 0).toFixed(2));
}

function salesDateKey(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : SALES_DATE_KEY_FORMATTER.format(date);
}

function salesYearMonth(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = SALES_YEAR_MONTH_FORMATTER.formatToParts(date);
  const year = Number(parts.find((part) => part.type === 'year')?.value);
  const month = Number(parts.find((part) => part.type === 'month')?.value);
  return Number.isFinite(year) && Number.isFinite(month) ? { year, month } : null;
}

function salesItemUsd(item, orderCurrency) {
  const quantity = Math.max(1, Number(item.quantity) || 1);
  const priceUsd = Number(item.price_usd);
  if (Number.isFinite(priceUsd) && priceUsd > 0) return salesRound(priceUsd * quantity);
  const price = Number(item.price);
  const currency = String(item.currency || orderCurrency || 'USD').toUpperCase();
  const rate = Number(payfast.RATES[currency] || 1);
  if (Number.isFinite(price) && price > 0) return salesRound((price / rate) * quantity);
  return 0;
}

function salesOrderUsd(order) {
  const items = parseItems(order.items);
  const itemsUsd = items.reduce((sum, item) => sum + salesItemUsd(item, order.currency), 0);
  if (itemsUsd > 0) return salesRound(itemsUsd);
  const total = Number(order.total) || 0;
  const rate = Number(payfast.RATES[String(order.currency || 'USD').toUpperCase()] || 1);
  return salesRound(total / rate);
}

function salesEmptyBucket() {
  return { revenue: 0, orders: 0, units: 0 };
}

function salesAddBucket(bucket, revenue, units) {
  bucket.revenue += revenue;
  bucket.orders += 1;
  bucket.units += units;
}

function salesFinalizeBucket(bucket) {
  const revenue = salesRound(bucket.revenue);
  return {
    revenue,
    orders: bucket.orders,
    units: bucket.units,
    average_order: bucket.orders ? salesRound(revenue / bucket.orders) : 0,
  };
}

// ---- Catalogue pricing helpers ---------------------------------------------
// Discounts are stored as a percentage on the book. Every price shown to a
// buyer and every amount charged is derived from this one value, so the
// storefront, cart, PayFast form and order snapshot cannot disagree.
const NEW_BOOK_DAYS = 30;
const MAX_DISCOUNT_PERCENT = 90;

function normalizeDiscountPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Number(Math.min(MAX_DISCOUNT_PERCENT, n).toFixed(2));
}

function discountedAmount(amount, percent) {
  const base = Number(amount) || 0;
  if (base <= 0) return 0;
  return salesRound(base * (1 - normalizeDiscountPercent(percent) / 100));
}

function newBookInfo(createdAt) {
  if (!createdAt) return { is_new: false, new_until: null };
  const created = new Date(createdAt);
  if (Number.isNaN(created.getTime())) return { is_new: false, new_until: null };
  const newUntil = new Date(created.getTime() + NEW_BOOK_DAYS * 24 * 60 * 60 * 1000);
  return {
    is_new: Date.now() <= newUntil.getTime(),
    new_until: newUntil.toISOString(),
  };
}

function bookPricing(book, currency = 'USD') {
  const prices = typeof book.prices === 'string' ? safeJson(book.prices) : (book.prices || {});
  const requested = String(currency || 'USD').toUpperCase();
  const originalPrice = Number(prices[requested] ?? prices.USD ?? 0);
  const discountPercent = normalizeDiscountPercent(book.discount_percent);
  const price = discountedAmount(originalPrice, discountPercent);
  const salePrices = {};
  for (const [code, value] of Object.entries(prices)) {
    salePrices[code] = discountedAmount(value, discountPercent);
  }
  return {
    prices,
    sale_prices: salePrices,
    price,
    original_price: originalPrice,
    discount_percent: discountPercent,
    discount_amount: salesRound(originalPrice - price),
    is_discounted: discountPercent > 0 && price < originalPrice,
    ...newBookInfo(book.created_at),
  };
}

// Middleware
app.use(cors({
  origin: true, // Allow all origins
  credentials: true
}));
app.use(express.json());
app.use(
  express.urlencoded({
    extended: true,
    verify: (req, _res, buf) => {
      // PayFast signs the raw ITN field order/encoding (including empty
      // fields), so keep the original body for signature verification.
      if (String(req.originalUrl || '').startsWith('/api/payments/payfast/notify')) {
        req.rawBody = buf.toString('utf8');
      }
    },
  })
);

// ---- File uploads (covers / ebook files) ----
// Locally, files persist in ./uploads (gitignored). On Vercel the deployment
// bundle is read-only and the filesystem is ephemeral, so we must not create
// directories under __dirname at startup (that throws EROFS and crashes every
// request). There we keep anything in the OS temp dir, and the admin should use
// a public URL for persistent files.
const IS_VERCEL = !!process.env.VERCEL;
const UPLOAD_DIR = IS_VERCEL ? path.join(os.tmpdir(), 'ticu-uploads') : path.join(__dirname, 'uploads');

try {
  if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
} catch (err) {
  // Never crash at module load if the filesystem is read-only.
  console.warn('[uploads] directory unavailable:', err.message);
}
app.use('/uploads', express.static(UPLOAD_DIR));

const upload = multer({
  storage: IS_VERCEL
    ? multer.memoryStorage()
    : multer.diskStorage({
        destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
        filename: (_req, file, cb) => {
          const ext = path.extname(file.originalname).toLowerCase();
          const base = path.basename(file.originalname, ext).replace(/[^a-z0-9\-_]/gi, '-').slice(0, 60);
          cb(null, `${Date.now()}-${base || 'file'}${ext}`);
        },
      }),
  limits: { fileSize: 50 * 1024 * 1024 }, // 50 MB
});

// Require a valid JWT whose user has the admin role.
async function requireAdmin(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const decoded = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
    const user = await db(TABLES.USERS).where('id', decoded.userId).first();
    if (!user || user.role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Admin access required' });
    }
    req.user = user;
    next();
  } catch (error) {
    return res.status(401).json({ success: false, error: 'Invalid or expired token' });
  }
}

// Require a valid JWT. Attaches the full user row to req.user.
async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const decoded = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
    const user = await db(TABLES.USERS).where('id', decoded.userId).first();
    if (!user) {
      return res.status(401).json({ success: false, error: 'Invalid or expired token' });
    }
    if (!user.is_active) {
      return res.status(403).json({ success: false, error: 'Account is deactivated' });
    }
    req.user = user;
    req.sessionId = decoded.sid || null;
    next();
  } catch (error) {
    return res.status(401).json({ success: false, error: 'Invalid or expired token' });
  }
}

function isSelfOrAdmin(req, userId) {
  return Boolean(
    req.user &&
      (req.user.role === 'admin' || Number(req.user.id) === Number(userId))
  );
}

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.ip || req.socket?.remoteAddress || '';
}

function requestUserAgent(req) {
  return String(req.headers['user-agent'] || '').slice(0, 512);
}

/**
 * The storefront sends a stable per-browser X-Device-Id. API clients that do
 * not send one fall back to a hash of UA + IP so license device slots can still
 * be bounded.
 */
function requestDeviceId(req) {
  const header = req.headers['x-device-id'];
  const supplied = Array.isArray(header) ? header[0] : header;
  const fromQuery = req.query?.device_id || req.body?.device_id;
  const raw = String(supplied || fromQuery || '').trim();
  if (raw) return raw.slice(0, 200);
  return `${requestUserAgent(req)}|${clientIp(req)}`;
}

function licenseSummary(license) {
  if (!license) {
    return {
      downloads_used: 0,
      downloads_remaining: 0,
      max_downloads: 1,
      limit_reached: false,
      license_status: 'missing',
    };
  }
  const used = Number(license.download_count) || 0;
  const max = Number(license.max_downloads) || 1;
  return {
    license_id: license.id,
    license_status: license.status,
    downloads_used: used,
    downloads_remaining: Math.max(0, max - used),
    max_downloads: max,
    max_devices: Number(license.max_devices) || 3,
    limit_reached: license.status !== 'active' || used >= max,
  };
}

// Fields safe to expose to the signed-in user (never password_hash).
function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    first_name: user.first_name || '',
    last_name: user.last_name || '',
    phone: user.phone || '',
    country: user.country || '',
    role: user.role || 'user',
    is_active:
      user.is_active === undefined || user.is_active === null
        ? true
        : Boolean(Number(user.is_active)),
    created_at: user.created_at,
    updated_at: user.updated_at,
  };
}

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
      categories: '/api/categories',
      // Public endpoints (no auth required)
      books: '/api/public/books',
      bookDetail: '/api/public/books/:id',
      bookCategories: '/api/public/categories',
      // Admin analytics (Bearer admin token required)
      sales: '/api/admin/sales'
    }
  });
});

// ============ PUBLIC BOOKS ENDPOINTS (No Auth Required) ============

// Get all books - public listing for external apps
app.get('/api/public/books', async (req, res) => {
  try {
    const { category_id, is_active, limit = 50, offset = 0, currency = 'USD', search } = req.query;
    
    let query = db(TABLES.ITEMS)
      .where(`${TABLES.ITEMS}.is_active`, true)
      .select(
        `${TABLES.ITEMS}.id`,
        `${TABLES.ITEMS}.name`,
        `${TABLES.ITEMS}.description`,
        `${TABLES.ITEMS}.short_description`,
        `${TABLES.ITEMS}.prices`,
        `${TABLES.ITEMS}.discount_percent`,
        `${TABLES.ITEMS}.author`,
        `${TABLES.ITEMS}.cover_path`,
        `${TABLES.ITEMS}.file_path`,
        `${TABLES.ITEMS}.format`,
        `${TABLES.ITEMS}.category_id`,
        `${TABLES.ITEMS}.is_active`,
        `${TABLES.ITEMS}.is_featured`,
        `${TABLES.ITEMS}.is_free`,
        `${TABLES.ITEMS}.isbn`,
        `${TABLES.ITEMS}.page_count`,
        `${TABLES.ITEMS}.language`,
        `${TABLES.ITEMS}.file_size_mb`,
        `${TABLES.ITEMS}.created_at`,
        `${TABLES.ITEMS}.updated_at`
      )
      .orderBy(`${TABLES.ITEMS}.created_at`, 'desc')
      .limit(parseInt(limit))
      .offset(parseInt(offset));

    if (category_id) {
      query = query
        .join(TABLES.ITEM_CATEGORIES, `${TABLES.ITEMS}.id`, `${TABLES.ITEM_CATEGORIES}.item_id`)
        .where(`${TABLES.ITEM_CATEGORIES}.category_id`, category_id);
    }

    if (search) {
      query = query.where(function() {
        this.where(`${TABLES.ITEMS}.name`, 'like', `%${search}%`)
          .orWhere(`${TABLES.ITEMS}.description`, 'like', `%${search}%`);
      });
    }

    const books = await query;

    // Add the requested-currency price, discount fields and new-arrival marker.
    const booksWithPrice = books.map(book => {
      const pricing = bookPricing(book, currency);
      const coverUrl = absoluteMediaUrl(book.cover_path);
      return {
        id: book.id,
        title: book.name,
        description: book.description,
        short_description: book.short_description,
        price: pricing.price,
        original_price: pricing.original_price,
        discount_percent: pricing.discount_percent,
        discount_amount: pricing.discount_amount,
        is_discounted: pricing.is_discounted,
        currency: currency,
        prices: pricing.prices,
        sale_prices: pricing.sale_prices,
        is_new: pricing.is_new,
        new_until: pricing.new_until,
        author: book.author,
        file_path: book.file_path,
        cover_path: coverUrl,
        cover_url: coverUrl,
        format: book.format,
        category_id: book.category_id,
        is_active: book.is_active,
        is_featured: book.is_featured,
        is_free: book.is_free,
        isbn: book.isbn,
        page_count: book.page_count,
        language: book.language,
        file_size_mb: book.file_size_mb,
        created_at: book.created_at,
        updated_at: book.updated_at,
      };
    });

    // Batch-load categories for every book in a single query. The previous
    // per-book query (N+1) took several seconds against the remote database.
    const itemIds = booksWithPrice.map((b) => b.id);
    const categoryRows = itemIds.length
      ? await db(TABLES.CATEGORIES)
          .join(TABLES.ITEM_CATEGORIES, `${TABLES.CATEGORIES}.id`, `${TABLES.ITEM_CATEGORIES}.category_id`)
          .whereIn(`${TABLES.ITEM_CATEGORIES}.item_id`, itemIds)
          .select(
            `${TABLES.ITEM_CATEGORIES}.item_id as item_id`,
            `${TABLES.CATEGORIES}.id as id`,
            `${TABLES.CATEGORIES}.name as name`
          )
      : [];

    const categoriesByItem = new Map();
    for (const row of categoryRows) {
      const list = categoriesByItem.get(row.item_id) || [];
      list.push({ id: row.id, name: row.name });
      categoriesByItem.set(row.item_id, list);
    }
    for (const book of booksWithPrice) {
      book.categories = categoriesByItem.get(book.id) || [];
    }

    res.set('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=600');
    res.json({ success: true, data: booksWithPrice });
  } catch (error) {
    console.error('Error fetching public books:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch books' });
  }
});

// Get single book detail - public
app.get('/api/public/books/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { currency = 'USD' } = req.query;
    
    const book = await db(TABLES.ITEMS)
      .where(`${TABLES.ITEMS}.id`, id)
      .where(`${TABLES.ITEMS}.is_active`, true)
      .select(
        `${TABLES.ITEMS}.*`
      )
      .first();

    if (!book) {
      return res.status(404).json({ success: false, error: 'Book not found' });
    }

    const pricing = bookPricing(book, currency);

    const categories = await db(TABLES.CATEGORIES)
      .join(TABLES.ITEM_CATEGORIES, `${TABLES.CATEGORIES}.id`, `${TABLES.ITEM_CATEGORIES}.category_id`)
      .where(`${TABLES.ITEM_CATEGORIES}.item_id`, id)
      .select(`${TABLES.CATEGORIES}.id`, `${TABLES.CATEGORIES}.name`);

    const coverUrl = absoluteMediaUrl(book.cover_path);

    res.json({ 
      success: true, 
      data: {
        id: book.id,
        title: book.name,
        description: book.description,
        short_description: book.short_description,
        author: book.author,
        price: pricing.price,
        original_price: pricing.original_price,
        discount_percent: pricing.discount_percent,
        discount_amount: pricing.discount_amount,
        is_discounted: pricing.is_discounted,
        currency: currency,
        prices: pricing.prices,
        sale_prices: pricing.sale_prices,
        is_new: pricing.is_new,
        new_until: pricing.new_until,
        categories: categories,
        cover_path: coverUrl,
        cover_url: coverUrl,
        file_path: book.file_path,
        format: book.format || (book.file_pdf ? 'PDF' : (book.file_epub ? 'EPUB' : 'Digital')),
        isbn: book.isbn,
        page_count: book.page_count,
        language: book.language,
        file_size_mb: book.file_size_mb,
        is_free: book.is_free,
        created_at: book.created_at,
        updated_at: book.updated_at
      }
    });
  } catch (error) {
    console.error('Error fetching public book:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch book' });
  }
});

// Get all categories - public
app.get('/api/public/categories', async (req, res) => {
  try {
    const categories = await db(TABLES.CATEGORIES)
      .orderBy('name')
      .select('id', 'name', 'description', 'color');

    res.set('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=600');
    res.json({ success: true, data: categories });
  } catch (error) {
    console.error('Error fetching public categories:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch categories' });
  }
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
      item.cover_path = absoluteMediaUrl(item.cover_path);
      item.cover_url = item.cover_path;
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
    item.cover_path = absoluteMediaUrl(item.cover_path);
    item.cover_url = item.cover_path;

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

// Get all users (admin only — contains account emails)
app.get('/api/users', requireAdmin, async (req, res) => {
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

// Get single user (self or admin)
app.get('/api/users/:id', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isSelfOrAdmin(req, id)) {
      return res.status(403).json({ success: false, error: 'You do not have access to this user' });
    }
    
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


// ============ AUTH ENDPOINTS ============

// Register new user
app.post('/api/auth/register', async (req, res) => {
  try {
    const { username, email, password, first_name, last_name } = req.body;

    if (!username || !email || !password) {
      return res.status(400).json({ success: false, error: 'Username, email, and password are required' });
    }

    if (password.length < 8) {
      return res.status(400).json({ success: false, error: 'Password must be at least 8 characters' });
    }

    // Check if user exists
    const existingUser = await db(TABLES.USERS)
      .where('email', email)
      .orWhere('username', username)
      .first();

    if (existingUser) {
      return res.status(409).json({ success: false, error: 'Username or email already exists' });
    }

    // Hash password
    const password_hash = await bcrypt.hash(password, 10);

    // Create user (public registration always creates a regular "user")
    const insertResult = await db(TABLES.USERS)
      .insert({
        username,
        email,
        password_hash,
        first_name: first_name || '',
        last_name: last_name || '',
        is_active: true,
        role: 'user'
      });
    
    const userId = Array.isArray(insertResult) ? insertResult[0] : insertResult;
    const user = await db(TABLES.USERS)
      .where('id', userId)
      .select(
        'id', 'username', 'email', 'first_name', 'last_name',
        'phone', 'country', 'role', 'is_active', 'created_at', 'updated_at'
      )
      .first();

    // Generate JWT token
    const token = jwt.sign(
      {
        userId: user.id,
        email: user.email,
        username: user.username,
        role: user.role,
        sid: crypto.randomUUID(),
      },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRES_IN }
    );

    res.status(201).json({
      success: true,
      data: {
        user: publicUser(user),
        token
      }
    });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, error: 'Username or email already exists' });
    }
    console.error('Error registering user:', error);
    res.status(500).json({ success: false, error: 'Failed to register user' });
  }
});

// Login user
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        code: 'MISSING_CREDENTIALS',
        error: 'Please enter both your email address and password.',
      });
    }

    const normalizedEmail = String(email).trim();

    // Find user by email
    const user = await db(TABLES.USERS)
      .where('email', normalizedEmail)
      .first();

    if (!user) {
      return res.status(401).json({
        success: false,
        code: 'EMAIL_NOT_FOUND',
        error: 'No account was found for that email address.',
      });
    }

    // Check password
    const validPassword = await bcrypt.compare(password, user.password_hash);
    if (!validPassword) {
      return res.status(401).json({
        success: false,
        code: 'INVALID_PASSWORD',
        error: 'Incorrect password. Please check it and try again.',
      });
    }

    if (!user.is_active) {
      return res.status(403).json({
        success: false,
        code: 'ACCOUNT_INACTIVE',
        error: 'This account has been deactivated. Please contact an administrator.',
      });
    }

    // Generate JWT token
    const token = jwt.sign(
      {
        userId: user.id,
        email: user.email,
        username: user.username,
        role: user.role,
        sid: crypto.randomUUID(),
      },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRES_IN }
    );

    res.json({
      success: true,
      data: {
        user: publicUser(user),
        token
      }
    });
  } catch (error) {
    console.error('Error logging in:', error);
    res.status(500).json({ success: false, error: 'Failed to login' });
  }
});

// Get current user profile (protected route)
app.get('/api/auth/me', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, error: 'No token provided' });
    }

    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, JWT_SECRET);

    const user = await db(TABLES.USERS)
      .where('id', decoded.userId)
      .select(
        'id', 'username', 'email', 'first_name', 'last_name',
        'phone', 'country', 'role', 'is_active', 'created_at', 'updated_at'
      )
      .first();

    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    res.json({ success: true, data: publicUser(user) });
  } catch (error) {
    if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
      return res.status(401).json({ success: false, error: 'Invalid or expired token' });
    }
    console.error('Error getting user profile:', error);
    res.status(500).json({ success: false, error: 'Failed to get profile' });
  }
});

// Update the signed-in user's profile. Role and activation remain admin-only.
app.patch('/api/auth/profile', requireAuth, async (req, res) => {
  try {
    const current = req.user;
    const body = req.body || {};

    const first_name =
      body.first_name !== undefined ? String(body.first_name).trim() : (current.first_name || '');
    const last_name =
      body.last_name !== undefined ? String(body.last_name).trim() : (current.last_name || '');
    const username =
      body.username !== undefined ? String(body.username).trim() : current.username;
    const email =
      body.email !== undefined ? String(body.email).trim() : current.email;
    const phone =
      body.phone !== undefined ? String(body.phone).trim() : (current.phone || '');
    const country =
      body.country !== undefined ? String(body.country).trim() : (current.country || '');

    if (!username) {
      return res.status(400).json({ success: false, error: 'Username is required.' });
    }
    if (username.length < 3 || username.length > 50 || !/^[a-zA-Z0-9._-]+$/.test(username)) {
      return res.status(400).json({
        success: false,
        error: 'Username must be 3–50 characters and can use letters, numbers, dots, dashes and underscores.'
      });
    }
    if (!email || email.length > 100 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: 'Enter a valid email address.' });
    }
    if (first_name.length > 50 || last_name.length > 50) {
      return res.status(400).json({ success: false, error: 'First and last name must be 50 characters or fewer.' });
    }
    if (phone && (phone.length > 30 || !/^[0-9+()\-.\s]+$/.test(phone))) {
      return res.status(400).json({ success: false, error: 'Enter a valid phone number.' });
    }
    if (country.length > 80) {
      return res.status(400).json({ success: false, error: 'Country must be 80 characters or fewer.' });
    }

    const emailChanged = email.toLowerCase() !== String(current.email || '').toLowerCase();
    const usernameChanged = username.toLowerCase() !== String(current.username || '').toLowerCase();

    if (usernameChanged || emailChanged) {
      const conflict = await db(TABLES.USERS)
        .where((builder) => {
          builder.where('username', username).orWhere('email', email);
        })
        .whereNot('id', current.id)
        .first();
      if (conflict) {
        if (String(conflict.username || '').toLowerCase() === username.toLowerCase()) {
          return res.status(409).json({ success: false, error: 'That username is already taken.' });
        }
        return res.status(409).json({
          success: false,
          error: 'That email address is already registered to another account.'
        });
      }
    }

    // Changing the sign-in email is sensitive, so require the current password.
    if (emailChanged) {
      const currentPassword = String(body.current_password || '');
      if (!currentPassword) {
        return res.status(400).json({
          success: false,
          code: 'PASSWORD_REQUIRED',
          error: 'Enter your current password to change your email address.'
        });
      }
      const matches = await bcrypt.compare(currentPassword, current.password_hash);
      if (!matches) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_PASSWORD',
          error: 'Your current password is incorrect.'
        });
      }
    }

    await db(TABLES.USERS)
      .where('id', current.id)
      .update({
        first_name,
        last_name,
        username,
        email,
        phone: phone || null,
        country: country || null,
        updated_at: new Date()
      });

    const updated = await db(TABLES.USERS).where('id', current.id).first();
    res.json({ success: true, data: publicUser(updated) });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, error: 'That username or email is already in use.' });
    }
    console.error('Error updating profile:', error);
    res.status(500).json({ success: false, error: 'Failed to update your profile.' });
  }
});

// Change the signed-in user's password.
app.post('/api/auth/change-password', requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const currentPassword = String(body.current_password || '');
    const newPassword = String(body.new_password || '');
    const confirmPassword =
      body.confirm_password !== undefined ? String(body.confirm_password) : newPassword;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ success: false, error: 'Enter your current and new password.' });
    }
    if (newPassword.length < 8) {
      return res.status(400).json({ success: false, error: 'New password must be at least 8 characters.' });
    }
    if (newPassword.length > 128) {
      return res.status(400).json({ success: false, error: 'New password is too long.' });
    }
    if (newPassword !== confirmPassword) {
      return res.status(400).json({ success: false, error: 'The new passwords do not match.' });
    }
    if (currentPassword === newPassword) {
      return res.status(400).json({ success: false, error: 'Choose a password different from your current one.' });
    }

    const matches = await bcrypt.compare(currentPassword, req.user.password_hash);
    if (!matches) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_PASSWORD',
        error: 'Your current password is incorrect.'
      });
    }

    const password_hash = await bcrypt.hash(newPassword, 10);
    await db(TABLES.USERS)
      .where('id', req.user.id)
      .update({ password_hash, updated_at: new Date() });

    res.json({ success: true, data: { changed: true } });
  } catch (error) {
    console.error('Error changing password:', error);
    res.status(500).json({ success: false, error: 'Failed to change your password.' });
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
app.post('/api/categories', requireAdmin, async (req, res) => {
  try {
    const { name, description, color, type, icon, sort_order } = req.body;

    if (!name) {
      return res.status(400).json({ success: false, error: 'Name is required' });
    }

    const [category] = await db(TABLES.CATEGORIES)
      .insert({
        name,
        description: description || null,
        color: color || null,
        type: type || 'general',
        icon: icon || null,
        sort_order: sort_order || 0,
      })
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

// Update category
app.put('/api/categories/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, description, color, type, icon, sort_order } = req.body;

    const existing = await db(TABLES.CATEGORIES).where('id', id).first();
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Category not found' });
    }

    await db(TABLES.CATEGORIES).where('id', id).update({
      name: name ?? existing.name,
      description: description ?? existing.description,
      color: color ?? existing.color,
      type: type ?? existing.type,
      icon: icon ?? existing.icon,
      sort_order: sort_order ?? existing.sort_order,
      updated_at: new Date(),
    });

    const category = await db(TABLES.CATEGORIES).where('id', id).first();
    res.json({ success: true, data: category });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, error: 'Category name already exists' });
    }
    console.error('Error updating category:', error);
    res.status(500).json({ success: false, error: 'Failed to update category' });
  }
});

// Delete category
app.delete('/api/categories/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const deleted = await db(TABLES.CATEGORIES).where('id', id).del();
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Category not found' });
    }
    res.json({ success: true, message: `Category ${id} deleted` });
  } catch (error) {
    console.error('Error deleting category:', error);
    res.status(500).json({ success: false, error: 'Failed to delete category' });
  }
});

// ============ BOOK (ADMIN) ENDPOINTS ============

// Upload a cover image or ebook file (multipart). Returns a servable URL path.
app.post('/api/admin/upload', requireAdmin, upload.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, error: 'No file uploaded' });
  }
  if (IS_VERCEL) {
    // Vercel's filesystem is ephemeral and per-instance, so an uploaded file
    // cannot be served reliably later. Fail loudly instead of storing a dead URL.
    return res.status(501).json({
      success: false,
      error: 'File uploads are not persistent on Vercel. Paste a public image/file URL instead.',
    });
  }
  res.status(201).json({
    success: true,
    data: { url: `/uploads/${req.file.filename}`, filename: req.file.filename, size: req.file.size },
  });
});

// List all books (admin view: includes inactive + full fields)
app.get('/api/books', requireAdmin, async (req, res) => {
  try {
    const books = await db(TABLES.ITEMS).orderBy('created_at', 'desc');

    // Only paid orders count as a sale. Aggregate units and distinct orders
    // per title so the admin table can show sold copies.
    const completedOrders = await db(TABLES.ORDERS)
      .where('status', 'completed')
      .select('id', 'items');
    const salesByBook = new Map();
    for (const order of completedOrders) {
      const seen = new Set();
      for (const item of parseItems(order.items)) {
        const bookId = Number(item && item.id);
        if (!bookId) continue;
        const quantity = Math.max(1, Number(item.quantity) || 1);
        const entry = salesByBook.get(bookId) || { units: 0, orders: 0 };
        entry.units += quantity;
        if (!seen.has(bookId)) {
          entry.orders += 1;
          seen.add(bookId);
        }
        salesByBook.set(bookId, entry);
      }
    }

    const withCats = [];
    for (const b of books) {
      const pricing = bookPricing(b, 'USD');
      const categories = await db(TABLES.CATEGORIES)
        .join(TABLES.ITEM_CATEGORIES, `${TABLES.CATEGORIES}.id`, `${TABLES.ITEM_CATEGORIES}.category_id`)
        .where(`${TABLES.ITEM_CATEGORIES}.item_id`, b.id)
        .select(`${TABLES.CATEGORIES}.id`, `${TABLES.CATEGORIES}.name`);
      const sales = salesByBook.get(b.id) || { units: 0, orders: 0 };
      withCats.push({
        ...b,
        prices: pricing.prices,
        sale_prices: pricing.sale_prices,
        discount_percent: pricing.discount_percent,
        is_new: pricing.is_new,
        new_until: pricing.new_until,
        categories,
        purchase_count: sales.units,
        order_count: sales.orders,
      });
    }
    res.json({ success: true, data: withCats });
  } catch (error) {
    console.error('Error listing books:', error);
    res.status(500).json({ success: false, error: 'Failed to list books' });
  }
});

// List every order (admin). The buyer-facing /api/orders endpoint scopes to
// the signed-in user, so the dashboard needs this view to count all orders.
app.get('/api/admin/orders', requireAdmin, async (req, res) => {
  try {
    const { status, limit = 200, offset = 0 } = req.query;
    let query = db(TABLES.ORDERS)
      .leftJoin(TABLES.USERS, `${TABLES.ORDERS}.user_id`, `${TABLES.USERS}.id`)
      .select(
        `${TABLES.ORDERS}.*`,
        `${TABLES.USERS}.email as customer_email`,
        `${TABLES.USERS}.first_name as customer_first_name`,
        `${TABLES.USERS}.last_name as customer_last_name`,
        `${TABLES.USERS}.username as customer_username`
      )
      .orderBy(`${TABLES.ORDERS}.created_at`, 'desc')
      .limit(parseInt(limit))
      .offset(parseInt(offset));

    if (status) query = query.where(`${TABLES.ORDERS}.status`, status);

    const orders = await query;
    for (const order of orders) {
      order.items = parseItems(order.items);
    }

    res.json({ success: true, data: orders });
  } catch (error) {
    console.error('Error listing all orders:', error);
    res.status(500).json({ success: false, error: 'Failed to list orders' });
  }
});

// List per-purchase ebook licenses (admin).
app.get('/api/admin/licenses', requireAdmin, async (req, res) => {
  try {
    const { user_id, book_id, status, limit = 200, offset = 0 } = req.query;
    let query = db('ticu_book_licenses as l')
      .leftJoin('ticu_users as u', 'l.user_id', 'u.id')
      .leftJoin('ticu_items as i', 'l.book_id', 'i.id')
      .select(
        'l.*',
        'u.email as buyer_email',
        'u.first_name as buyer_first_name',
        'u.last_name as buyer_last_name',
        'i.name as book_title'
      )
      .orderBy('l.id', 'desc')
      .limit(parseInt(limit))
      .offset(parseInt(offset));

    if (user_id) query = query.where('l.user_id', Number(user_id));
    if (book_id) query = query.where('l.book_id', Number(book_id));
    if (status) query = query.where('l.status', String(status));

    const licenses = await query;
    res.json({ success: true, data: licenses });
  } catch (error) {
    console.error('Error listing licenses:', error);
    res.status(500).json({ success: false, error: 'Failed to list licenses' });
  }
});

// Revoke a license (refund / abuse). Also removes library access unless another
// active license for the same user + book still exists.
app.post('/api/admin/licenses/:id/revoke', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      return res.status(400).json({ success: false, error: 'Invalid license id' });
    }
    const license = await db('ticu_book_licenses').where({ id }).first();
    if (!license) {
      return res.status(404).json({ success: false, error: 'License not found' });
    }

    const reason = String(req.body?.reason || 'revoked_by_admin').slice(0, 255);
    const now = new Date();
    await db('ticu_book_licenses').where({ id }).update({
      status: 'revoked',
      revoked_at: now,
      revoked_reason: reason,
      updated_at: now,
    });

    const other = await db('ticu_book_licenses')
      .where({ user_id: license.user_id, book_id: license.book_id, status: 'active' })
      .whereNot('id', id)
      .first();
    if (!other) {
      await db('ticu_user_library')
        .where({ user_id: license.user_id, book_id: license.book_id })
        .update({ can_download: false, can_read_online: false });
    }

    const updated = await db('ticu_book_licenses').where({ id }).first();
    res.json({ success: true, data: updated });
  } catch (error) {
    console.error('Error revoking license:', error);
    res.status(500).json({ success: false, error: 'Failed to revoke license' });
  }
});

// Restore a revoked license if it was revoked in error.
app.post('/api/admin/licenses/:id/restore', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      return res.status(400).json({ success: false, error: 'Invalid license id' });
    }
    const license = await db('ticu_book_licenses').where({ id }).first();
    if (!license) {
      return res.status(404).json({ success: false, error: 'License not found' });
    }

    await db('ticu_book_licenses').where({ id }).update({
      status: 'active',
      revoked_at: null,
      revoked_reason: null,
      updated_at: new Date(),
    });

    const order = license.purchase_id
      ? await db(TABLES.ORDERS).where({ id: license.purchase_id }).first()
      : null;
    if (!order || order.status === 'completed') {
      await db('ticu_user_library')
        .where({ user_id: license.user_id, book_id: license.book_id })
        .update({ can_download: true, can_read_online: true });
    }

    const updated = await db('ticu_book_licenses').where({ id }).first();
    res.json({ success: true, data: updated });
  } catch (error) {
    console.error('Error restoring license:', error);
    res.status(500).json({ success: false, error: 'Failed to restore license' });
  }
});

// Detailed sales report (admin only). Only paid/completed orders count. Revenue
// is USD-normalised; dates are grouped in Africa/Johannesburg.
app.get('/api/admin/sales', requireAdmin, async (req, res) => {
  try {
    const now = new Date();
    const current = salesYearMonth(now) || { year: now.getUTCFullYear(), month: now.getUTCMonth() + 1 };
    const requestedYear = Math.min(2100, Math.max(2000, Number(req.query.year) || current.year));
    const currentDateKey = salesDateKey(now);
    const previousMonthDate = new Date(Date.UTC(current.year, current.month - 2, 1));
    const previousMonth = salesYearMonth(previousMonthDate) || { year: current.year, month: current.month };

    const orders = await db(TABLES.ORDERS)
      .where('status', 'completed')
      .orderBy('created_at', 'desc');
    const books = await db(TABLES.ITEMS).select('id', 'name', 'author', 'cover_path');
    const bookById = new Map(books.map((book) => [Number(book.id), book]));

    const userIds = [...new Set(orders.map((order) => Number(order.user_id)).filter(Boolean))];
    const users = userIds.length
      ? await db(TABLES.USERS)
          .whereIn('id', userIds)
          .select('id', 'email', 'first_name', 'last_name', 'username')
      : [];
    const userById = new Map(users.map((user) => [Number(user.id), user]));

    const allTime = salesEmptyBucket();
    const today = salesEmptyBucket();
    const thisMonth = salesEmptyBucket();
    const lastMonth = salesEmptyBucket();
    const thisYear = salesEmptyBucket();
    const lastYear = salesEmptyBucket();
    const byYear = new Map();
    const byMonth = new Map();
    const byCurrency = new Map();
    const byBook = new Map();
    const recentOrders = [];

    for (const order of orders) {
      const saleDate = new Date(order.completed_at || order.created_at);
      const ym = salesYearMonth(saleDate);
      if (!ym) continue;

      const orderItems = parseItems(order.items);
      const units = orderItems.reduce(
        (sum, item) => sum + Math.max(1, Number(item.quantity) || 1),
        0
      );
      const revenueUsd = salesOrderUsd(order);
      const orderCurrency = String(order.currency || 'USD').toUpperCase();
      const isToday = salesDateKey(saleDate) === currentDateKey;
      const isThisMonth = ym.year === current.year && ym.month === current.month;
      const isLastMonth = ym.year === previousMonth.year && ym.month === previousMonth.month;
      const isThisYear = ym.year === current.year;
      const isLastYear = ym.year === current.year - 1;

      salesAddBucket(allTime, revenueUsd, units);
      if (isToday) salesAddBucket(today, revenueUsd, units);
      if (isThisMonth) salesAddBucket(thisMonth, revenueUsd, units);
      if (isLastMonth) salesAddBucket(lastMonth, revenueUsd, units);
      if (isThisYear) salesAddBucket(thisYear, revenueUsd, units);
      if (isLastYear) salesAddBucket(lastYear, revenueUsd, units);

      const yearBucket = byYear.get(ym.year) || salesEmptyBucket();
      salesAddBucket(yearBucket, revenueUsd, units);
      byYear.set(ym.year, yearBucket);

      const monthKey = `${ym.year}-${String(ym.month).padStart(2, '0')}`;
      const monthBucket = byMonth.get(monthKey) || {
        ...salesEmptyBucket(),
        year: ym.year,
        month: ym.month,
      };
      salesAddBucket(monthBucket, revenueUsd, units);
      byMonth.set(monthKey, monthBucket);

      const currencyBucket = byCurrency.get(orderCurrency) || {
        currency: orderCurrency,
        orders: 0,
        units: 0,
        gross: 0,
        revenue_usd: 0,
      };
      currencyBucket.orders += 1;
      currencyBucket.units += units;
      currencyBucket.gross += Number(order.total) || 0;
      currencyBucket.revenue_usd += revenueUsd;
      byCurrency.set(orderCurrency, currencyBucket);

      for (const item of orderItems) {
        const bookId = Number(item.id);
        if (!bookId) continue;
        const quantity = Math.max(1, Number(item.quantity) || 1);
        const itemRevenue = salesItemUsd(item, order.currency);
        const book = byBook.get(bookId) || {
          id: bookId,
          title: item.title || `Book ${bookId}`,
          author: item.author || '',
          cover_path: item.cover_path || null,
          units: 0,
          revenue: 0,
          this_month_units: 0,
          this_month_revenue: 0,
          this_year_units: 0,
          this_year_revenue: 0,
          last_sold_at: null,
          orderIds: new Set(),
        };
        const currentBook = bookById.get(bookId);
        if (currentBook) {
          book.title = currentBook.name || book.title;
          book.author = currentBook.author || book.author;
          book.cover_path = currentBook.cover_path || book.cover_path;
        }
        book.units += quantity;
        book.revenue += itemRevenue;
        book.orderIds.add(order.id);
        if (isThisMonth) {
          book.this_month_units += quantity;
          book.this_month_revenue += itemRevenue;
        }
        if (isThisYear) {
          book.this_year_units += quantity;
          book.this_year_revenue += itemRevenue;
        }
        if (!book.last_sold_at || saleDate > new Date(book.last_sold_at)) {
          book.last_sold_at = saleDate.toISOString();
        }
        byBook.set(bookId, book);
      }

      const user = userById.get(Number(order.user_id));
      recentOrders.push({
        id: order.id,
        date: saleDate.toISOString(),
        delivery_email: order.delivery_email || null,
        customer_email: user?.email || null,
        customer_name:
          [user?.first_name, user?.last_name].filter(Boolean).join(' ') ||
          user?.username ||
          null,
        currency: orderCurrency,
        total: Number(order.total) || 0,
        units,
        items_count: orderItems.length,
        payment_method: order.payment_method || null,
      });
    }

    const byMonthRows = Array.from({ length: 12 }, (_, index) => {
      const month = index + 1;
      const key = `${requestedYear}-${String(month).padStart(2, '0')}`;
      const bucket = byMonth.get(key) || salesEmptyBucket();
      return {
        year: requestedYear,
        month,
        label: `${SALES_MONTHS_SHORT[index]} ${requestedYear}`,
        ...salesFinalizeBucket(bucket),
      };
    });

    const byYearRows = [...byYear.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([year, bucket]) => ({ year, ...salesFinalizeBucket(bucket) }));

    const topBooks = [...byBook.values()]
      .map((book) => ({
        id: book.id,
        title: book.title,
        author: book.author,
        cover_path: book.cover_path,
        units: book.units,
        orders: book.orderIds.size,
        revenue: salesRound(book.revenue),
        this_month_units: book.this_month_units,
        this_month_revenue: salesRound(book.this_month_revenue),
        this_year_units: book.this_year_units,
        this_year_revenue: salesRound(book.this_year_revenue),
        last_sold_at: book.last_sold_at,
      }))
      .sort((a, b) => b.units - a.units || b.revenue - a.revenue);

    const currencyRows = [...byCurrency.values()]
      .map((bucket) => ({
        ...bucket,
        gross: salesRound(bucket.gross),
        revenue_usd: salesRound(bucket.revenue_usd),
      }))
      .sort((a, b) => b.orders - a.orders || b.gross - a.gross);

    const availableYears = [...new Set([...byYearRows.map((row) => row.year), current.year])]
      .sort((a, b) => b - a);

    recentOrders.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    res.json({
      success: true,
      data: {
        currency: 'USD',
        timezone: SALES_REPORT_TZ,
        generated_at: now.toISOString(),
        current_year: current.year,
        selected_year: requestedYear,
        available_years: availableYears,
        summary: {
          today: salesFinalizeBucket(today),
          this_month: salesFinalizeBucket(thisMonth),
          last_month: salesFinalizeBucket(lastMonth),
          this_year: salesFinalizeBucket(thisYear),
          last_year: salesFinalizeBucket(lastYear),
          all_time: salesFinalizeBucket(allTime),
        },
        by_month: byMonthRows,
        by_year: byYearRows,
        top_books: topBooks,
        by_currency: currencyRows,
        recent_orders: recentOrders.slice(0, 20),
      },
    });
  } catch (error) {
    console.error('Error building sales report:', error);
    res.status(500).json({ success: false, error: 'Failed to build sales report' });
  }
});

// Create book
app.post('/api/books', requireAdmin, async (req, res) => {
  try {
    const {
      name, description, short_description, author, prices, discount_percent,
      cover_path, file_path, format, category_id, isbn, page_count, language,
      is_featured, is_free, file_size_mb, is_active = true, category_ids,
    } = req.body;

    if (!name) {
      return res.status(400).json({ success: false, error: 'Title (name) is required' });
    }

    const payload = {
      name,
      description: description || null,
      short_description: short_description || null,
      author: author || null,
      prices: JSON.stringify(prices || {}),
      discount_percent: normalizeDiscountPercent(discount_percent),
      cover_path: cover_path || null,
      file_path: file_path || null,
      format: format || null,
      category_id: category_id || null,
      isbn: isbn || null,
      page_count: page_count || null,
      language: language || 'en',
      is_featured: !!is_featured,
      is_free: !!is_free,
      file_size_mb: file_size_mb || null,
      is_active: is_active !== false,
      user_id: req.user.id,
    };

    const [insertId] = await db(TABLES.ITEMS).insert(payload);
    const bookId = insertId;

    // Link categories (prefer explicit category_ids, else the single category_id)
    const ids = Array.isArray(category_ids) && category_ids.length
      ? category_ids
      : (category_id ? [category_id] : []);
    const uniqueIds = [...new Set(ids.map(Number).filter(Boolean))];
    if (uniqueIds.length) {
      await db(TABLES.ITEM_CATEGORIES).insert(
        uniqueIds.map((cid) => ({ item_id: bookId, category_id: cid }))
      );
    }

    const book = await db(TABLES.ITEMS).where('id', bookId).first();
    const pricing = bookPricing(book, 'USD');
    book.prices = pricing.prices;
    book.sale_prices = pricing.sale_prices;
    book.discount_percent = pricing.discount_percent;
    book.is_new = pricing.is_new;
    book.new_until = pricing.new_until;
    res.status(201).json({ success: true, data: book });
  } catch (error) {
    console.error('Error creating book:', error);
    res.status(500).json({ success: false, error: 'Failed to create book' });
  }
});

// Update book
app.put('/api/books/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await db(TABLES.ITEMS).where('id', id).first();
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Book not found' });
    }

    const b = req.body;
    const update = {};
    const strFields = ['name', 'description', 'short_description', 'author', 'cover_path', 'file_path', 'format', 'isbn', 'language'];
    for (const f of strFields) if (b[f] !== undefined) update[f] = b[f] || null;
    if (b.category_id !== undefined) update.category_id = b.category_id || null;
    if (b.page_count !== undefined) update.page_count = b.page_count || null;
    if (b.file_size_mb !== undefined) update.file_size_mb = b.file_size_mb || null;
    if (b.prices !== undefined) update.prices = JSON.stringify(b.prices || {});
    if (b.discount_percent !== undefined) update.discount_percent = normalizeDiscountPercent(b.discount_percent);
    if (b.is_featured !== undefined) update.is_featured = !!b.is_featured;
    if (b.is_free !== undefined) update.is_free = !!b.is_free;
    if (b.is_active !== undefined) update.is_active = !!b.is_active;
    update.updated_at = new Date();

    await db(TABLES.ITEMS).where('id', id).update(update);

    if (b.category_ids !== undefined || b.category_id !== undefined) {
      const ids = Array.isArray(b.category_ids) && b.category_ids.length
        ? b.category_ids
        : (b.category_id ? [b.category_id] : []);
      const uniqueIds = [...new Set(ids.map(Number).filter(Boolean))];
      await db(TABLES.ITEM_CATEGORIES).where('item_id', id).del();
      if (uniqueIds.length) {
        await db(TABLES.ITEM_CATEGORIES).insert(uniqueIds.map((cid) => ({ item_id: Number(id), category_id: cid })));
      }
    }

    const book = await db(TABLES.ITEMS).where('id', id).first();
    const pricing = bookPricing(book, 'USD');
    book.prices = pricing.prices;
    book.sale_prices = pricing.sale_prices;
    book.discount_percent = pricing.discount_percent;
    book.is_new = pricing.is_new;
    book.new_until = pricing.new_until;
    res.json({ success: true, data: book });
  } catch (error) {
    console.error('Error updating book:', error);
    res.status(500).json({ success: false, error: 'Failed to update book' });
  }
});

// Delete book
app.delete('/api/books/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const deleted = await db(TABLES.ITEMS).where('id', id).del();
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Book not found' });
    }
    res.json({ success: true, message: `Book ${id} deleted` });
  } catch (error) {
    console.error('Error deleting book:', error);
    res.status(500).json({ success: false, error: 'Failed to delete book' });
  }
});

// ============ ORDERS ENDPOINTS ============

/**
 * Send the delivery email once per order. Called after the ITN and after an
 * admin marks an order completed. Never throws into the payment path.
 */
async function sendOrderEmailIfNeeded(order) {
  if (!order || String(order.status) !== 'completed') {
    return { sent: false, adminSent: false, reason: 'not-eligible' };
  }
  try {
    const user = await db(TABLES.USERS).where('id', order.user_id).first();
    if (!user) return { sent: false, adminSent: false, reason: 'no-user' };

    const items = parseItems(order.items);
    const ids = items.map((item) => item.id).filter((id) => Number.isFinite(Number(id)));
    const books = ids.length ? await db(TABLES.ITEMS).whereIn('id', ids) : [];
    const booksById = Object.fromEntries(books.map((book) => [book.id, book]));

    const buyerResult = order.email_sent_at
      ? { sent: false, reason: 'already-sent' }
      : await sendPurchaseEmail({ db, order, user, items, booksById });
    if (buyerResult.sent) {
      await db(TABLES.ORDERS).where('id', order.id).update({ email_sent_at: new Date() });
    }

    const adminResult = order.admin_notified_at
      ? { sent: false, reason: 'already-sent' }
      : await sendAdminPurchaseNotification({ order, user, items });
    if (adminResult.sent) {
      await db(TABLES.ORDERS).where('id', order.id).update({ admin_notified_at: new Date() });
    }

    return {
      sent: buyerResult.sent,
      adminSent: adminResult.sent,
      buyerReason: buyerResult.reason,
      adminReason: adminResult.reason,
      attachments: buyerResult.attachments,
      skipped: buyerResult.skipped,
    };
  } catch (error) {
    console.error(`Purchase email failed for order ${order?.id}:`, error.message);
    return { sent: false, adminSent: false, reason: 'send-failed' };
  }
}

// Create order (checkout)
app.post('/api/orders', requireAuth, async (req, res) => {
  try {
    const { currency, items, payment_method = 'payfast' } = req.body;

    if (!currency || !items || !items.length) {
      return res.status(400).json({ success: false, error: 'currency and items are required' });
    }

    // Admins may create an order for another member; everyone else is locked
    // to their own account so a crafted request cannot buy into someone else's
    // library.
    const user_id =
      req.user.role === 'admin' && req.body.user_id
        ? Number(req.body.user_id)
        : Number(req.user.id);

    // Verify user exists
    const user = await db(TABLES.USERS).where('id', user_id).first();
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const deliveryEmail = String(req.body.delivery_email || user.email || '')
      .trim()
      .toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(deliveryEmail)) {
      return res.status(400).json({
        success: false,
        error: 'Enter a valid email address for your ebook delivery.'
      });
    }

    // Calculate totals from the catalogue, never from the client-supplied
    // price — otherwise a crafted checkout request could buy a book for R0.
    const normalizedCurrency = String(currency).toUpperCase();
    const rate = payfast.RATES[normalizedCurrency] || 1;
    let subtotal = 0;
    const orderItems = [];

    for (const item of items) {
      const book = await db(TABLES.ITEMS).where('id', item.id).first();
      if (!book) {
        return res.status(404).json({ success: false, error: `Book ${item.id} not found` });
      }
      const prices = typeof book.prices === 'string'
        ? JSON.parse(book.prices || '{}')
        : (book.prices || {});
      const basePriceUsd = Number(prices.USD ?? 0);
      if (!Number.isFinite(basePriceUsd) || basePriceUsd <= 0) {
        return res.status(400).json({ success: false, error: `Book ${item.id} has no price` });
      }
      const discountPercent = normalizeDiscountPercent(book.discount_percent);
      const priceUsd = discountedAmount(basePriceUsd, discountPercent);
      const quantity = Math.max(1, Math.min(99, Number(item.quantity) || 1));
      const originalPrice = Number((basePriceUsd * rate).toFixed(2));
      const price = Number((priceUsd * rate).toFixed(2));
      const lineTotal = Number((price * quantity).toFixed(2));
      subtotal += lineTotal;
      orderItems.push({
        id: book.id,
        title: book.name,
        author: book.author || '',
        cover_path: book.cover_path || null,
        quantity,
        price,
        price_usd: priceUsd,
        original_price: originalPrice,
        original_price_usd: basePriceUsd,
        discount_percent: discountPercent,
        discount_amount: salesRound(originalPrice - price),
        discount_amount_usd: salesRound(basePriceUsd - priceUsd),
        line_discount: salesRound((originalPrice - price) * quantity),
        currency: normalizedCurrency,
        line_total: lineTotal
      });
    }
    subtotal = Number(subtotal.toFixed(2));

    const tax = 0;
    const total = subtotal;

    // Create order
    const insertResult = await db(TABLES.ORDERS)
      .insert({
        user_id,
        currency: normalizedCurrency,
        subtotal,
        tax,
        total,
        status: 'pending',
        payment_method,
        delivery_email: deliveryEmail,
        items: JSON.stringify(orderItems)
      });
    
    // Get the created order (MySQL doesn't support returning)
    const orderId = Array.isArray(insertResult) ? insertResult[0] : insertResult;
    const createdOrder = await db(TABLES.ORDERS).where('id', orderId).first();

    // Put the titles in the member's library as PENDING. Download/read access
    // is enabled by the payment notification (ITN) once PayFast confirms the
    // payment — an abandoned checkout must not unlock the files.
    for (const item of orderItems) {
      await db('ticu_user_library')
        .insert({
          user_id,
          book_id: item.id,
          order_id: orderId,
          price_paid: item.price,
          currency: item.currency,
          can_download: false,
          can_read_online: false
        })
        .onConflict(['user_id', 'book_id'])
        .ignore(); // Existing rows keep their access flags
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
app.get('/api/orders', requireAuth, async (req, res) => {
  try {
    const { status, limit = 50, offset = 0 } = req.query;
    const user_id =
      req.user.role === 'admin' && req.query.user_id
        ? Number(req.query.user_id)
        : Number(req.user.id);

    let query = db('ticu_orders')
      .where('user_id', user_id)
      .orderBy('created_at', 'desc')
      .limit(parseInt(limit))
      .offset(parseInt(offset));

    if (status) query = query.where('status', status);

    const orders = await query;
    
    // Parse items JSON
    for (let order of orders) {
      order.items = parseItems(order.items);
    }

    res.json({ success: true, data: orders });
  } catch (error) {
    console.error('Error fetching orders:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch orders' });
  }
});

// Get single order
app.get('/api/orders/:id', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    
    const order = await db('ticu_orders').where('id', id).first();
    
    if (!order) {
      return res.status(404).json({ success: false, error: 'Order not found' });
    }
    if (!isSelfOrAdmin(req, order.user_id)) {
      return res.status(403).json({ success: false, error: 'You do not have access to this order' });
    }
    
    order.items = parseItems(order.items);
    
    res.json({ success: true, data: order });
  } catch (error) {
    console.error('Error fetching order:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch order' });
  }
});

// Update order status (for payment webhooks)
app.patch('/api/orders/:id/status', requireAdmin, async (req, res) => {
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
    
    const affected = await db('ticu_orders')
      .where('id', id)
      .update(updateData);
    
    if (!affected) {
      return res.status(404).json({ success: false, error: 'Order not found' });
    }
    
    const order = await db('ticu_orders').where('id', id).first();
    
    // If completed, enable the member's access. Checkout creates the rows as
    // pending, so merge instead of ignore.
    if (status === 'completed') {
      const items = parseItems(order.items);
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
          .merge({
            can_download: true,
            can_read_online: true,
            order_id: order.id
          });
      }
      await licenses.ensureLicensesForOrder(db, {
        orderId: order.id,
        userId: order.user_id,
        items
      });
    }

    if (status === 'refunded') {
      await licenses.revokeLicensesForOrder(db, order.id, 'refunded');
    }

    const updatedOrder = await db('ticu_orders').where('id', id).first();
    updatedOrder.items = parseItems(updatedOrder.items);
    if (status === 'completed') {
      await sendOrderEmailIfNeeded(updatedOrder);
    }

    res.json({ success: true, data: updatedOrder });
  } catch (error) {
    console.error('Error updating order status:', error);
    res.status(500).json({ success: false, error: 'Failed to update order status' });
  }
});

// Cancel a pending order (buyer or admin). Deliberately narrow: a completed
// order must be refunded, not cancelled, so its library access is untouched.
app.post('/api/orders/:id/cancel', requireAuth, async (req, res) => {
  try {
    const order = await db(TABLES.ORDERS).where('id', req.params.id).first();
    if (!order) {
      return res.status(404).json({ success: false, error: 'Order not found' });
    }
    if (!isSelfOrAdmin(req, order.user_id)) {
      return res.status(403).json({ success: false, error: 'You do not have access to this order' });
    }
    if (String(order.status) !== 'pending') {
      return res.status(400).json({
        success: false,
        error: 'Only orders awaiting payment can be cancelled.'
      });
    }

    await db.transaction(async (trx) => {
      await trx(TABLES.ORDERS)
        .where('id', order.id)
        .update({ status: 'cancelled', updated_at: new Date() });

      // Remove only the locked rows this order created. Rows for books the
      // member already owns (or rows attached to another order) stay intact.
      await trx(TABLES.USER_LIBRARY)
        .where({ order_id: order.id, can_download: false, can_read_online: false })
        .del();
    });

    const updatedOrder = await db(TABLES.ORDERS).where('id', order.id).first();
    updatedOrder.items = parseItems(updatedOrder.items);
    res.json({ success: true, data: updatedOrder });
  } catch (error) {
    console.error('Error cancelling order:', error);
    res.status(500).json({ success: false, error: 'Failed to cancel order' });
  }
});

// Resend the purchase email (buyer or admin). One resend per order.
app.post('/api/orders/:id/resend-email', requireAuth, async (req, res) => {
  try {
    const order = await db('ticu_orders').where('id', req.params.id).first();
    if (!order) {
      return res.status(404).json({ success: false, error: 'Order not found' });
    }
    if (!isSelfOrAdmin(req, order.user_id)) {
      return res.status(403).json({ success: false, error: 'You do not have access to this order' });
    }
    if (order.status !== 'completed') {
      return res.status(400).json({ success: false, error: 'This order has not been paid yet.' });
    }

    const limitResponse = {
      success: false,
      code: 'EMAIL_RESEND_LIMIT_REACHED',
      error: 'Email resend limit reached. You can only resend this purchase email once.',
    };
    if (Number(order.email_resend_count || 0) >= 1) {
      return res.status(429).json(limitResponse);
    }

    // Atomically claim the single resend slot so two concurrent requests cannot both send.
    const claimed = await claimEmailResend(db, order.id);
    if (!claimed) {
      return res.status(429).json(limitResponse);
    }

    order.items = parseItems(order.items);
    const result = await sendOrderEmailIfNeeded({
      ...order,
      email_sent_at: null, // an explicit resend ignores the previous send
      email_resend_count: Number(order.email_resend_count || 0) + 1,
    });

    if (result.sent) {
      return res.json({
        success: true,
        data: { sent: true, to: order.delivery_email, resends_remaining: 0 },
      });
    }

    // The send did not happen, so give the resend slot back.
    await releaseEmailResend(db, order.id);

    const message =
      result.reason === 'not-configured'
        ? 'Email delivery is not set up yet. Your books are available in My Purchases.'
        : 'The email could not be sent. Your books are still available in My Purchases.';
    return res.status(200).json({ success: false, error: message, data: result });
  } catch (error) {
    console.error('Error resending purchase email:', error);
    res.status(500).json({ success: false, error: 'Failed to resend the email' });
  }
});

// ============ USER LIBRARY ENDPOINTS ============

async function getLibraryEntry(userId, bookId) {
  return db(TABLES.USER_LIBRARY)
    .where({ user_id: Number(userId), book_id: Number(bookId) })
    .first();
}

async function ensureLicenseForEntry(entry) {
  if (!entry) return null;
  let license = await licenses.getLicenseForUserBook(db, entry.user_id, entry.book_id);
  if (!license && (entry.can_download || entry.can_read_online)) {
    license = await licenses.ensureLicense(db, {
      userId: entry.user_id,
      bookId: entry.book_id,
      purchaseId: entry.order_id,
    });
  }
  return license;
}

async function entryIsPaid(entry) {
  if (!entry) return false;
  if (!entry.order_id) return Boolean(entry.can_download || entry.can_read_online);
  const order = await db(TABLES.ORDERS).where('id', entry.order_id).first();
  return Boolean(order && order.status === 'completed');
}

// Get user's library (purchased books)
app.get('/api/users/:userId/library', requireAuth, async (req, res) => {
  try {
    const { userId } = req.params;
    const { limit = 50, offset = 0 } = req.query;
    if (!isSelfOrAdmin(req, userId)) {
      return res.status(403).json({ success: false, error: 'You do not have access to this library' });
    }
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

    const enriched = [];
    for (const row of library) {
      const license = await ensureLicenseForEntry(row);
      enriched.push({ ...row, ...licenseSummary(license) });
    }

    res.json({ success: true, data: enriched });
  } catch (error) {
    console.error('Error fetching user library:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch library' });
  }
});

// Check if user owns a book, plus remaining download allowance.
app.get('/api/users/:userId/library/check/:bookId', requireAuth, async (req, res) => {
  try {
    const { userId, bookId } = req.params;
    if (!isSelfOrAdmin(req, userId)) {
      return res.status(403).json({ success: false, error: 'You do not have access to this library' });
    }
    const entry = await getLibraryEntry(userId, bookId);
    const license = await ensureLicenseForEntry(entry);
    const summary = licenseSummary(license);

    res.json({
      success: true,
      data: {
        owned: !!entry,
        can_download: Boolean(entry?.can_download),
        can_read_online: Boolean(entry?.can_read_online),
        ...summary,
      },
    });
  } catch (error) {
    console.error('Error checking library:', error);
    res.status(500).json({ success: false, error: 'Failed to check library' });
  }
});

// Get a short-lived signed download/read URL after purchase verification.
app.get('/api/users/:userId/library/:bookId/access', requireAuth, async (req, res) => {
  const ip = clientIp(req);
  const userAgent = requestUserAgent(req);
  const deviceHash = licenses.hashDeviceId(requestDeviceId(req));

  try {
    const { userId, bookId } = req.params;
    const bookIdNum = Number(bookId);
    const type = String(req.query.type || '');
    const action = type === 'read' ? 'read' : 'download';

    if (!isSelfOrAdmin(req, userId)) {
      return res.status(403).json({ success: false, error: 'You do not have access to this library' });
    }
    if (!Number.isFinite(bookIdNum)) {
      return res.status(400).json({ success: false, error: 'Invalid book id' });
    }
    if (type !== 'download' && type !== 'read') {
      return res.status(400).json({ success: false, error: "type must be 'download' or 'read'" });
    }

    const uid = Number(userId);
    const entry = await getLibraryEntry(uid, bookIdNum);
    if (!entry) {
      return res.status(403).json({ success: false, error: 'Book not in your library' });
    }

    if (!(await entryIsPaid(entry))) {
      await licenses.logAttempt(db, {
        userId: uid,
        bookId: bookIdNum,
        purchaseId: entry.order_id,
        action,
        success: false,
        reason: 'ORDER_NOT_PAID',
        ip,
        userAgent,
      });
      return res.status(403).json({ success: false, error: 'This purchase has not been paid.' });
    }

    const license = await ensureLicenseForEntry(entry);
    if (!license) {
      return res.status(403).json({ success: false, error: 'A license for this purchase could not be found.' });
    }
    const summary = licenseSummary(license);

    if (license.status !== 'active') {
      await licenses.logAttempt(db, {
        licenseId: license.id,
        userId: uid,
        bookId: bookIdNum,
        purchaseId: license.purchase_id ?? entry.order_id,
        action,
        success: false,
        reason: 'LICENSE_REVOKED',
        ip,
        userAgent,
      });
      return res.status(403).json({
        success: false,
        code: 'LICENSE_REVOKED',
        error: 'This purchase license has been revoked.',
        data: summary,
      });
    }

    if (action === 'download') {
      if (!entry.can_download) {
        return res.status(403).json({ success: false, error: 'Download not allowed for this book' });
      }
      if (summary.limit_reached) {
        await licenses.logAttempt(db, {
          licenseId: license.id,
          userId: uid,
          bookId: bookIdNum,
          purchaseId: license.purchase_id ?? entry.order_id,
          action,
          success: false,
          reason: 'DOWNLOAD_LIMIT_REACHED',
          ip,
          userAgent,
        });
        return res.status(403).json({
          success: false,
          code: 'DOWNLOAD_LIMIT_REACHED',
          error: 'Download limit reached. You can continue reading online.',
          data: summary,
        });
      }
    } else if (!entry.can_read_online) {
      return res.status(403).json({ success: false, error: 'Online reading not allowed for this book' });
    }

    const deviceResult = await licenses.registerDevice(db, {
      licenseId: license.id,
      deviceHash,
      ip,
      userAgent,
    });
    if (!deviceResult.allowed) {
      const code = deviceResult.reason || 'DEVICE_LIMIT_REACHED';
      const error =
        code === 'LICENSE_REVOKED'
          ? 'This purchase license has been revoked.'
          : code === 'DEVICE_LIMIT_REACHED'
            ? 'Device limit reached for this purchase. Contact support to add another device.'
            : 'Could not authorize this device.';
      await licenses.logAttempt(db, {
        licenseId: license.id,
        userId: uid,
        bookId: bookIdNum,
        purchaseId: license.purchase_id ?? entry.order_id,
        action,
        success: false,
        reason: code,
        ip,
        userAgent,
      });
      return res.status(403).json({ success: false, code, error });
    }

    const minted = downloads.signAccessToken({
      userId: uid,
      bookId: bookIdNum,
      orderId: license.purchase_id ?? entry.order_id,
      licenseId: license.id,
      purpose: action,
      sessionId: req.sessionId || null,
      ttlMs: downloads.DEFAULT_TTL_MS,
    });

    await licenses.createTokenRecord(db, {
      jti: minted.jti,
      licenseId: license.id,
      userId: uid,
      bookId: bookIdNum,
      purchaseId: license.purchase_id ?? entry.order_id,
      purpose: action,
      sessionId: req.sessionId || null,
      deviceHash,
      expiresAt: minted.expiresAt,
    });

    const data = {
      ...summary,
      expires_in: Math.floor(downloads.DEFAULT_TTL_MS / 1000),
    };
    if (action === 'download') {
      data.pdf_url = downloads.tokenUrl('download/pdf', bookIdNum, minted.token);
    } else {
      data.read_url = downloads.tokenUrl('read', bookIdNum, minted.token);
    }

    return res.json({ success: true, data });
  } catch (error) {
    console.error('Error getting book access:', error);
    return res.status(500).json({ success: false, error: 'Failed to get book access' });
  }
});

// ============ GATED EBOOK FILE DELIVERY ============

/**
 * Deliver a watermarked, AES-256 encrypted PDF after verifying the signed
 * token, the paid library row and the per-purchase license. Download tokens
 * are single-use; the slot is reserved atomically inside the transaction.
 */
async function serveBookFile(req, res, disposition) {
  const action = disposition === 'inline' ? 'read' : 'download';
  const ip = clientIp(req);
  const userAgent = requestUserAgent(req);

  try {
    const bookId = Number(req.params.id);
    if (!Number.isFinite(bookId)) {
      return res.status(400).json({ success: false, error: 'Invalid book id' });
    }

    const payload = downloads.verifyDownloadToken(req.query.token, bookId);
    if (!payload || payload.p !== action) {
      await licenses.logAttempt(db, {
        userId: payload?.u,
        bookId,
        purchaseId: payload?.o,
        jti: payload?.j,
        action,
        success: false,
        reason: payload ? 'WRONG_PURPOSE' : 'TOKEN_INVALID',
        ip,
        userAgent,
      });
      return res.status(403).json({
        success: false,
        error: 'This download link is invalid or has expired.',
      });
    }

    const entry = await getLibraryEntry(payload.u, bookId);
    const requiredFlag = disposition === 'inline' ? 'can_read_online' : 'can_download';
    if (!entry || !entry[requiredFlag]) {
      await licenses.logAttempt(db, {
        licenseId: payload.l,
        userId: payload.u,
        bookId,
        purchaseId: payload.o,
        jti: payload.j,
        action,
        success: false,
        reason: 'NOT_ENTITLED',
        ip,
        userAgent,
      });
      return res.status(403).json({
        success: false,
        error: 'This book has not been paid for.',
      });
    }

    if (!(await entryIsPaid(entry))) {
      await licenses.logAttempt(db, {
        licenseId: payload.l,
        userId: payload.u,
        bookId,
        purchaseId: entry.order_id,
        jti: payload.j,
        action,
        success: false,
        reason: 'ORDER_NOT_PAID',
        ip,
        userAgent,
      });
      return res.status(403).json({ success: false, error: 'This purchase has not been paid.' });
    }

    const book = await db(TABLES.ITEMS).where('id', bookId).first();
    if (!book) {
      return res.status(404).json({ success: false, error: 'Book not found' });
    }
    const file = downloads.privatePdfPath(book);
    if (!file) {
      return res.status(404).json({ success: false, error: 'The ebook file is not available.' });
    }
    const user = await db(TABLES.USERS).where('id', payload.u).first();
    if (!user) {
      return res.status(403).json({ success: false, error: 'This download link is invalid.' });
    }

    let reserved;
    try {
      reserved = await licenses.reserveAccess(db, payload, action);
    } catch (error) {
      await licenses.logAttempt(db, {
        licenseId: payload.l || null,
        userId: payload.u,
        bookId,
        purchaseId: payload.o,
        jti: payload.j,
        action,
        success: false,
        reason: error.code || 'ACCESS_DENIED',
        ip,
        userAgent,
      });
      if (error.status && error.status < 500) {
        return res.status(error.status).json({
          success: false,
          code: error.code,
          error: error.message,
        });
      }
      throw error;
    }

    const license = reserved.license;
    const purchaseId = license.purchase_id ?? entry.order_id;
    const maxDownloads = Number(license.max_downloads) || 1;
    const downloadNumber = reserved.downloadNumber;

    let protectedBytes;
    try {
      const raw = await fs.promises.readFile(file);
      const buyerName =
        [user.first_name, user.last_name].filter(Boolean).join(' ') ||
        user.username ||
        user.email ||
        'TICU customer';
      protectedBytes = await protectPdf(raw, {
        buyerName,
        buyerEmail: user.email,
        purchaseId,
        bookTitle: book.name,
        downloadNumber,
        maxDownloads,
        licenseId: license.id,
        downloadedAt: new Date(),
      });
    } catch (error) {
      console.error('PDF protection failed:', error.message);
      if (action === 'download') {
        await licenses.releaseDownloadReservation(db, {
          jti: payload.j,
          licenseId: license.id,
        });
      }
      await licenses.logAttempt(db, {
        licenseId: license.id,
        userId: payload.u,
        bookId,
        purchaseId,
        jti: payload.j,
        action,
        success: false,
        reason: 'PDF_PROTECTION_FAILED',
        ip,
        userAgent,
      });
      return res.status(500).json({
        success: false,
        error: 'Could not prepare the ebook file. Please try again.',
      });
    }

    const filename = path.basename(file);
    const safeAscii = filename.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', protectedBytes.length);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Disposition',
      `${disposition}; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(filename)}`
    );
    res.end(protectedBytes);

    await licenses.logAttempt(db, {
      licenseId: license.id,
      userId: payload.u,
      bookId,
      purchaseId,
      jti: payload.j,
      action,
      success: true,
      reason: action === 'download' ? 'download_served' : 'read_served',
      ip,
      userAgent,
    });
  } catch (error) {
    console.error('Error serving ebook:', error);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: 'Failed to deliver the ebook' });
    } else {
      res.destroy(error);
    }
  }
}

app.get('/api/books/:id/download/pdf', (req, res) => serveBookFile(req, res, 'attachment'));
app.get('/api/books/:id/read', (req, res) => serveBookFile(req, res, 'inline'));

// ============ EXTERNAL PURCHASE API (for other apps) ============

// Create purchase order from external app
// This endpoint allows other applications to create purchase orders
// No authentication required - but requires API key in header
app.post('/api/external/purchase', async (req, res) => {
  try {
    const { api_key, books, currency = 'USD', customer_email, customer_name, callback_url, metadata } = req.body;

    // Validate API key (you should store valid API keys in database)
    const validApiKeys = process.env.EXTERNAL_API_KEYS ? process.env.EXTERNAL_API_KEYS.split(',') : [];
    if (!api_key || !validApiKeys.includes(api_key)) {
      return res.status(401).json({ success: false, error: 'Invalid or missing API key' });
    }

    if (!books || !Array.isArray(books) || books.length === 0) {
      return res.status(400).json({ success: false, error: 'books array is required' });
    }

    if (!customer_email) {
      return res.status(400).json({ success: false, error: 'customer_email is required' });
    }

    // Validate books and calculate totals from the catalogue, applying the
    // same per-book discount as the storefront checkout.
    const normalizedCurrency = String(currency || 'USD').toUpperCase();
    let subtotal = 0;
    const orderItems = [];

    for (const item of books) {
      const book = await db(TABLES.ITEMS).where('id', item.book_id).where('is_active', true).first();
      if (!book) {
        return res.status(404).json({ success: false, error: `Book ${item.book_id} not found` });
      }
      const prices = typeof book.prices === 'string' ? JSON.parse(book.prices) : (book.prices || {});
      const basePrice = Number(prices[normalizedCurrency] ?? prices.USD ?? 0);
      const basePriceUsd = Number(prices.USD ?? 0);
      const discountPercent = normalizeDiscountPercent(book.discount_percent);
      const price = discountedAmount(basePrice, discountPercent);
      const priceUsd = discountedAmount(basePriceUsd, discountPercent);
      const quantity = Math.max(1, Math.min(99, Number(item.quantity) || 1));
      const lineTotal = salesRound(price * quantity);
      subtotal += lineTotal;
      orderItems.push({
        id: book.id,
        title: book.name,
        author: book.author || '',
        quantity,
        price,
        price_usd: priceUsd,
        original_price: basePrice,
        original_price_usd: basePriceUsd,
        discount_percent: discountPercent,
        discount_amount: salesRound(basePrice - price),
        discount_amount_usd: salesRound(basePriceUsd - priceUsd),
        line_discount: salesRound((basePrice - price) * quantity),
        currency: normalizedCurrency,
        line_total: lineTotal
      });
    }
    subtotal = salesRound(subtotal);

    const tax = 0;
    const total = subtotal;

    // Create or find customer user
    let customer = await db('ticu_users').where('email', customer_email).first();
    if (!customer) {
      const [newCustomer] = await db('ticu_users')
        .insert({
          username: customer_email,
          email: customer_email,
          first_name: customer_name || 'External',
          last_name: 'Customer',
          password_hash: 'external_customer',
          is_active: true
        });
      customer = await db('ticu_users').where('id', newCustomer[0]).first();
    }

    // Create order
    const insertResult = await db(TABLES.ORDERS)
      .insert({
        user_id: customer.id,
        currency: normalizedCurrency,
        subtotal,
        tax,
        total,
        status: 'pending',
        payment_method: 'external',
        items: JSON.stringify(orderItems)
      });

    const orderId = Array.isArray(insertResult) ? insertResult[0] : insertResult;
    const createdOrder = await db(TABLES.ORDERS).where('id', orderId).first();

    // Add to user library (pending payment)
    for (const item of orderItems) {
      await db('ticu_user_library')
        .insert({
          user_id: customer.id,
          book_id: item.id,
          order_id: orderId,
          price_paid: item.price,
          currency: item.currency,
          can_download: false, // Will be enabled after payment
          can_read_online: false
        })
        .onConflict(['user_id', 'book_id'])
        .ignore();
    }

    res.status(201).json({ 
      success: true, 
      data: {
        order_id: createdOrder.id,
        order_reference: `TICU-${createdOrder.id}`,
        total: parseFloat(createdOrder.total).toFixed(2),
        currency: createdOrder.currency,
        status: createdOrder.status,
        payment_url: `${payfast.frontendUrl()}/payment/${createdOrder.id}`,
        callback_url: callback_url || null,
        expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString() // 30 min
      }
    });
  } catch (error) {
    console.error('Error creating external purchase:', error);
    res.status(500).json({ success: false, error: 'Failed to create purchase' });
  }
});

// Get purchase status for external app
app.get('/api/external/purchase/:orderId', async (req, res) => {
  try {
    const { orderId } = req.params;
    const { api_key } = req.query;

    // Validate API key
    const validApiKeys = process.env.EXTERNAL_API_KEYS ? process.env.EXTERNAL_API_KEYS.split(',') : [];
    if (!api_key || !validApiKeys.includes(api_key)) {
      return res.status(401).json({ success: false, error: 'Invalid or missing API key' });
    }

    const order = await db('ticu_orders').where('id', orderId).first();
    if (!order) {
      return res.status(404).json({ success: false, error: 'Order not found' });
    }

    order.items = parseItems(order.items);

    res.json({ 
      success: true, 
      data: {
        order_id: order.id,
        order_reference: `TICU-${order.id}`,
        total: parseFloat(order.total).toFixed(2),
        currency: order.currency,
        status: order.status,
        items: order.items,
        created_at: order.created_at,
        completed_at: order.completed_at
      }
    });
  } catch (error) {
    console.error('Error fetching external purchase:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch purchase' });
  }
});

// Webhook for external payment notifications
// External apps can call this to update payment status
app.post('/api/external/payment/webhook', async (req, res) => {
  try {
    const { api_key, order_id, status, payment_reference, amount } = req.body;

    // Validate API key
    const validApiKeys = process.env.EXTERNAL_API_KEYS ? process.env.EXTERNAL_API_KEYS.split(',') : [];
    if (!api_key || !validApiKeys.includes(api_key)) {
      return res.status(401).json({ success: false, error: 'Invalid or missing API key' });
    }

    if (!order_id || !status) {
      return res.status(400).json({ success: false, error: 'order_id and status are required' });
    }

    const validStatuses = ['pending', 'completed', 'failed', 'refunded'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ success: false, error: 'Invalid status' });
    }

    const order = await db('ticu_orders').where('id', order_id).first();
    if (!order) {
      return res.status(404).json({ success: false, error: 'Order not found' });
    }

    // Verify amount if provided
    if (amount) {
      const expectedAmount = parseFloat(order.total).toFixed(2);
      const receivedAmount = parseFloat(amount).toFixed(2);
      if (expectedAmount !== receivedAmount) {
        return res.status(400).json({ success: false, error: 'Amount mismatch' });
      }
    }

    const updateData = { status, updated_at: new Date() };
    if (status === 'completed') {
      updateData.completed_at = new Date();
    }
    if (payment_reference) {
      updateData.payment_reference = payment_reference;
    }

    await db('ticu_orders').where('id', order_id).update(updateData);

    // If payment completed, enable library access and create the per-purchase licenses.
    if (status === 'completed') {
      const items = parseItems(order.items);
      for (const item of items) {
        await db('ticu_user_library')
          .where('order_id', order_id)
          .where('book_id', item.id)
          .update({
            can_download: true,
            can_read_online: true
          });
      }
      await licenses.ensureLicensesForOrder(db, {
        orderId: order.id,
        userId: order.user_id,
        items
      });
    }

    if (status === 'refunded') {
      await licenses.revokeLicensesForOrder(db, order.id, 'refunded');
    }

    res.json({ success: true, data: { order_id: parseInt(order_id), status } });
  } catch (error) {
    console.error('Error processing external payment webhook:', error);
    res.status(500).json({ success: false, error: 'Failed to process webhook' });
  }
});

// ============ PAYFAST PAYMENT ENDPOINTS ============

// Initiate PayFast payment for an order
app.post('/api/payments/payfast/initiate', async (req, res) => {
  try {
    const { order_id, return_url, cancel_url } = req.body || {};

    if (!order_id) {
      return res.status(400).json({ success: false, error: 'order_id is required' });
    }
    if (!payfast.isConfigured()) {
      return res.status(503).json({
        success: false,
        error: 'PayFast is not configured. Set PAYFAST_MERCHANT_ID and PAYFAST_MERCHANT_KEY.'
      });
    }

    const order = await db('ticu_orders').where('id', order_id).first();
    if (!order) {
      return res.status(404).json({ success: false, error: 'Order not found' });
    }
    if (order.status === 'completed') {
      return res.status(409).json({ success: false, error: 'This order has already been paid.' });
    }

    const user = await db('ticu_users').where('id', order.user_id).first();
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const items = parseItems(order.items);
    // PayFast settles in ZAR. Convert from the order currency so a USD 8.99
    // book is charged the equivalent rand amount.
    const amountZar = payfast.orderAmountZar(order, items);
    if (!Number.isFinite(amountZar) || amountZar <= 0) {
      return res.status(400).json({ success: false, error: 'Order amount is invalid' });
    }

    const description = items
      .map((item) => `${item.title}${item.quantity > 1 ? ` x${item.quantity}` : ''}`)
      .join(', ');

    const formFields = payfast.buildFormData({
      orderId: order.id,
      amount: amountZar,
      itemName: `TICU order #${order.id}`,
      itemDescription: description.slice(0, 255),
      nameFirst: user.first_name || user.username || 'Customer',
      nameLast: user.last_name || '',
      email: user.email || '',
      returnUrl: return_url,
      cancelUrl: cancel_url,
    });

    res.json({
      success: true,
      data: {
        order_id: order.id,
        payfast_url: payfast.processUrl(),
        form_fields: formFields,
        amount_zar: amountZar,
        currency: order.currency
      }
    });
  } catch (error) {
    console.error('Error initiating PayFast payment:', error);
    res.status(500).json({ success: false, error: 'Failed to initiate payment' });
  }
});

// PayFast ITN (Instant Transaction Notification) — the authoritative result.
// PayFast retries non-2xx responses, so validation rejections return 200 with
// a status body; only transient server errors return 500.
app.post('/api/payments/payfast/notify', async (req, res) => {
  try {
    const pfData = { ...(req.body || {}) };
    const receivedSignature = pfData.signature;
    delete pfData.signature;

    // Prefer the raw request body: ITN signatures cover every received field
    // (including empty optional fields) in order. Fall back to re-encoding the
    // parsed body only if the raw buffer was unavailable.
    const rawBody = req.rawBody || new URLSearchParams(pfData).toString();
    const paramString = payfast.itnParamString(rawBody);

    console.log('PayFast ITN received:', {
      m_payment_id: pfData.m_payment_id,
      payment_status: pfData.payment_status,
      amount_gross: pfData.amount_gross,
      raw_fields: (paramString || '').split('&').filter(Boolean).length
    });

    // 1. Signature check — cheap, catches forgery before any DB work.
    if (!payfast.verifyItnSignature(rawBody, receivedSignature)) {
      console.warn('PayFast ITN rejected: signature mismatch');
      return res.status(200).json({ status: 'rejected' });
    }

    // 2. Authoritative server-side validation with PayFast using the exact
    // signed parameter string (excluding signature).
    const valid = await payfast.validateItnWithPayfast(paramString);
    if (!valid) {
      console.warn('PayFast ITN rejected: server validation failed');
      return res.status(200).json({ status: 'rejected' });
    }

    const orderId = parseInt(pfData.m_payment_id, 10);
    if (!Number.isFinite(orderId)) {
      console.warn('PayFast ITN rejected: invalid m_payment_id');
      return res.status(200).json({ status: 'rejected' });
    }

    const order = await db('ticu_orders').where('id', orderId).first();
    if (!order) {
      console.warn(`PayFast ITN for unknown order ${orderId}`);
      return res.status(200).json({ status: 'rejected' });
    }

    // 3. Amount reconciliation in ZAR.
    const items = parseItems(order.items);
    const expectedZar = payfast.orderAmountZar(order, items);
    const receivedZar = Number(pfData.amount_gross);
    if (!Number.isFinite(receivedZar) || Math.abs(receivedZar - expectedZar) > 0.01) {
      console.warn(
        `PayFast amount mismatch for order ${orderId}: expected ${expectedZar}, received ${pfData.amount_gross}`
      );
      return res.status(200).json({ status: 'rejected' });
    }

    const paymentStatus = String(pfData.payment_status || '').toUpperCase();
    let newStatus = 'pending';
    if (paymentStatus === 'COMPLETE') newStatus = 'completed';
    else if (paymentStatus === 'FAILED' || paymentStatus === 'CANCELLED') newStatus = 'failed';

    const updateData = {
      status: newStatus,
      payment_reference: pfData.pf_payment_id || order.payment_reference,
      updated_at: new Date()
    };
    // Never overwrite the original completion timestamp if PayFast retries.
    if (newStatus === 'completed' && !order.completed_at) {
      updateData.completed_at = new Date();
    }

    await db('ticu_orders').where('id', orderId).update(updateData);

    if (newStatus === 'completed') {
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
          // Pending rows created at checkout exist, so enable them instead of
          // ignoring the insert.
          .merge({
            can_download: true,
            can_read_online: true,
            order_id: order.id
          });
      }

      await licenses.ensureLicensesForOrder(db, {
        orderId: order.id,
        userId: order.user_id,
        items
      });

      // Best-effort delivery email. The transport is still a stub, so this
      // logs and returns without failing the ITN.
      order.status = 'completed';
      await sendOrderEmailIfNeeded(order);
    }

    return res.status(200).json({ status: 'ok' });
  } catch (error) {
    console.error('PayFast notification error:', error);
    // 500 makes PayFast retry the ITN — appropriate for transient DB errors.
    return res.status(500).json({ status: 'error' });
  }
});

// Browser return from PayFast — redirect into the storefront.
app.get('/api/payments/payfast/return', (req, res) => {
  const orderId = req.query.m_payment_id || req.query.order_id || '';
  const base = payfast.frontendUrl();
  return res.redirect(
    `${base}/payment/success${orderId ? `?order_id=${encodeURIComponent(orderId)}` : ''}`
  );
});

// Browser cancel from PayFast — redirect into the storefront.
app.get('/api/payments/payfast/cancel', (req, res) => {
  const orderId = req.query.m_payment_id || req.query.order_id || '';
  const base = payfast.frontendUrl();
  return res.redirect(
    `${base}/payment/cancel${orderId ? `?order_id=${encodeURIComponent(orderId)}` : ''}`
  );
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