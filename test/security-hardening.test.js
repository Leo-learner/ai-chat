const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');

const { jsonRequest, parseSse, startAppFixture } = require('./helpers/app-fixture');

async function withFixture(options, run) {
  const fixture = await startAppFixture(options);
  try {
    await run(fixture, (pathname, requestOptions) => jsonRequest(fixture.baseUrl, pathname, requestOptions));
  } finally {
    await fixture.close();
  }
}

function setRole(fixture, userId, role) {
  const db = new Database(fixture.dbPath);
  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, userId);
  db.close();
}

// An account from before Clerk: password only, not linked to anyone yet.
function insertLegacyUser(fixture, username, email, password = 'correct-horse') {
  const db = new Database(fixture.dbPath);
  db.prepare('INSERT INTO users (id, username, email, password, role) VALUES (?, ?, ?, ?, ?)')
    .run(`legacy-${username}`, username, email, bcrypt.hashSync(password, 4), 'user');
  db.close();
  return `legacy-${username}`;
}

test('open registration creates an account on first sign-in; closed and retired invite mode only allow claims', async () => {
  await withFixture({}, async (fixture, request) => {
    assert.deepEqual((await request('/api/auth/config')).payload, { registration: 'open' });
    const token = fixture.clerkToken('user_newbie', { name: 'New Bie' });
    assert.deepEqual((await request('/api/auth/me', { token })).payload, { user: null, account: { state: 'link-required', suggestedName: 'NewBie' } });
    assert.equal((await request('/api/chats', { token })).payload.code, 'LINK_REQUIRED');
    const created = await request('/api/auth/link/new', { method: 'POST', token, body: {} });
    assert.equal(created.response.status, 201, JSON.stringify(created.payload));
    assert.equal(created.payload.user.username, 'NewBie');
    assert.equal(created.payload.user.role, 'user');
    assert.equal((await request('/api/auth/link/new', { method: 'POST', token, body: {} })).payload.code, 'ALREADY_LINKED');
    assert.equal((await request('/api/auth/me', { token })).payload.user.id, created.payload.user.id);
  });

  for (const mode of ['closed', 'invite']) {
    await withFixture({ env: { REGISTRATION_MODE: mode } }, async (fixture, request) => {
      assert.deepEqual((await request('/api/auth/config')).payload, { registration: 'closed' });
      const token = fixture.clerkToken('user_stranger');
      assert.equal((await request('/api/auth/link/new', { method: 'POST', token, body: {} })).response.status, 403);
      insertLegacyUser(fixture, 'oldie', 'oldie@example.test');
      const claimed = await request('/api/auth/link/claim', { method: 'POST', token, body: { login: 'oldie', password: 'correct-horse' } });
      assert.equal(claimed.response.status, 200, mode);
    });
  }
});

test('usernames are validated, and an email that already has an old account must be claimed', async () => {
  await withFixture({}, async (fixture, request) => {
    const token = fixture.clerkToken('user_someone', { email: 'Someone@Example.TEST' });
    for (const username of ['victim@example.test', 'zero\u200bwidth', 'line\nbreak', 'x']) {
      const rejected = await request('/api/auth/link/new', { method: 'POST', token, body: { username } });
      assert.equal(rejected.response.status, 400, username);
    }
    const created = await request('/api/auth/link/new', { method: 'POST', token, body: { username: 'someone' } });
    assert.equal(created.payload.user.email, 'someone@example.test');
    const rename = await request('/api/auth/profile', { method: 'PATCH', token, body: { newUsername: 'other@example.test' } });
    assert.equal(rename.response.status, 400);
    const renamed = await request('/api/auth/profile', { method: 'PATCH', token, body: { newUsername: 'someone-else' } });
    assert.equal(renamed.payload.user.username, 'someone-else');

    const legacyId = insertLegacyUser(fixture, 'returning', 'returning@example.test');
    const returning = fixture.clerkToken('user_returning', { email: 'RETURNING@example.test' });
    const suggested = await request('/api/auth/link/new', { method: 'POST', token: returning, body: {} });
    assert.equal(suggested.payload.code, 'CLAIM_SUGGESTED');
    const claimed = await request('/api/auth/link/claim', { method: 'POST', token: returning, body: { login: 'RETURNING@EXAMPLE.TEST', password: 'correct-horse' } });
    assert.equal(claimed.response.status, 200);
    assert.equal(claimed.payload.user.id, legacyId);
    // Claimed once: nobody else can claim it, even with the right password.
    const thief = fixture.clerkToken('user_thief');
    const again = await request('/api/auth/link/claim', { method: 'POST', token: thief, body: { login: 'returning', password: 'correct-horse' } });
    assert.equal(again.response.status, 401);
  });
});

