# Denkar — credit card fraud detection

A local-first transaction risk review app built with React, Express, Node.js, and MySQL. MySQL is used instead of MongoDB per the project setup choice.

The app can be hosted on a local machine or private network and can also be deployed behind HTTPS. It makes no hosted AI or runtime internet calls. The browser keeps an installable app shell, a local transaction cache, a local scoring model, and an outbox for work that cannot reach the API. When the API becomes reachable, queued transactions and analyst labels sync to MySQL.

## What is included

- Local logistic-regression risk scoring shared by the browser and API.
- Offline transaction scoring, review labels, and queued sync using IndexedDB.
- PWA shell caching so the app opens after it has been installed and loaded once.
- MySQL persistence for accounts, transactions, model weights, review outcomes, and audit events.
- Admin-created analyst accounts with mandatory password change on first sign-in.
- HttpOnly, SameSite session cookies, password hashing, login rate limiting, input validation, and security headers.
- Docker Compose configuration for MySQL, API, and a static Nginx frontend.
- Only an optional last four digit card reference is accepted. Full card numbers and CVVs are rejected by design.

## AI model

The initial model runs locally and uses seeded logistic-regression weights for amount, cross-border use, transaction time, category, recent attempt count, device familiarity, and card channel. Analyst labels are retained locally while offline and in MySQL after sync. Once at least two fraud and two legitimate examples are available, labeled examples train the logistic-regression weights on the local system.

The initial weights are a starting point, not a pretrained model or a validated production fraud detector. Load representative, labeled outcomes and measure false-positive and false-negative rates before using risk recommendations in payment authorization. `approve`, `review`, and `decline` are advisory labels in this app; no payment is processed or blocked.

There is no exchange-rate feed. Scored amounts must already be normalized to the configured `BASE_CURRENCY`; convert foreign-currency amounts upstream before submitting them.

## Run locally

Requirements: Node.js 24+, npm, and a reachable MySQL 8 database. If the machine has no package cache, install dependencies once from an npm registry or an approved internal mirror. After dependencies and the app shell are installed, inference and offline queueing do not need internet access.

1. Create a local `.env` from `.env.example`. Set unique MySQL and bootstrap admin passwords. Keep `.env` private.
2. Create the configured MySQL database and user, or use an existing local MySQL instance.
3. Install workspace dependencies with `npm install`.
4. Start API and web development servers with `npm run dev`.
5. Open `http://localhost:5173` and sign in with the bootstrap admin credentials.

The Vite development server does not register the service worker. Use the Docker Compose production build or a production web build served from localhost/HTTPS when checking offline shell caching.

For a production build, set `NODE_ENV=production`, use a random `JWT_SECRET` of at least 32 characters, set `PUBLIC_APP_ORIGIN` to the public HTTPS origin, and terminate TLS at a trusted reverse proxy. The local HTTP configuration in `.env.example` is for development only.

## Run with Docker Compose

1. Copy `.env.example` to `.env` and replace every placeholder password and secret.
2. For a local HTTP setup, keep `NODE_ENV=development` and `PUBLIC_APP_ORIGIN=http://localhost`. For an online HTTPS deployment, use `NODE_ENV=production`, set `PUBLIC_APP_ORIGIN` to the HTTPS site origin, set a strong `JWT_SECRET`, and place a TLS reverse proxy in front of the web container.
3. Build and start the services with `docker compose up --build -d`.
4. Open `http://localhost` (or the configured host/port) and sign in as the bootstrap admin.

The database is reachable only on the internal Compose network and persists in the `mysql_data` volume. The API creates the schema and the bootstrap admin on its first start. After the first account is created, bootstrap credentials are no longer required by the running app; rotate or remove them from deployment configuration.

For a fully disconnected installation, build or pull the Node, Nginx, and MySQL images and install npm dependencies before disconnecting. At runtime the app contacts only its own API and MySQL services.

