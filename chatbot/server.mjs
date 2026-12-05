import { createServer } from 'node:http';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PUBLIC_DIR = resolve(ROOT, 'public');
const PORT = Number.parseInt(process.env.PORT || '3000', 10);
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const HOST = process.env.HOST || (IS_PRODUCTION ? '0.0.0.0' : '127.0.0.1');
const MODEL = process.env.OLLAMA_MODEL || 'qwen3:4b';
const OLLAMA_BASE_URL = (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const CHAT_PASSWORD = process.env.CHAT_PASSWORD;
const SESSION_SECRET = process.env.CHAT_SESSION_SECRET;
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;
const MAX_REQUEST_BYTES = 320 * 1024;
const MAX_MESSAGE_CHARS = 6000;
const MAX_CONTEXT_MESSAGES = 12;
const MIME_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

if (!Number.isSafeInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error('PORT must be a valid port number.');
}
let ollamaUrl;
try {
  ollamaUrl = new URL(OLLAMA_BASE_URL);
} catch {
  throw new Error('OLLAMA_BASE_URL must be a valid HTTP or HTTPS URL.');
}
if (!['http:', 'https:'].includes(ollamaUrl.protocol) || ollamaUrl.username || ollamaUrl.password || ollamaUrl.search || ollamaUrl.hash || (ollamaUrl.pathname !== '/' && ollamaUrl.pathname !== '')) {
  throw new Error('OLLAMA_BASE_URL must contain only an HTTP(S) origin, without credentials, path, query, or fragment.');
}
if (IS_PRODUCTION && (!CHAT_PASSWORD || !SESSION_SECRET || SESSION_SECRET.length < 32)) {
  throw new Error('Production requires CHAT_PASSWORD and a CHAT_SESSION_SECRET of at least 32 characters.');
}

const rateLimits = new Map();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function logRequest(requestId, method, pathname, status, startedAt) {
  const record = {
    level: status >= 500 ? 'error' : 'info',
    requestId,
    method,
    path: pathname,
    status,
    durationMs: Date.now() - startedAt,
  };
  console.log(JSON.stringify(record));
}

function getClientIp(request) {
  if (process.env.TRUST_PROXY === 'true') {
    const forwarded = request.headers['x-forwarded-for'];
    if (typeof forwarded === 'string') {
      const first = forwarded.split(',')[0].trim();
      if (first && first.length < 80) return first;
    }
  }
  return request.socket.remoteAddress || 'unknown';
}

function checkRateLimit(key, limit, windowMs) {
  const now = Date.now();
  const bucket = rateLimits.get(key);
  if (!bucket || bucket.resetAt <= now) {
    rateLimits.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  bucket.count += 1;
  return bucket.count <= limit;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of rateLimits) {
    if (bucket.resetAt <= now) rateLimits.delete(key);
  }
}, 60_000).unref();

function signSession(payload) {
  return createHmac('sha256', SESSION_SECRET || 'development-only-session-secret')
    .update(payload)
    .digest('base64url');
}

function safeEqual(left, right) {
  const leftHash = createHash('sha256').update(String(left)).digest();
  const rightHash = createHash('sha256').update(String(right)).digest();
  return timingSafeEqual(leftHash, rightHash);
}

function hasValidSession(request) {
  if (!CHAT_PASSWORD) return true;
  const cookieHeader = request.headers.cookie || '';
  const cookie = cookieHeader.split(';').map((part) => part.trim())
    .find((part) => part.startsWith('denkar_session='));
  if (!cookie) return false;
  let token;
  try {
    token = decodeURIComponent(cookie.slice('denkar_session='.length));
  } catch {
    return false;
  }
  const dot = token.lastIndexOf('.');
  if (dot < 1) return false;
  const encodedPayload = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  if (!safeEqual(signSession(encodedPayload), signature)) return false;
  try {
    const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    return Number.isInteger(payload.exp) && payload.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

function setSessionCookie(response) {
  const payload = Buffer.from(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
    nonce: randomUUID(),
  })).toString('base64url');
  const token = `${payload}.${signSession(payload)}`;
  const secure = IS_PRODUCTION ? '; Secure' : '';
  response.setHeader('Set-Cookie', `denkar_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_SECONDS}${secure}`);
}

function clearSessionCookie(response) {
  const secure = IS_PRODUCTION ? '; Secure' : '';
  response.setHeader('Set-Cookie', `denkar_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`);
}

function assertSameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return;
  try {
    const parsed = new URL(origin);
    if (parsed.host !== request.headers.host) throw new HttpError(403, 'Request origin is not allowed.');
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(403, 'Request origin is not allowed.');
  }
}

