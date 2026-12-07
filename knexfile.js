// TICU Database Configuration - Knex.js (MySQL)
require('dotenv').config();

const config = {
  client: 'mysql2',
  connection: {
    host: process.env.DB_HOST || 'lambtonschool.co.za',
    port: process.env.DB_PORT || 3306,
    database: process.env.DB_NAME || 'joyministries_bookstore',
    user: process.env.DB_USER || 'joyministries_bookstore',
    password: process.env.DB_PASSWORD || 'h_M]W9i3y;MGUv7',
    ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false
  },
  pool: {
    min: 2,
    max: 10
  },
  migrations: {
    directory: './db/migrations',
    tableName: 'knex_migrations'
  },
  seeds: {
    directory: './db/seeds'
  }
};

module.exports = {
  development: config,
  production: config,
  test: config
};