import { randomUUID } from 'node:crypto';

const allowedCategories = new Set(['retail', 'travel', 'food', 'fuel', 'digital', 'crypto', 'gift_cards', 'gambling', 'money_transfer', 'other']);
const allowedChannels = new Set(['in_person', 'ecommerce', 'keyed']);
const countryPattern = /^[A-Z]{2}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function parseTransaction(body = {}, homeCountry = 'IN', baseCurrency = 'INR') {
  const errors = [];
  const amount = Number(body.amount);
  const merchant = String(body.merchant || '').trim();
  const category = String(body.category || '').toLowerCase();
  const currency = String(body.currency || baseCurrency).toUpperCase();
  const country = String(body.country || homeCountry).toUpperCase();
  const channel = String(body.channel || 'ecommerce');
  const cardLast4 = body.cardLast4 ? String(body.cardLast4) : null;
  const transactionTime = body.transactionTime ? new Date(body.transactionTime) : new Date();
  const priorAttemptsLastHour = Number(body.priorAttemptsLastHour || 0);
  const deviceKnown = body.deviceKnown !== false && body.deviceKnown !== 'false';
  const id = body.id ? String(body.id) : randomUUID();

  const forbiddenCardFields = new Set(['cardnumber', 'card_number', 'pan', 'primaryaccountnumber', 'primary_account_number', 'cvv', 'cvv2', 'cvc', 'securitycode', 'security_code']);
  if (Object.keys(body).some((field) => forbiddenCardFields.has(field.toLowerCase()))) errors.push('Full card numbers and security codes are not accepted. Use a payment token or last four digits only.');
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) errors.push('Amount must be greater than zero and at most 100,000,000.');
  if (!merchant || merchant.length > 120) errors.push('Merchant name is required and must be at most 120 characters.');
  if (!allowedCategories.has(category)) errors.push('Choose a supported transaction category.');
  if (currency !== baseCurrency) errors.push(`Transaction amounts must be normalized to ${baseCurrency} before scoring.`);
  if (!countryPattern.test(country)) errors.push('Country must be a two-letter code.');
  if (!allowedChannels.has(channel)) errors.push('Choose a supported transaction channel.');
  if (body.deviceKnown !== undefined && ![true, false, 'true', 'false'].includes(body.deviceKnown)) errors.push('Device familiarity must be true or false.');
  if (cardLast4 !== null && !/^\d{4}$/.test(cardLast4)) errors.push('Card reference may contain only the last four digits.');
  if (!Number.isInteger(priorAttemptsLastHour) || priorAttemptsLastHour < 0 || priorAttemptsLastHour > 20) errors.push('Recent attempts must be an integer from 0 to 20.');
  if (Number.isNaN(transactionTime.getTime()) || transactionTime.getUTCFullYear() < 2000 || transactionTime > new Date(Date.now() + 5 * 60 * 1000)) errors.push('Transaction time is invalid or outside the supported range.');
  if (!uuidPattern.test(id)) errors.push('Transaction ID must be a UUID.');

  if (errors.length) return { errors };
  return {
    value: {
      id,
      merchant,
      category,
      amount: Math.round(amount * 100) / 100,
      currency,
      country,
      cardLast4,
      channel,
      deviceKnown,
      priorAttemptsLastHour,
      transactionTime
    }
  };
}

export function transactionView(row) {
  if (!row) return null;
  const features = typeof row.featureJson === 'string' ? JSON.parse(row.featureJson) : row.featureJson;
  return {
    id: row.id,
    merchant: row.merchant,
    category: row.category,
    amount: Number(row.amount),
    currency: row.currency,
    country: row.country,
    cardLast4: row.cardLast4,
    channel: row.channel,
    deviceKnown: Boolean(row.deviceKnown),
    priorAttemptsLastHour: Number(row.priorAttemptsLastHour),
    transactionTime: row.transactionTime,
    riskScore: Number(row.riskScore),
    probability: Number(row.probability),
    decision: row.decision,
    reviewLabel: row.reviewLabel === null || row.reviewLabel === undefined ? null : Boolean(row.reviewLabel),
    reviewNote: row.reviewNote,
    reviewedAt: row.reviewedAt,
    pendingSync: false,
    pendingReview: false,
    features
  };
}

