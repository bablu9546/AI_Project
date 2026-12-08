import mysql from 'mysql2/promise';
import bcrypt from 'bcryptjs';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';

export const pool = mysql.createPool({
  ...config.db,
  ssl: config.mysqlSslCaPath
    ? { ca: readFileSync(config.mysqlSslCaPath, 'utf8') }
    : config.mysqlSsl && !(config.isProduction && config.mysqlAllowPublicKeyRetrieval && config.db.host === 'database')
      ? { rejectUnauthorized: config.isProduction }
      : undefined,
  allowPublicKeyRetrieval: config.mysqlAllowPublicKeyRetrieval,
  waitForConnections: true,
  connectionLimit: 12,
  queueLimit: 0,
  enableKeepAlive: true,
  decimalNumbers: true,
  timezone: 'Z'
});

export async function initializeDatabase() {
  const schemaPath = fileURLToPath(new URL('../schema.sql', import.meta.url));
  const schema = await readFile(schemaPath, 'utf8');
  for (const statement of schema.split(';').map((sql) => sql.trim()).filter(Boolean)) {
    await pool.query(statement);
  }

  const [[userCount]] = await pool.execute('SELECT COUNT(*) AS count FROM users');
  if (Number(userCount.count) === 0) {
    const email = String(process.env.BOOTSTRAP_ADMIN_EMAIL || '').trim().toLowerCase();
    const password = String(process.env.BOOTSTRAP_ADMIN_PASSWORD || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 16 || Buffer.byteLength(password, 'utf8') > 72 || password.startsWith('replace-with-')) {
      throw new Error('On first launch, set BOOTSTRAP_ADMIN_EMAIL and a BOOTSTRAP_ADMIN_PASSWORD with 16+ characters and no more than 72 UTF-8 bytes.');
    }
    const passwordHash = await bcrypt.hash(password, 12);
    await pool.execute(
      `INSERT INTO users (id, email, password_hash, role)
       VALUES (UUID(), ?, ?, 'admin')`,
      [email, passwordHash]
    );
  }

  const [modelRows] = await pool.execute('SELECT id FROM model_state WHERE id = 1');
  if (modelRows.length === 0) {
    const { DEFAULT_WEIGHTS } = await import('@fraud/core');
    await pool.execute(
      'INSERT INTO model_state (id, weights_json, sample_count) VALUES (1, ?, 0)',
      [JSON.stringify(DEFAULT_WEIGHTS)]
    );
  }
}

export async function waitForDatabase() {
  let lastError;
  for (let attempt = 1; attempt <= 30; attempt += 1) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(attempt * 1000, 5000)));
    }
  }
  throw lastError;
}

