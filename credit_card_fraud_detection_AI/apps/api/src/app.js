import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import bcrypt from 'bcryptjs';
import { rateLimit } from 'express-rate-limit';
import { pool } from './db.js';
import { config } from './config.js';
import { clearSession, issueSession, requireAuth } from './auth.js';
import { parseTransaction, transactionView } from './validation.js';
import { DEFAULT_WEIGHTS, predictFraud, trainLogisticRegression } from '@fraud/core';

export const app = express();

app.disable('x-powered-by');
app.set('trust proxy', config.trustProxyHops > 0 ? config.trustProxyHops : false);
app.use(helmet({ crossOriginResourcePolicy: { policy: 'same-site' } }));
app.use(express.json({ limit: '32kb', strict: true }));
app.use(cookieParser());
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers.origin && req.headers.origin !== config.appOrigin) {
    return res.status(403).json({ error: 'Request origin is not allowed.' });
  }
  if (req.headers.origin === config.appOrigin) {
    res.setHeader('Access-Control-Allow-Origin', config.appOrigin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    return res.sendStatus(204);
  }
  next();
});

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false });

async function withTransaction(work) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await work(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', storage: 'mysql' });
  } catch {
    res.status(503).json({ status: 'unavailable' });
  }
});

app.post('/api/auth/login', loginLimiter, async (req, res, next) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!email || !password || email.length > 254 || Buffer.byteLength(password, 'utf8') > 72) {
      return res.status(400).json({ error: 'Enter a valid email and password.' });
    }
    const [rows] = await pool.execute('SELECT id, email, password_hash AS passwordHash, role, must_change_password AS mustChangePassword FROM users WHERE email = ? LIMIT 1', [email]);
    const user = rows[0];
    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
      return res.status(401).json({ error: 'Email or password is incorrect.' });
    }
    issueSession(res, user);
    res.json({ user: { id: user.id, email: user.email, role: user.role, mustChangePassword: Boolean(user.mustChangePassword) } });
  } catch (error) {
    next(error);
  }
});

app.post('/api/auth/logout', (_req, res) => {
  clearSession(res);
  res.sendStatus(204);
});

app.get('/api/auth/me', requireAuth, (req, res) => res.json({ user: req.user }));

app.patch('/api/auth/password', requireAuth, async (req, res, next) => {
  const currentPassword = String(req.body?.currentPassword || '');
  const newPassword = String(req.body?.newPassword || '');
  if (newPassword.length < 16 || Buffer.byteLength(newPassword, 'utf8') > 72) {
    return res.status(422).json({ error: 'New password must be at least 16 characters and no more than 72 UTF-8 bytes.' });
  }
  try {
    const [rows] = await pool.execute('SELECT password_hash AS passwordHash FROM users WHERE id = ? LIMIT 1', [req.user.id]);
    if (!rows[0] || !(await bcrypt.compare(currentPassword, rows[0].passwordHash))) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }
    const hash = await bcrypt.hash(newPassword, 12);
    await withTransaction(async (connection) => {
      await connection.execute('UPDATE users SET password_hash = ?, must_change_password = FALSE WHERE id = ?', [hash, req.user.id]);
      await connection.execute(
        'INSERT INTO audit_events (actor_id, action, details) VALUES (?, ?, ?)',
        [req.user.id, 'user.password_changed', JSON.stringify({})]
      );
    });
    const user = { ...req.user, mustChangePassword: false };
    issueSession(res, user);
    res.json({ user });
  } catch (error) {
    next(error);
  }
});

function requireAdmin(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Administrator access is required.' });
  next();
}

app.get('/api/users', requireAuth, requireAdmin, async (_req, res, next) => {
  try {
    const [users] = await pool.execute('SELECT id, email, role, created_at AS createdAt FROM users ORDER BY created_at');
    res.json({ users });
  } catch (error) {
    next(error);
  }
});