async function readJson(request, maxBytes = MAX_REQUEST_BYTES) {
  const contentType = request.headers['content-type'] || '';
  if (!contentType.toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, 'Send this request as JSON.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, 'This request is too large.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'The request body is not valid JSON.');
  }
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  response.end(body);
}

function validateMessages(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.messages)) {
    throw new HttpError(400, 'Send a messages array.');
  }
  if (value.messages.length < 1 || value.messages.length > MAX_CONTEXT_MESSAGES) {
    throw new HttpError(400, `Include between 1 and ${MAX_CONTEXT_MESSAGES} recent messages.`);
  }
  return value.messages.map((message) => {
    if (!message || !['user', 'assistant'].includes(message.role) ||
        typeof message.content !== 'string' || message.content.trim().length === 0 ||
        message.content.length > MAX_MESSAGE_CHARS) {
      throw new HttpError(400, 'One of the messages is invalid or too long.');
    }
    return { role: message.role, content: message.content.trim() };
  });
}

async function createAnswer(messages, clientSignal) {
  let upstream;
  const timeoutSignal = AbortSignal.timeout(120_000);
  try {
    upstream = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: 'system', content: 'You are Denkar, a thoughtful and capable assistant. Be clear, accurate, and concise. If you are unsure, say so. Format code and lists so they are easy to read.' },
          ...messages,
        ],
        stream: false,
        options: { num_predict: 1200 },
      }),
      signal: AbortSignal.any([clientSignal, timeoutSignal]),
    });
  } catch (error) {
    if (clientSignal.aborted) throw new HttpError(499, 'The request was cancelled.');
    if (timeoutSignal.aborted || error.name === 'TimeoutError') {
      throw new HttpError(504, 'The local model took too long to respond. Please try again.');
    }
    throw new HttpError(503, 'Could not reach Ollama. Start the local Ollama service and try again.');
  }

  if (!upstream.ok) {
    if (upstream.status === 404) {
      throw new HttpError(503, `Model “${MODEL}” is not installed. Run “ollama pull ${MODEL}” and try again.`);
    }
    throw new HttpError(upstream.status === 429 ? 429 : 503,
      upstream.status === 429 ? 'Ollama is busy. Please wait a moment and try again.' : 'Ollama could not complete that request. Please try again.');
  }

  let result;
  try {
    result = await upstream.json();
  } catch {
    throw new HttpError(502, 'Ollama returned an unreadable response. Please try again.');
  }
  const text = typeof result.message?.content === 'string' ? result.message.content.trim() : '';
  if (!text) throw new HttpError(502, 'Ollama returned an empty response. Please try again.');
  return { text };
}

async function getOllamaStatus() {
  try {
    const response = await fetch(`${OLLAMA_BASE_URL}/api/tags`, { signal: AbortSignal.timeout(2500) });
    if (!response.ok) return { online: false, modelAvailable: false };
    const result = await response.json();
    const installed = Array.isArray(result.models) ? result.models.map((item) => item.name || item.model).filter(Boolean) : [];
    const modelAvailable = installed.includes(MODEL) || (!MODEL.includes(':') && installed.includes(`${MODEL}:latest`));
    return { online: true, modelAvailable };
  } catch {
    return { online: false, modelAvailable: false };
  }
}

async function serveStatic(response, filename) {
  let filePath = resolve(PUBLIC_DIR, filename);
  if (!filePath.startsWith(`${PUBLIC_DIR}${sep}`)) throw new HttpError(404, 'Not found.');
  let data;
  try {
    data = await readFile(filePath);
  } catch {
    throw new HttpError(404, 'Not found.');
  }
  response.writeHead(200, {
    'Content-Type': MIME_TYPES[extname(filePath)] || 'application/octet-stream',
    'Cache-Control': IS_PRODUCTION && extname(filePath) !== '.html' ? 'public, max-age=3600' : 'no-store',
    'Content-Length': data.length,
  });
  response.end(data);
}

