import { app } from './app.js';
import { config, validateConfig } from './config.js';
import { initializeDatabase, pool, waitForDatabase } from './db.js';

validateConfig();
await waitForDatabase();
await initializeDatabase();

const server = app.listen(config.port, '0.0.0.0', () => {
  console.log(`Fraud detection API listening on port ${config.port}`);
});

async function shutdown(signal) {
  console.log(`Received ${signal}; shutting down.`);
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

