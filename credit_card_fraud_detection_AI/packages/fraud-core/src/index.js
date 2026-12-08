export const FEATURE_NAMES = [
  'bias',
  'amountLog',
  'crossBorder',
  'nightTime',
  'highRiskCategory',
  'velocity',
  'newDevice',
  'cardNotPresent'
];

export const DEFAULT_WEIGHTS = Object.freeze({
  bias: -3.15,
  amountLog: 1.45,
  crossBorder: 1.2,
  nightTime: 0.65,
  highRiskCategory: 1.25,
  velocity: 0.8,
  newDevice: 0.9,
  cardNotPresent: 0.55
});

export const DEFAULT_REVIEW_THRESHOLD = 0.35;
export const DEFAULT_DECLINE_THRESHOLD = 0.8;

const HIGH_RISK_CATEGORIES = new Set(['crypto', 'gift_cards', 'gambling', 'money_transfer']);

export function extractFeatures(transaction) {
  const amount = Math.max(0, Number(transaction.amount) || 0);
  const hour = new Date(transaction.transactionTime || Date.now()).getUTCHours();
  const homeCountry = String(transaction.homeCountry || 'IN').toUpperCase();
  const country = String(transaction.country || homeCountry).toUpperCase();
  const attempts = Math.max(0, Math.min(20, Number(transaction.priorAttemptsLastHour) || 0));

  return {
    bias: 1,
    amountLog: Math.min(1.5, Math.log1p(amount) / 8),
    crossBorder: Number(country !== homeCountry),
    nightTime: Number(hour < 5 || hour >= 23),
    highRiskCategory: Number(HIGH_RISK_CATEGORIES.has(String(transaction.category || '').toLowerCase())),
    velocity: Math.min(1, attempts / 5),
    newDevice: Number(transaction.deviceKnown === false || transaction.deviceKnown === 'false'),
    cardNotPresent: Number(transaction.channel === 'ecommerce' || transaction.channel === 'keyed')
  };
}

export function sigmoid(value) {
  if (value >= 0) {
    const z = Math.exp(-Math.min(value, 40));
    return 1 / (1 + z);
  }
  const z = Math.exp(Math.max(value, -40));
  return z / (1 + z);
}

export function predictFraud(transaction, weights = DEFAULT_WEIGHTS) {
  const features = extractFeatures(transaction);
  const logit = FEATURE_NAMES.reduce((total, name) => total + features[name] * (Number(weights[name]) || 0), 0);
  const probability = sigmoid(logit);
  const riskScore = Math.round(probability * 100);
  const decision = probability >= DEFAULT_DECLINE_THRESHOLD
    ? 'decline'
    : probability >= DEFAULT_REVIEW_THRESHOLD
      ? 'review'
      : 'approve';

  return { probability, riskScore, decision, features };
}

export function trainLogisticRegression(examples, initialWeights = DEFAULT_WEIGHTS) {
  const usable = examples.filter((example) => example && example.features && (example.label === 0 || example.label === 1));
  const positives = usable.filter((example) => example.label === 1).length;
  const negatives = usable.length - positives;
  if (positives < 2 || negatives < 2) {
    return { weights: { ...initialWeights }, sampleCount: usable.length, trained: false };
  }

  const weights = Object.fromEntries(FEATURE_NAMES.map((name) => [name, Number(initialWeights[name]) || 0]));
  const prior = { ...weights };
  const positiveWeight = usable.length / (2 * positives);
  const negativeWeight = usable.length / (2 * negatives);
  const learningRate = 0.08;
  const regularization = 0.025;

  for (let epoch = 0; epoch < 180; epoch += 1) {
    const gradient = Object.fromEntries(FEATURE_NAMES.map((name) => [name, 0]));
    for (const example of usable) {
      const probability = sigmoid(FEATURE_NAMES.reduce((sum, name) => sum + (Number(example.features[name]) || 0) * weights[name], 0));
      const classWeight = example.label === 1 ? positiveWeight : negativeWeight;
      const error = (probability - example.label) * classWeight;
      for (const name of FEATURE_NAMES) gradient[name] += error * (Number(example.features[name]) || 0);
    }
    for (const name of FEATURE_NAMES) {
      const step = (gradient[name] / usable.length) + regularization * (weights[name] - prior[name]);
      weights[name] = Math.max(-8, Math.min(8, weights[name] - learningRate * step));
    }
  }

  return { weights, sampleCount: usable.length, trained: true };
}