test('only fresh Bearer tokens from this instance, minted for this site, are accepted', async () => {
  await withFixture({}, async (fixture, request) => {
    const { token } = await fixture.createUser('session-user');
    const sub = 'user_session-user';
    const now = Math.floor(Date.now() / 1000);
    const me = async options => (await request('/api/auth/me', options)).response.status;
    assert.equal(await me({ token }), 200);
    assert.equal(await me({ token: fixture.clerkToken(sub, { azp: 'https://games.dkz12345.com' }) }), 401);
    assert.equal(await me({ token: fixture.clerkToken(sub, { iat: now - 600, nbf: now - 600, exp: now - 300 }) }), 401);
    assert.equal(await me({ token: fixture.clerkToken(sub, { iss: 'https://clerk.example.com' }) }), 401);
    const { createTestSigner } = await import('../lib/clerk-gate/test-signer.js');
    assert.equal(await me({ token: createTestSigner().token({ sub, azp: fixture.baseUrl }) }), 401);
    // The Clerk cookie alone is not enough: the API only takes Bearer tokens (no CSRF surface).
    assert.equal(await me({ headers: { Cookie: `__session=${token}` } }), 401);
    for (const route of ['/api/auth/register', '/api/auth/login', '/api/auth/logout-all']) {
      assert.equal((await request(route, { method: 'POST', token, body: {} })).response.status, 404, route);
    }
  });
});

test('account deletion requires typing the username and removes all owned data', async () => {
  await withFixture({}, async (fixture, request) => {
    const { user, token } = await fixture.createUser('leaving-user');
    const chat = await request('/api/chats', { method: 'POST', token, body: { title: 'to be deleted' } });
    const streamed = await fetch(`${fixture.baseUrl}/api/chats/${chat.payload.chat.id}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'send-check' }),
    });
    assert.ok(parseSse(await streamed.text()).some(event => event.type === 'done'));

    const wrong = await request('/api/auth/delete-account', { method: 'POST', token, body: { confirmUsername: 'someone-else' } });
    assert.equal(wrong.response.status, 400);
    const deleted = await request('/api/auth/delete-account', { method: 'POST', token, body: { confirmUsername: 'leaving-user' } });
    assert.equal(deleted.response.status, 200);

    // The shared account still exists; this site's account does not.
    assert.equal((await request('/api/auth/me', { token })).payload.account.state, 'link-required');
    const db = new Database(fixture.dbPath, { readonly: true });
    for (const [table, column] of [['users', 'id'], ['chats', 'user_id'], ['user_daily_usage', 'user_id']]) {
      assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${column} = ?`).get(user.id).count, 0, table);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages WHERE chat_id = ?').get(chat.payload.chat.id).count, 0);
    db.close();
  });
});

test('repeated claim failures lock the old account for that client only', async () => {
  await withFixture({ rateLimitDisabled: false, authRateLimitMax: 100 }, async (fixture, request) => {
    insertLegacyUser(fixture, 'target-user', 'target@example.test');
    const attacker = { 'X-Forwarded-For': '198.51.100.7' };
    const attackerToken = fixture.clerkToken('user_attacker');
    for (let attempt = 0; attempt < 5; attempt++) {
      const failed = await request('/api/auth/link/claim', {
        method: 'POST', headers: attacker, token: attackerToken,
        body: { login: 'target-user', password: `wrong-${attempt}` },
      });
      assert.equal(failed.response.status, 401);
    }
    const locked = await request('/api/auth/link/claim', {
      method: 'POST', headers: attacker, token: attackerToken,
      body: { login: 'target-user', password: 'correct-horse' },
    });
    assert.equal(locked.response.status, 429);
    assert.ok(Number(locked.response.headers.get('retry-after')) >= 1);

    const owner = await request('/api/auth/link/claim', {
      method: 'POST', headers: { 'X-Forwarded-For': '203.0.113.9' }, token: fixture.clerkToken('user_owner'),
      body: { login: 'target-user', password: 'correct-horse' },
    });
    assert.equal(owner.response.status, 200);
  });
});

test('the owner Clerk user is treated as admin', async () => {
  await withFixture({ env: { OWNER_CLERK_USER_ID: 'user_boss', MAX_CHATS_PER_USER: '1' } }, async (fixture, request) => {
    const { token, user } = await fixture.createUser('boss');
    assert.equal((await request('/api/auth/me', { token })).payload.user.role, 'admin');
    assert.equal(user.role, 'user');
    for (let i = 0; i < 2; i++) {
      assert.equal((await request('/api/chats', { method: 'POST', token, body: { title: `chat ${i}` } })).response.status, 201);
    }
  });
});