app.post('/api/users', requireAuth, requireAdmin, async (req, res, next) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.temporaryPassword || '');
  const role = String(req.body?.role || 'analyst');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || password.length < 16 || Buffer.byteLength(password, 'utf8') > 72 || !['admin', 'analyst'].includes(role)) {
    return res.status(422).json({ error: 'Provide a valid email, a temporary password of 16+ characters and at most 72 UTF-8 bytes, and a supported role.' });
  }
  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const user = await withTransaction(async (connection) => {
      await connection.execute(
        'INSERT INTO users (id, email, password_hash, role, must_change_password) VALUES (UUID(), ?, ?, ?, TRUE)',
        [email, passwordHash, role]
      );
      await connection.execute(
        'INSERT INTO audit_events (actor_id, action, details) VALUES (?, ?, ?)',
        [req.user.id, 'user.created', JSON.stringify({ email, role })]
      );
      const [rows] = await connection.execute('SELECT id, email, role, created_at AS createdAt FROM users WHERE email = ?', [email]);
      return rows[0];
    });
    res.status(201).json({ user });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'An account with this email already exists.' });
    next(error);
  }
});

app.get('/api/model', requireAuth, async (_req, res, next) => {
  try {
    const [rows] = await pool.execute('SELECT weights_json AS weightsJson, sample_count AS sampleCount, trained_at AS trainedAt FROM model_state WHERE id = 1');
    const row = rows[0];
    if (!row) return res.json({ weights: DEFAULT_WEIGHTS, sampleCount: 0, trainedAt: null, homeCountry: config.homeCountry, baseCurrency: config.baseCurrency });
    const weights = typeof row.weightsJson === 'string' ? JSON.parse(row.weightsJson) : row.weightsJson;
  res.json({ weights, sampleCount: Number(row.sampleCount), trainedAt: row.trainedAt, homeCountry: config.homeCountry, baseCurrency: config.baseCurrency });
  } catch (error) {
    next(error);
  }
});

