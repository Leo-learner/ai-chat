require('dotenv').config();
// Load secrets from outside project directory (when not launched via start.sh)
require('dotenv').config({ path: require('os').homedir() + '/.ai-chat/secrets.env', override: false });

const express = require('express');
const cors = require('cors');
const { v4: uuid } = require('uuid');
const path = require('path');
const fs = require('fs');
const { readChoiceEnv, readIntegerEnv } = require('./lib/validation');
const { validateDist } = require('./lib/static-assets');

const { authRequired, configureAuth, identify } = require('./auth');
const { DEFAULT_CHAT_MODEL, getAllModels, normalizeChatModel, streamChat } = require('./providers');
const { createLogger, createRootLogger } = require('./lib/logger');

const app = express();
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const rootLogger = createRootLogger();
const MAX_MESSAGE_CHARS = readIntegerEnv('MAX_MESSAGE_CHARS', 32000, { min: 1, max: 200000 });
const MAX_SYSTEM_PROMPT_CHARS = readIntegerEnv('MAX_SYSTEM_PROMPT_CHARS', 16000, { min: 1, max: 100000 });
const MAX_CHAT_TITLE_CHARS = readIntegerEnv('MAX_CHAT_TITLE_CHARS', 80, { min: 1, max: 500 });
const MAX_CHATS_PER_USER = readIntegerEnv('MAX_CHATS_PER_USER', 500, { min: 1, max: 100000 });
// 0 disables the daily quota. Days roll over at midnight in the given UTC offset.
const CHAT_DAILY_MESSAGE_LIMIT = readIntegerEnv('CHAT_DAILY_MESSAGE_LIMIT', 200, { min: 0, max: 100000 });
const CHAT_MAX_CONCURRENT_STREAMS = readIntegerEnv('CHAT_MAX_CONCURRENT_STREAMS', 2, { min: 1, max: 20 });
const CHAT_QUOTA_UTC_OFFSET_HOURS = readIntegerEnv('CHAT_QUOTA_UTC_OFFSET_HOURS', 8, { min: -12, max: 14 });
// "open": anyone signed in with the shared Clerk account gets a new account on
// first visit. "closed" (the default) only lets people claim existing accounts.
// The old "invite" mode no longer has codes to check and behaves like "closed".
const REGISTRATION_MODE = readChoiceEnv('REGISTRATION_MODE', 'closed', ['open', 'invite', 'closed']);
const REGISTRATION = { mode: REGISTRATION_MODE === 'invite' ? 'closed' : REGISTRATION_MODE };
// Shared dkz12345 Clerk login: public values only (publishable key + JWT public key).
const CLERK = {
  publishableKey: process.env.CLERK_PUBLISHABLE_KEY || '',
  jwtKey: process.env.CLERK_JWT_KEY_FILE
    ? fs.readFileSync(process.env.CLERK_JWT_KEY_FILE, 'utf8')
    : String(process.env.CLERK_JWT_KEY || '').replace(/\\n/g, '\n'),
  authorizedParties: String(process.env.CLERK_AUTHORIZED_PARTIES || 'https://aichat.dkz12345.com')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean),
  ownerClerkUserId: process.env.OWNER_CLERK_USER_ID || null,
};
const MODEL_TIMEOUTS = {
  firstByteMs: readIntegerEnv('MODEL_FIRST_BYTE_TIMEOUT_MS', 30000, { min: 100, max: 300000 }),
  idleMs: readIntegerEnv('MODEL_STREAM_IDLE_TIMEOUT_MS', 45000, { min: 100, max: 300000 }),
  totalMs: readIntegerEnv('MODEL_TOTAL_TIMEOUT_MS', 300000, { min: 1000, max: 1800000 }),
};
const { db, DB_PATH, userQueries, chatQueries, messageQueries, usageQueries, deleteUserAccount } = require('./db');

// ── Middleware ──────────────────────────────────────────
function assertRuntimeConfig() {
  if (!CLERK.publishableKey || !CLERK.jwtKey) {
    const message = 'CLERK_PUBLISHABLE_KEY and CLERK_JWT_KEY_FILE (or CLERK_JWT_KEY) are required for sign-in.';
    if (IS_PRODUCTION) throw new Error(message);
    rootLogger.warn(`${message} Nobody can sign in until they are set.`);
  }
  if (REGISTRATION_MODE === 'invite') {
    rootLogger.warn('REGISTRATION_MODE=invite is retired; it now behaves like closed (claim old accounts only).');
  }
}
if (CLERK.publishableKey && CLERK.jwtKey) configureAuth(CLERK);

function allowedOrigins() {
  const configured = String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);
  return new Set([
    ...configured,
    `http://localhost:${PORT}`,
    `http://127.0.0.1:${PORT}`,
    `http://[::1]:${PORT}`,
  ]);
}