async function handleRequest(request, response) {
  const startedAt = Date.now();
  const requestId = randomUUID();
  let status = 500;
  let pathname = '/';
  const clientAbortController = new AbortController();
  request.once('aborted', () => clientAbortController.abort());
  response.once('close', () => {
    if (!response.writableEnded) clientAbortController.abort();
  });
  response.setHeader('X-Request-Id', requestId);
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  if (IS_PRODUCTION) response.setHeader('Strict-Transport-Security', 'max-age=31536000');
  response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");

  try {
    const url = new URL(request.url, 'http://localhost');
    pathname = decodeURIComponent(url.pathname);

    if (pathname === '/healthz' && request.method === 'GET') {
      sendJson(response, 200, { status: 'ok' });
      status = 200;
      return;
    }

    if (pathname === '/api/session' && request.method === 'GET') {
      const authenticated = hasValidSession(request);
      sendJson(response, 200, { authenticated, authRequired: Boolean(CHAT_PASSWORD) });
      status = 200;
      return;
    }

    if (pathname === '/api/login' && request.method === 'POST') {
      assertSameOrigin(request);
      const ip = getClientIp(request);
      if (!checkRateLimit(`login:${ip}`, 8, 15 * 60_000)) {
        throw new HttpError(429, 'Too many sign-in attempts. Please wait and try again.');
      }
      const body = await readJson(request, 2048);
      const password = typeof body.password === 'string' ? body.password : '';
      if (!CHAT_PASSWORD || !safeEqual(password, CHAT_PASSWORD)) {
        throw new HttpError(401, 'That password didn’t match. Try again.');
      }
      setSessionCookie(response);
      sendJson(response, 200, { authenticated: true });
      status = 200;
      return;
    }

    if (pathname === '/api/logout' && request.method === 'POST') {
      assertSameOrigin(request);
      clearSessionCookie(response);
      sendJson(response, 200, { authenticated: false });
      status = 200;
      return;
    }

    if (pathname === '/login.html' && hasValidSession(request)) {
      response.writeHead(303, { Location: '/', 'Cache-Control': 'no-store' });
      response.end();
      status = 303;
      return;
    }

    if (['/login.css', '/login.js', '/favicon.svg'].includes(pathname)) {
      await serveStatic(response, pathname.slice(1));
      status = 200;
      return;
    }

    const isApi = pathname.startsWith('/api/');
    const authenticated = hasValidSession(request);
    if (!authenticated) {
      if (isApi) throw new HttpError(401, 'Sign in to continue.');
      await serveStatic(response, 'login.html');
      status = 200;
      return;
    }

    if (pathname === '/api/config' && request.method === 'GET') {
      const ollamaStatus = await getOllamaStatus();
      sendJson(response, 200, { model: MODEL, provider: 'Ollama', ...ollamaStatus });
      status = 200;
      return;
    }

    if (pathname === '/api/chat' && request.method === 'POST') {
      assertSameOrigin(request);
      const ip = getClientIp(request);
      if (!checkRateLimit(`chat:${ip}`, 30, 60_000)) {
        throw new HttpError(429, 'You’ve sent a lot of messages. Please wait a moment.');
      }
      const body = await readJson(request);
      const messages = validateMessages(body);
      const lastMessage = messages.at(-1);
      if (lastMessage.role !== 'user') throw new HttpError(400, 'The latest message must be from you.');
      const answer = await createAnswer(messages, clientAbortController.signal);
      sendJson(response, 200, answer);
      status = 200;
      return;
    }

    if (pathname === '/' || pathname === '/index.html') {
      await serveStatic(response, 'index.html');
      status = 200;
      return;
    }
    if (['/app.js', '/styles.css', '/site.webmanifest'].includes(pathname)) {
      await serveStatic(response, pathname.slice(1));
      status = 200;
      return;
    }
    throw new HttpError(404, 'Not found.');
  } catch (error) {
    status = error instanceof HttpError ? error.status : 500;
    if (clientAbortController.signal.aborted || response.destroyed) {
      status = 499;
    } else if (!response.headersSent) {
      const message = error instanceof HttpError ? error.message : 'Something went wrong. Please try again.';
      sendJson(response, status, { error: message, requestId });
    } else if (!response.writableEnded) {
      response.end();
    }
    if (!(error instanceof HttpError)) {
      console.error(JSON.stringify({ level: 'error', requestId, message: error.message }));
    }
  } finally {
    logRequest(requestId, request.method, pathname, status, startedAt);
  }
}

const server = createServer((request, response) => {
  handleRequest(request, response).catch((error) => {
    if (!response.headersSent) sendJson(response, 500, { error: 'Something went wrong. Please try again.' });
    console.error(JSON.stringify({ level: 'error', message: error.message }));
  });
});

server.requestTimeout = 60_000;
server.headersTimeout = 15_000;
server.keepAliveTimeout = 5_000;
server.listen(PORT, HOST, () => {
  console.log(JSON.stringify({
    level: 'info',
    message: 'Denkar chat server started',
    host: HOST,
    port: PORT,
    model: MODEL,
    provider: 'Ollama',
    ollamaBaseUrl: OLLAMA_BASE_URL,
    passwordGate: Boolean(CHAT_PASSWORD),
  }));
});

function shutdown(signal) {
  console.log(JSON.stringify({ level: 'info', message: 'Shutting down', signal }));
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