app.get('/api/dashboard', requireAuth, async (_req, res, next) => {
  try {
    const [[summary]] = await pool.execute(
      `SELECT COUNT(*) AS total,
        SUM(created_at >= UTC_TIMESTAMP() - INTERVAL 24 HOUR) AS last24h,
        SUM(decision = 'review' AND review_label IS NULL) AS needsReview,
        SUM(review_label = 1) AS confirmedFraud,
        AVG(risk_score) AS averageRisk
       FROM transactions`
    );
    const [countryRows] = await pool.execute(
      `SELECT country, COUNT(*) AS transactions,
        SUM(review_label = 1) AS confirmedFraud,
        SUM(review_label IS NULL AND decision IN ('review', 'decline')) AS openFlags,
        SUM(review_label = 1) + SUM(review_label IS NULL AND decision IN ('review', 'decline')) AS flaggedCount,
        AVG(CASE WHEN review_label = 1 OR (review_label IS NULL AND decision IN ('review', 'decline')) THEN risk_score END) AS averageRisk
       FROM transactions GROUP BY country
       HAVING SUM(review_label = 1) > 0 OR SUM(review_label IS NULL AND decision IN ('review', 'decline')) > 0
       ORDER BY confirmedFraud DESC, openFlags DESC, averageRisk DESC LIMIT 8`
    );
    const [categoryRows] = await pool.execute(
      `SELECT category, COUNT(*) AS transactions,
        SUM(review_label = 1) AS confirmedFraud,
        SUM(review_label IS NULL AND decision IN ('review', 'decline')) AS openFlags,
        SUM(review_label = 1) + SUM(review_label IS NULL AND decision IN ('review', 'decline')) AS flaggedCount,
        AVG(CASE WHEN review_label = 1 OR (review_label IS NULL AND decision IN ('review', 'decline')) THEN risk_score END) AS averageRisk
       FROM transactions GROUP BY category
       HAVING SUM(review_label = 1) > 0 OR SUM(review_label IS NULL AND decision IN ('review', 'decline')) > 0
       ORDER BY confirmedFraud DESC, openFlags DESC, averageRisk DESC LIMIT 8`
    );
    const mapHotspots = (rows, field) => rows.map((row) => ({
      label: row[field],
      transactions: Number(row.transactions || 0),
      confirmedFraud: Number(row.confirmedFraud || 0),
      openFlags: Number(row.openFlags || 0),
      flaggedCount: Number(row.flaggedCount || 0),
      averageRisk: Math.round(Number(row.averageRisk || 0))
    }));
    res.json({
      total: Number(summary.total || 0),
      last24h: Number(summary.last24h || 0),
      needsReview: Number(summary.needsReview || 0),
      confirmedFraud: Number(summary.confirmedFraud || 0),
      averageRisk: Math.round(Number(summary.averageRisk || 0)),
      countryHotspots: mapHotspots(countryRows, 'country'),
      categoryHotspots: mapHotspots(categoryRows, 'category')
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/transactions', requireAuth, async (req, res, next) => {
  try {
    const limit = Math.max(1, Math.min(250, Number(req.query.limit) || 100));
    const offset = Math.max(0, Math.min(1000000, Number(req.query.offset) || 0));
    const reviewOnly = req.query.review === 'true';
    const [rows] = await pool.execute(
      `SELECT id, merchant, category, amount, currency, country, card_last4 AS cardLast4,
        channel, device_known AS deviceKnown, prior_attempts AS priorAttemptsLastHour,
        transaction_time AS transactionTime, feature_json AS featureJson, probability,
        risk_score AS riskScore, decision, review_label AS reviewLabel,
        review_note AS reviewNote, reviewed_at AS reviewedAt
       FROM transactions ${reviewOnly ? "WHERE decision = 'review' OR review_label IS NOT NULL" : ''}
       ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      [limit, offset]
    );
    res.json({ transactions: rows.map(transactionView), nextOffset: rows.length === limit ? offset + rows.length : null });
  } catch (error) {
    next(error);
  }
});

app.post('/api/transactions', requireAuth, async (req, res, next) => {
  const parsed = parseTransaction(req.body, config.homeCountry, config.baseCurrency);
  if (parsed.errors) return res.status(422).json({ error: parsed.errors.join(' ') });
  const input = parsed.value;
  try {
    const [existingRows] = await pool.execute('SELECT id, created_by AS createdBy FROM transactions WHERE id = ? LIMIT 1', [input.id]);
    if (existingRows.length) {
      if (existingRows[0].createdBy !== req.user.id) return res.status(409).json({ error: 'Transaction ID already exists.' });
      const [rows] = await pool.execute(
        `SELECT id, merchant, category, amount, currency, country, card_last4 AS cardLast4,
          channel, device_known AS deviceKnown, prior_attempts AS priorAttemptsLastHour,
          transaction_time AS transactionTime, feature_json AS featureJson, probability,
          risk_score AS riskScore, decision, review_label AS reviewLabel,
          review_note AS reviewNote, reviewed_at AS reviewedAt FROM transactions WHERE id = ?`,
        [input.id]
      );
      return res.status(200).json({ transaction: transactionView(rows[0]), duplicate: true });
    }

    const [modelRows] = await pool.execute('SELECT weights_json AS weightsJson FROM model_state WHERE id = 1');
    const weights = modelRows[0]
      ? typeof modelRows[0].weightsJson === 'string' ? JSON.parse(modelRows[0].weightsJson) : modelRows[0].weightsJson
      : DEFAULT_WEIGHTS;
    const prediction = predictFraud({ ...input, homeCountry: config.homeCountry }, weights);
    await withTransaction(async (connection) => {
      await connection.execute(
        `INSERT INTO transactions
          (id, created_by, merchant, category, amount, currency, country, card_last4, channel,
           device_known, prior_attempts, transaction_time, feature_json, probability, risk_score, decision)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [input.id, req.user.id, input.merchant, input.category, input.amount, input.currency,
          input.country, input.cardLast4, input.channel, input.deviceKnown, input.priorAttemptsLastHour,
          input.transactionTime, JSON.stringify(prediction.features), prediction.probability,
          prediction.riskScore, prediction.decision]
      );
      await connection.execute(
        'INSERT INTO audit_events (actor_id, action, transaction_id, details) VALUES (?, ?, ?, ?)',
        [req.user.id, 'transaction.scored', input.id, JSON.stringify({ decision: prediction.decision, riskScore: prediction.riskScore })]
      );
    });
    res.status(201).json({ transaction: transactionView({ ...input, ...prediction, featureJson: prediction.features, reviewLabel: null, reviewNote: null, reviewedAt: null }) });
  } catch (error) {
    next(error);
  }
});

app.patch('/api/transactions/:id/review', requireAuth, async (req, res, next) => {
  const isFraud = req.body?.isFraud;
  const note = req.body?.note == null ? null : String(req.body.note).trim();
  if (typeof isFraud !== 'boolean' || (note && note.length > 500)) {
    return res.status(422).json({ error: 'Choose whether this transaction is fraud and keep notes under 500 characters.' });
  }
  try {
    const result = await withTransaction(async (connection) => {
      const [update] = await connection.execute(
        `UPDATE transactions SET review_label = ?, review_note = ?, reviewed_by = ?, reviewed_at = UTC_TIMESTAMP(3)
         WHERE id = ?`,
        [Number(isFraud), note, req.user.id, req.params.id]
      );
      if (update.affectedRows === 0) {
        const [exists] = await connection.execute('SELECT id FROM transactions WHERE id = ?', [req.params.id]);
        if (!exists.length) return { notFound: true };
      }

      await connection.execute(
        'INSERT INTO audit_events (actor_id, action, transaction_id, details) VALUES (?, ?, ?, ?)',
        [req.user.id, 'transaction.reviewed', req.params.id, JSON.stringify({ isFraud, note })]
      );

      await connection.execute('SELECT id FROM model_state WHERE id = 1 FOR UPDATE');
      const [examples] = await connection.execute(
        `SELECT feature_json AS features, review_label AS label FROM transactions
         WHERE review_label IS NOT NULL ORDER BY reviewed_at DESC LIMIT 5000`
      );
      const trained = trainLogisticRegression(examples.map((row) => ({
        features: typeof row.features === 'string' ? JSON.parse(row.features) : row.features,
        label: Number(row.label)
      })), DEFAULT_WEIGHTS);
      if (trained.trained) {
        await connection.execute(
          'UPDATE model_state SET weights_json = ?, sample_count = ?, trained_at = UTC_TIMESTAMP(3) WHERE id = 1',
          [JSON.stringify(trained.weights), trained.sampleCount]
        );
      } else {
        await connection.execute('UPDATE model_state SET sample_count = ? WHERE id = 1', [trained.sampleCount]);
      }

      const [rows] = await connection.execute(
        `SELECT id, merchant, category, amount, currency, country, card_last4 AS cardLast4,
          channel, device_known AS deviceKnown, prior_attempts AS priorAttemptsLastHour,
          transaction_time AS transactionTime, feature_json AS featureJson, probability,
          risk_score AS riskScore, decision, review_label AS reviewLabel,
          review_note AS reviewNote, reviewed_at AS reviewedAt FROM transactions WHERE id = ?`,
        [req.params.id]
      );
      return { transaction: transactionView(rows[0]), trained: trained.trained, sampleCount: trained.sampleCount };
    });
    if (result.notFound) return res.status(404).json({ error: 'Transaction not found.' });
    res.json({ transaction: result.transaction, modelUpdated: result.trained, sampleCount: result.sampleCount });
  } catch (error) {
    next(error);
  }
});

app.use((error, _req, res, _next) => {
  // Avoid returning database, credential, or request-body details to clients.
  console.error('API request failed:', error?.code || error?.name || 'unknown error');
  if (res.headersSent) return;
  res.status(500).json({ error: 'The request could not be completed.' });
});