const corsAllowList = allowedOrigins();
app.disable('x-powered-by');
// Production traffic is forwarded by a loopback reverse proxy. Trusting only
// loopback keeps req.ip accurate for rate limiting without accepting arbitrary
// client supplied X-Forwarded-For values.
app.set('trust proxy', process.env.TRUST_PROXY || 'loopback');
app.use(cors({
  origin(origin, cb) {
    if (!origin || corsAllowList.has(origin)) return cb(null, true);
    return cb(null, false);
  },
}));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Origin-Agent-Cluster', '?1');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    // clerk-js (no Clerk UI is mounted here) loads from and talks to our Clerk Frontend API,
    // and loads Clerk Protect (session risk signals) from *.protect.clerk.com, as Clerk's CSP guide lists.
    "script-src 'self' https://clerk.dkz12345.com https://*.protect.clerk.com",
    "style-src 'self'",
    "img-src 'self' data: https:",
    "font-src 'self' data:",
    "connect-src 'self' https://clerk.dkz12345.com https://*.protect.clerk.com:*",
    "frame-src 'self' https://*.protect.clerk.com",
    "worker-src 'self' blob:",
  ].join('; '));
  // req.secure reflects X-Forwarded-Proto from the trusted loopback proxy.
  if (req.secure) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  }
  next();
});
// Request ID — attach a UUID to every request for log correlation
app.use((req, res, next) => {
  req.id = uuid();
  req.log = createLogger(req);
  res.setHeader('X-Request-ID', req.id);
  next();
});
app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || (IS_PRODUCTION ? '256kb' : '1mb') }));
// Production serves only verified build artifacts. Raw modules are available
// solely in local development with SERVE_DIST=0.
const rawPublicPath = path.join(__dirname, 'public');
const distPath = path.join(rawPublicPath, 'dist');
if (IS_PRODUCTION && process.env.SERVE_DIST === '0') {
  throw new Error('SERVE_DIST=0 is not allowed in production');
}
const shouldServeDist = process.env.SERVE_DIST !== '0' && fs.existsSync(distPath);
if (IS_PRODUCTION && !shouldServeDist) {
  throw new Error('Production frontend build is missing');
}
if (shouldServeDist) validateDist(distPath);
app.use(express.static(shouldServeDist ? distPath : rawPublicPath));

const { createRateLimiter } = require('./lib/rate-limiter');
const { createLoginThrottle } = require('./lib/login-throttle');
const { createUsageLimits } = require('./lib/usage-limits');

const authLimiter = createRateLimiter({
  name: 'auth',
  windowMs: process.env.AUTH_RATE_LIMIT_WINDOW_MS || 60 * 1000,
  max: process.env.AUTH_RATE_LIMIT_MAX || 30,
});
const chatLimiter = createRateLimiter({
  name: 'chat',
  windowMs: process.env.CHAT_RATE_LIMIT_WINDOW_MS || 60 * 1000,
  max: process.env.CHAT_RATE_LIMIT_MAX || 40,
});
const chatWriteLimiter = createRateLimiter({
  name: 'chat-write',
  windowMs: 60 * 1000,
  max: process.env.CHAT_WRITE_RATE_LIMIT_MAX || 60,
});
const chatReadLimiter = createRateLimiter({
  name: 'chat-read',
  windowMs: 60 * 1000,
  max: process.env.CHAT_READ_RATE_LIMIT_MAX || 240,
});
const loginThrottle = createLoginThrottle();
const usageLimits = createUsageLimits({
  usageQueries,
  dailyMessageLimit: CHAT_DAILY_MESSAGE_LIMIT,
  maxConcurrentStreams: CHAT_MAX_CONCURRENT_STREAMS,
  dayOffsetHours: CHAT_QUOTA_UTC_OFFSET_HOURS,
});

// ── Core API modules ────────────────────────────────────
const createAuthRouter = require('./routes/auth');
const createChatRouter = require('./routes/chat');
const createMemoryModule = require('./routes/memory');
const createSearchModule = require('./routes/search');
const createStreamRouter = require('./routes/stream');

const memoryModule = createMemoryModule();
const searchModule = createSearchModule({
  authRequired,
  getAllModels,
});

app.use('/api/auth', createAuthRouter({
  userQueries,
  deleteUserAccount,
  identify,
  authRequired,
  authLimiter,
  loginThrottle,
  registration: REGISTRATION,
}));
app.use('/api/memories', memoryModule.router);
app.use('/api', searchModule.router);
app.use('/api', createChatRouter({
  authRequired,
  chatReadLimiter,
  chatWriteLimiter,
  chatQueries,
  messageQueries,
  normalizeChatModel,
  maxChatTitleChars: MAX_CHAT_TITLE_CHARS,
  maxSystemPromptChars: MAX_SYSTEM_PROMPT_CHARS,
  maxChatsPerUser: MAX_CHATS_PER_USER,
}));
app.use('/api', createStreamRouter({
  authRequired,
  chatLimiter,
  db,
  chatQueries,
  messageQueries,
  normalizeChatModel,
  defaultChatModel: DEFAULT_CHAT_MODEL,
  streamChat,
  memoryService: memoryModule.service,
  searchService: searchModule.service,
  usageLimits,
  maxMessageChars: MAX_MESSAGE_CHARS,
  modelTimeouts: MODEL_TIMEOUTS,
}));

// Keep explicit denials for legacy endpoints so old clients fail closed.
app.use('/api/control', (req, res) => {
  res.status(403).json({ error: 'Control is unavailable on the server build.' });
});
app.use('/api/finder', (req, res) => {
  res.status(403).json({ error: 'Finder is unavailable on the server build.' });
});
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API endpoint not found' });
});

// ── SPA fallback ────────────────────────────────────────
app.get('*', (req, res) => {
  if (path.extname(req.path) || !req.accepts('html')) {
    return res.status(404).type('text').send('Not found');
  }
  res.sendFile(path.join(shouldServeDist ? distPath : rawPublicPath, 'index.html'));
});

// ── Start ───────────────────────────────────────────────
assertRuntimeConfig();
app.listen(PORT, HOST, () => {
  rootLogger.info(`Server running at http://${HOST}:${PORT}`);
  rootLogger.info(`Database: ${DB_PATH}`);

  const { loadProviders } = require('./providers');
  const providers = loadProviders();
  const configured = Object.values(providers).filter(p => p.configured);
  rootLogger.info(`Providers: ${configured.map(p => p.name).join(', ') || 'none'}`);
  rootLogger.info(`Models: ${getAllModels().length}`);
  rootLogger.info(`Registration: ${REGISTRATION.mode}`);
});
