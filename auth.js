const { userQueries } = require('./db');

// Sign-in is the shared dkz12345 Clerk account. Requests carry the short-lived
// Clerk session token as `Authorization: Bearer`; it is verified locally with
// the instance's public key (no Clerk secret key on this server) and mapped to
// the local user row that owns the chats.
let gate = null;
let ownerUserId = null;

function configureAuth({ publishableKey, jwtKey, authorizedParties, ownerClerkUserId = null }) {
  ownerUserId = ownerClerkUserId || null;
  // clerk-gate is an ES module; load it once and reuse the gate.
  gate = import('./lib/clerk-gate/clerk-gate.js')
    .then(({ createClerkGate }) => createClerkGate({ publishableKey, jwtKey, authorizedParties }));
  gate.catch(() => {});
}

function profileOf(clerkUser) {
  const { id, email, username, name } = clerkUser;
  return { id, email, username, name };
}

// { clerk: null } when signed out; { clerk, user: null } when signed in to Clerk
// but not linked to a local account yet; otherwise both.
async function identify(req) {
  if (!gate) return { clerk: null, user: null };
  const result = await (await gate).authenticate(req.headers);
  if (!result.ok || result.source !== 'bearer') return { clerk: null, user: null };
  const clerk = profileOf(result.user);
  const row = userQueries.findByClerkId.get(clerk.id);
  const user = row && clerk.id === ownerUserId ? { ...row, role: 'admin' } : row || null;
  return { clerk, user };
}

// Express middleware
function authRequired(req, res, next) {
  identify(req).then(({ clerk, user }) => {
    if (!clerk) return res.status(401).json({ error: 'Authentication required' });
    if (!user) return res.status(403).json({ error: '请先完成账号关联', code: 'LINK_REQUIRED' });
    req.clerk = clerk;
    req.user = user;
    next();
  }, next);
}

module.exports = { authRequired, configureAuth, identify };
