const express = require('express');
const bcrypt = require('bcryptjs');
const { v4: uuid } = require('uuid');
const { isValidUsername, normalizeEmail } = require('../lib/validation');

// Hash of a random string nobody knows. Comparing against it when the login
// does not match an account keeps response time independent of existence.
const DUMMY_PASSWORD_HASH = '$2a$12$xAfkbPKyZ6JkmHrvuMJ/JuezHpStSmhtyGEvCUMLUrId4ttftueTW';
const USERNAME_RULE_MESSAGE = '用户名需为 2-30 个字符，且不能包含 @ 或不可见字符';
const CLAIM_FAILED = '旧账号的用户名/邮箱或密码不正确，或这个账号已被认领';

// Sign-in itself happens on accounts.dkz12345.com. These routes only read the
// local account, create one on first sign-in, or link (claim) an old one.
module.exports = function createAuthRouter({
  userQueries,
  deleteUserAccount,
  identify,
  authRequired,
  authLimiter,
  loginThrottle,
  registration,
}) {
  const router = express.Router();

  const suggestedName = clerk => {
    const base = String(clerk.username || clerk.name || clerk.email?.split('@')[0] || '')
      .replace(/[@\s\p{C}]+/gu, '').slice(0, 30);
    return base.length >= 2 ? base : 'user';
  };
  const freeUsername = wanted => {
    if (!userQueries.findByUsername.get(wanted)) return wanted;
    for (let n = 2; n < 10000; n++) {
      const name = `${wanted.slice(0, 30 - String(n).length - 1)}_${n}`;
      if (!userQueries.findByUsername.get(name)) return name;
    }
    return `user_${uuid().slice(0, 8)}`;
  };

  // Signed in to Clerk, but no local account yet.
  async function requireUnlinked(req, res) {
    const { clerk, user } = await identify(req);
    if (!clerk) { res.status(401).json({ error: 'Authentication required' }); return null; }
    if (user) { res.status(409).json({ error: '这个账号已经关联过了', code: 'ALREADY_LINKED' }); return null; }
    return clerk;
  }

  // GET /api/auth/config — public settings the sign-in screen needs.
  router.get('/config', (req, res) => {
    res.json({ registration: registration.mode });
  });

  // GET /api/auth/me
  router.get('/me', async (req, res, next) => {
    try {
      const { clerk, user } = await identify(req);
      if (!clerk) return res.status(401).json({ error: 'Authentication required' });
      if (user) return res.json({ user });
      res.json({ user: null, account: { state: 'link-required', suggestedName: suggestedName(clerk) } });
    } catch (err) { next(err); }
  });

  // POST /api/auth/link/new — first sign-in of a new user.
  router.post('/link/new', authLimiter, async (req, res) => {
    try {
      const clerk = await requireUnlinked(req, res);
      if (!clerk) return;
      if (registration.mode !== 'open') return res.status(403).json({ error: '当前未开放新用户注册，只能认领旧账号' });

      const requested = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
      if (requested && !isValidUsername(requested)) return res.status(400).json({ error: USERNAME_RULE_MESSAGE });
      if (requested && userQueries.findByUsername.get(requested)) return res.status(409).json({ error: '用户名已被占用' });
      const username = requested || freeUsername(suggestedName(clerk));

      // Clerk has verified this address. If an old account uses it, that is
      // almost certainly the same person: point them at claiming instead.
      const email = normalizeEmail(clerk.email) || `${clerk.id}@users.invalid`;
      const existing = userQueries.findByEmail.get(email);
      if (existing) {
        return res.status(409).json({ error: '这个邮箱已有旧账号，请选择「认领旧账号」', code: 'CLAIM_SUGGESTED' });
      }

      const id = uuid();
      userQueries.createLinked.run(id, username, email, 'user', clerk.id);
      res.status(201).json({ user: userQueries.findById.get(id) });
    } catch (err) {
      if (err?.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: '用户名已被占用' });
      req.log.error('Link new account error:', err);
      res.status(500).json({ error: '创建账号失败' });
    }
  });

  // POST /api/auth/link/claim — link an old password account to this Clerk user, once.
  router.post('/link/claim', authLimiter, async (req, res) => {
    try {
      const clerk = await requireUnlinked(req, res);
      if (!clerk) return;
      const login = typeof req.body?.login === 'string' ? req.body.login.trim() : '';
      const password = req.body?.password;
      if (!login || login.length > 254 || typeof password !== 'string' || !password || password.length > 256) {
        return res.status(400).json({ error: '请输入旧账号的用户名/邮箱和密码' });
      }

      const account = login.includes('@')
        ? userQueries.findUnlinkedByEmail.get(login) || userQueries.findUnlinkedByUsername.get(login)
        : userQueries.findUnlinkedByUsername.get(login);
      if (!account) {
        await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
        return res.status(401).json({ error: CLAIM_FAILED });
      }
      const waitMs = loginThrottle.retryAfterMs(account.id, req.ip);
      if (waitMs > 0) {
        res.setHeader('Retry-After', String(Math.ceil(waitMs / 1000)));
        return res.status(429).json({ error: `尝试次数过多，请 ${Math.ceil(waitMs / 60000)} 分钟后再试` });
      }
      if (!await bcrypt.compare(password, account.password)) {
        loginThrottle.recordFailure(account.id, req.ip);
        return res.status(401).json({ error: CLAIM_FAILED });
      }
      loginThrottle.recordSuccess(account.id, req.ip);

      if (!userQueries.linkClerk.run(clerk.id, account.id, account.password).changes) {
        return res.status(409).json({ error: '这个旧账号刚刚已被认领', code: 'ALREADY_LINKED' });
      }
      res.json({ user: userQueries.findById.get(account.id) });
    } catch (err) {
      if (err?.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: '这个账号已经关联过了', code: 'ALREADY_LINKED' });
      req.log.error('Claim account error:', err);
      res.status(500).json({ error: '认领失败' });
    }
  });

  // PATCH /api/auth/profile — change the display username. Passwords, two-step
  // verification and signed-in devices live on the shared account page.
  router.patch('/profile', authRequired, authLimiter, (req, res) => {
    try {
      const next = typeof req.body?.newUsername === 'string' ? req.body.newUsername.trim() : '';
      if (!next || next === req.user.username) return res.status(400).json({ error: '没有需要修改的内容' });
      if (!isValidUsername(next)) return res.status(400).json({ error: USERNAME_RULE_MESSAGE });
      const taken = userQueries.findByUsername.get(next);
      if (taken && taken.id !== req.user.id) return res.status(409).json({ error: '该用户名已被占用' });
      userQueries.updateUsername.run(next, req.user.id);
      res.json({ user: { ...userQueries.findById.get(req.user.id), role: req.user.role } });
    } catch (err) {
      req.log.error('Profile update error:', err);
      res.status(500).json({ error: 'Profile update failed' });
    }
  });

  // POST /api/auth/delete-account — remove this site's account and chats (not the
  // shared Clerk account). The username is typed back as confirmation.
  router.post('/delete-account', authRequired, authLimiter, (req, res) => {
    try {
      if (req.body?.confirmUsername !== req.user.username) {
        return res.status(400).json({ error: '请输入当前用户名以确认注销' });
      }
      deleteUserAccount(req.user.id);
      res.json({ success: true });
    } catch (err) {
      req.log.error('Delete account error:', err);
      res.status(500).json({ error: '注销失败' });
    }
  });

  return router;
};
