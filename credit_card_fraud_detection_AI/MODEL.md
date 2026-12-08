# Local fraud model

`packages/fraud-core/src/index.js` contains the feature extraction, logistic prediction, and training code used by both the web app and API.

## Inputs

- Log-scaled transaction amount
- Amounts supplied in one configured base currency
- Whether the country differs from the configured home country
- UTC transaction hour
- Higher-risk merchant category
- Recent attempt count
- Whether the device is new
- Whether the card is not present

The model returns a probability, a 0–100 score, and an advisory decision. Default review and high-risk cutoffs are 0.35 and 0.80. These defaults are product behavior, not calibrated issuer thresholds.

## Learning

An analyst sets a transaction outcome to fraud or legitimate. The feature vector captured at scoring time and the label form a training example. The model waits for at least two examples from each class, then refits with class-balanced batch gradient descent and L2 regularization toward the seeded starting weights. Training uses only local JavaScript; the API persists the current weights in MySQL.

Offline reviews are trained against the browser’s locally available labeled examples. After sync, the API trains against up to 5,000 most recently labeled records. When connected, the browser refreshes its model from the API.

## Operational limits

The default coefficients are seeded values, not weights fitted on a verified card-fraud corpus. This model has no historical cardholder baseline, merchant reputation service, device fingerprinting, network graph, chargeback feed, probability calibration, or drift monitoring. Use representative labeled data and an independent evaluation process before relying on its scores.

