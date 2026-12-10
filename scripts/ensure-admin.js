/**
 * Idempotently ensure an admin account exists.
 *
 * Usage:  npm run db:ensure-admin
 * Env overrides: ADMIN_EMAIL, ADMIN_PASSWORD, ADMIN_USERNAME
 *
 * Safe to run repeatedly: if the email already exists it updates the password
 * and promotes it to role=admin; otherwise it creates a new admin user.
 * Requires the `role` column migration to have been applied first.
 */
require('dotenv').config();
const bcrypt = require('bcryptjs');
const mysql = require('mysql2/promise');

const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@ticu.com';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'password123';
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'administrator';

// Guard so we never silently seed production with a default password.
if (process.env.NODE_ENV === 'production' && !process.env.ADMIN_PASSWORD) {
  console.error('Refusing to set a default admin password in production. Set ADMIN_PASSWORD.');
  process.exit(1);
}

(async () => {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
  });

  const [cols] = await conn.query("SHOW COLUMNS FROM ticu_users LIKE 'role'");
  if (cols.length === 0) {
    await conn.end();
    throw new Error("ticu_users.role is missing. Run `npm run db:migrate` first.");
  }

  const password_hash = await bcrypt.hash(ADMIN_PASSWORD, 10);

  const [existing] = await conn.query(
    'SELECT id FROM ticu_users WHERE email = ? LIMIT 1',
    [ADMIN_EMAIL]
  );

  if (existing.length > 0) {
    await conn.query(
      'UPDATE ticu_users SET password_hash = ?, role = ?, is_active = 1 WHERE id = ?',
      [password_hash, 'admin', existing[0].id]
    );
    console.log(`Updated existing admin: ${ADMIN_EMAIL} (id ${existing[0].id}) -> role=admin`);
  } else {
    // Pick a free username (username is UNIQUE).
    let username = ADMIN_USERNAME;
    const [taken] = await conn.query('SELECT id FROM ticu_users WHERE username = ? LIMIT 1', [username]);
    if (taken.length > 0) username = `${ADMIN_USERNAME}_ticu`;

    const [result] = await conn.query(
      `INSERT INTO ticu_users (username, email, password_hash, first_name, last_name, is_active, role)
       VALUES (?, ?, ?, 'Admin', 'User', 1, 'admin')`,
      [username, ADMIN_EMAIL, password_hash]
    );
    console.log(`Created admin: ${ADMIN_EMAIL} (id ${result.insertId}, username ${username})`);
  }

  await conn.end();
})().catch((err) => {
  console.error('ensure-admin failed:', err.message);
  process.exit(1);
});