test('chat writes are rate limited and capped per user, admins excepted', async () => {
  await withFixture({ rateLimitDisabled: false, env: { MAX_CHATS_PER_USER: '2', CHAT_WRITE_RATE_LIMIT_MAX: '4' } }, async (fixture, request) => {
    const { user, token } = await fixture.createUser('busy-user');
    const statuses = [];
    for (let i = 0; i < 3; i++) {
      statuses.push((await request('/api/chats', { method: 'POST', token, body: { title: `chat ${i}` } })).response.status);
    }
    assert.deepEqual(statuses, [201, 201, 409]);

    setRole(fixture, user.id, 'admin');
    assert.equal((await request('/api/chats', { method: 'POST', token, body: { title: 'admin chat' } })).response.status, 201);
    assert.equal((await request('/api/chats', { method: 'POST', token, body: { title: 'over budget' } })).response.status, 429);
  });
});

test('chat list omits system prompts while the chat detail keeps them', async () => {
  await withFixture({}, async (fixture, request) => {
    const { token } = await fixture.createUser('prompt-user');
    const created = await request('/api/chats', { method: 'POST', token, body: { title: 'With prompt', system_prompt: 'Be terse.' } });
    const list = await request('/api/chats', { token });
    assert.equal(list.payload.chats.length, 1);
    assert.equal('system_prompt' in list.payload.chats[0], false);
    const detail = await request(`/api/chats/${created.payload.chat.id}`, { token });
    assert.equal(detail.payload.chat.system_prompt, 'Be terse.');
  });
});

test('daily message quota and concurrent stream cap are enforced per user', async () => {
  await withFixture({ env: { CHAT_DAILY_MESSAGE_LIMIT: '2', CHAT_MAX_CONCURRENT_STREAMS: '1' } }, async (fixture, request) => {
    const { user, token } = await fixture.createUser('quota-user');
    const chat = (await request('/api/chats', { method: 'POST', token, body: { title: 'Quota' } })).payload.chat;
    const send = (content, signal) => fetch(`${fixture.baseUrl}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
      signal,
    });

    const slow = await send('slow-stop');
    const reader = slow.body.getReader();
    await reader.read();
    const concurrent = await send('send-check');
    assert.equal(concurrent.status, 429);
    assert.match((await concurrent.json()).error, /正在生成/);
    while (!(await reader.read()).done) { /* drain the slow answer */ }

    const second = await send('send-check');
    assert.equal(second.status, 200);
    await second.text();
    const overQuota = await send('send-check');
    assert.equal(overQuota.status, 429);
    assert.match((await overQuota.json()).error, /额度/);

    setRole(fixture, user.id, 'admin');
    const adminSend = await send('send-check');
    assert.equal(adminSend.status, 200);
    await adminSend.text();
  });
});

test('security headers: strict style policy everywhere, HSTS only behind HTTPS', async () => {
  await withFixture({}, async (fixture) => {
    const plain = await fetch(fixture.baseUrl);
    assert.match(plain.headers.get('content-security-policy'), /style-src 'self'(;|$)/);
    const csp = plain.headers.get('content-security-policy');
    assert.match(csp, /script-src 'self' https:\/\/clerk\.dkz12345\.com https:\/\/\*\.protect\.clerk\.com(;|$)/);
    assert.match(csp, /connect-src 'self' https:\/\/clerk\.dkz12345\.com https:\/\/\*\.protect\.clerk\.com:\*(;|$)/);
    assert.match(csp, /frame-src 'self' https:\/\/\*\.protect\.clerk\.com(;|$)/);
    assert.equal(plain.headers.get('strict-transport-security'), null);
    const proxied = await fetch(fixture.baseUrl, { headers: { 'X-Forwarded-Proto': 'https' } });
    assert.equal(proxied.headers.get('strict-transport-security'), 'max-age=31536000');
  });
});

test('provider configuration is read from disk once per process', () => {
  process.env.OPENROUTER_BASE_URL = 'https://openrouter.test/api/v1';
  process.env.OPENROUTER_API_KEY = 'test-key';
  const fs = require('fs');
  const originalReadFileSync = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function countingReadFileSync(file, ...rest) {
    if (String(file).endsWith('providers.json')) reads += 1;
    return originalReadFileSync.call(this, file, ...rest);
  };
  try {
    const providers = require('../providers');
    for (let i = 0; i < 100; i++) providers.normalizeChatModel('openrouter/free');
    providers.getAllModels();
    assert.equal(reads, 1);
  } finally {
    fs.readFileSync = originalReadFileSync;
  }
});