## Put the code on GitHub and run it with MySQL

GitHub stores the source code, `apps/api/schema.sql`, and Docker Compose configuration. It does not host the running MySQL server or its data. The Compose setup creates MySQL on the deployment machine, applies the schema on first start, and stores database files in the persistent `mysql_data` volume. That volume stays on the server and is not uploaded by `git push`.

Create an empty GitHub repository (without generating a README), then run these commands from this project directory. `git init` here keeps this project separate from any Git repository in its parent directory:

```powershell
Set-Location E:\Codex_Project\credit_card_fraud_detection
git init
git add .
git status --short
git check-ignore -v .env
git commit -m "Initial Denkar fraud detection app"
git branch -M main
git remote add origin https://github.com/YOUR_GITHUB_NAME/REPOSITORY_NAME.git
git push -u origin main
```

Before the commit, confirm `.env` is ignored and does not appear in `git status`. The committed `.env.example` is only a template; never commit `.env`, database dumps, real transaction records, or production credentials. Authenticate to GitHub using Git Credential Manager or SSH; do not put an access token in the remote URL.

To run the pushed app on a server, install Docker Compose there, clone the repository, and create a server-only `.env` from `.env.example`. Set `NODE_ENV=production`, `PUBLIC_APP_ORIGIN` to the app's HTTPS address, and unique values for `MYSQL_ROOT_PASSWORD`, `MYSQL_PASSWORD`, `JWT_SECRET` (at least 32 random characters), `BOOTSTRAP_ADMIN_EMAIL`, and `BOOTSTRAP_ADMIN_PASSWORD` (at least 16 characters). Put a TLS reverse proxy in front of the web service, which listens on port 80 by default. Then run:

```sh
docker compose up --build -d
docker compose ps
```

Keep the server's `.env` outside GitHub and back up the server's MySQL volume securely. The MySQL service has no published host port; the API reaches it over Compose's private network. A hosted GitHub repository by itself does not make the local database available online. To share live data across devices, deploy this stack on a reachable server and use its HTTPS app URL.

## Offline behavior

Sign in and load the app at least once while the local service is reachable. The service worker then caches the static app shell. On that browser profile, transactions and review actions can be recorded and scored while the API is unavailable. They remain in browser IndexedDB and show as queued. Cached offline access expires eight hours after the last successful API check. The app syncs queued work when its local or hosted API is reachable again. A browser’s local queue is device-specific; it is not a shared offline database between disconnected devices.

## Configuration

| Variable | Purpose |
| --- | --- |
| `MYSQL_HOST`, `MYSQL_PORT` | MySQL address |
| `MYSQL_DATABASE`, `MYSQL_USER`, `MYSQL_PASSWORD` | Application database credentials |
| `MYSQL_ROOT_PASSWORD` | MySQL container initialization only |
| `MYSQL_SSL`, `MYSQL_SSL_CA` | MySQL TLS; use a trusted CA file for external production MySQL |
| `MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL` | Compose's private MySQL network only; keep disabled for remote databases |
| `JWT_SECRET` | Signs local sessions; use a random 32+ character value in production |
| `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD` | Creates the first administrator on an empty database |
| `APP_ORIGIN` | Allowed browser origin for the API |
| `PUBLIC_APP_ORIGIN` | Compose API origin setting, usually the public app URL |
| `TRUST_PROXY` | Number of trusted reverse-proxy hops for client IP and rate-limit handling |
| `HOME_COUNTRY` | Domestic country code used in risk features |
| `BASE_CURRENCY` | Currency used for scored transaction amounts; normalize other currencies before submitting |
| `WEB_PORT` | Host port for the web container |

The UI currently provides transaction scoring and review, a dashboard, local/remote sync status, and administrator account creation. MySQL stores a single organization’s shared workspace. To run multiple independent organizations, add tenant ownership and authorization to every transaction, model, and audit query before deployment.

