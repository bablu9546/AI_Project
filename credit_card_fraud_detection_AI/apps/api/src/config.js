import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';

dotenv.config({ path: fileURLToPath(new URL('../../../.env', import.meta.url)) });

const isProduction = process.env.NODE_ENV === 'production';

export const config = {
  isProduction,
  port: Number(process.env.PORT || 3001),
  appOrigin: process.env.APP_ORIGIN || 'http://localhost:5173',
  homeCountry: String(process.env.HOME_COUNTRY || 'IN').toUpperCase(),
  baseCurrency: String(process.env.BASE_CURRENCY || 'INR').toUpperCase(),
  trustProxyHops: Number(process.env.TRUST_PROXY || 0),
  mysqlSsl: process.env.MYSQL_SSL === 'true',
  mysqlSslCaPath: process.env.MYSQL_SSL_CA || '',
  mysqlAllowPublicKeyRetrieval: process.env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL === 'true',
  jwtSecret: process.env.JWT_SECRET || 'local-development-secret-change-this-before-deploying',
  cookieName: 'fraud_session',
  db: {
    host: process.env.MYSQL_HOST || '127.0.0.1',
    port: Number(process.env.MYSQL_PORT || 3306),
    database: process.env.MYSQL_DATABASE || 'fraud_detection',
    user: process.env.MYSQL_USER || 'fraud_app',
    password: process.env.MYSQL_PASSWORD || ''
  }
};

export function validateConfig() {
  if (!/^[A-Z]{2}$/.test(config.homeCountry)) {
    throw new Error('HOME_COUNTRY must be a two-letter country code.');
  }
  if (!/^[A-Z]{3}$/.test(config.baseCurrency)) {
    throw new Error('BASE_CURRENCY must be a three-letter currency code.');
  }
  if (!Number.isInteger(config.trustProxyHops) || config.trustProxyHops < 0 || config.trustProxyHops > 5) {
    throw new Error('TRUST_PROXY must be an integer from 0 to 5.');
  }
  if (config.isProduction && config.jwtSecret.length < 32) {
    throw new Error('Set JWT_SECRET to a random value with at least 32 characters in production.');
  }
  if (config.isProduction && (!config.appOrigin.startsWith('https://') || config.jwtSecret.startsWith('replace-with-') || config.db.password.startsWith('replace-with-'))) {
    throw new Error('Production requires an HTTPS APP_ORIGIN and changed secret/password values.');
  }
  if (config.isProduction && !config.mysqlSslCaPath && !(config.db.host === 'database' && config.mysqlAllowPublicKeyRetrieval)) {
    throw new Error('Production MySQL connections need MYSQL_SSL_CA, or explicit public-key retrieval on the private Compose database network.');
  }
  if (config.isProduction && config.mysqlAllowPublicKeyRetrieval && config.db.host !== 'database') {
    throw new Error('MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL is allowed only for the private Compose database hostname.');
  }
  if (!config.db.password) {
    throw new Error('Set MYSQL_PASSWORD before starting the API.');
  }
}

