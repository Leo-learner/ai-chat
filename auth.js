const { userQueries } = require('./db');

// Shared dkz12345 unified SSO (dkz-auth): verifies RS256 Bearer tokens locally
// using only the public key (zero network calls, no Clerk).
let gatesPromise = null;
let ownerUserId = null;

function configureAuth({ jwtKey, authorizedParties, issuer, ownerId }) {
  ownerUserId = ownerId || null;
  const origins = (Array.isArray(authorizedParties) && authorizedParties.length > 0)
    ? authorizedParties
    : ['https://aichat.dkz12345.com'];
  gatesPromise = import('./lib/dkz-gate/dkz-gate.js').then(({ createAuthGate }) =>
    origins.map((siteOrigin) => createAuthGate({ jwtKey, siteOrigin, issuer })),
  );
}

async function identify(req) {
  if (!gatesPromise) return { clerk: null, user: null };
  const gates = await gatesPromise;
  let authUser = null;
  for (const gate of gates) {
    const result = gate.authenticate(req.headers);
    if (result.ok && result.source === 'bearer') {
      authUser = result.user;
      break;
    }
  }
  if (!authUser) return { clerk: null, user: null };

  const row = userQueries.findByClerkId.get(authUser.id);
  if (!row) return { clerk: authUser, user: null };

  const role = ownerUserId && authUser.id === ownerUserId ? 'admin' : row.role;
  return { clerk: authUser, user: { ...row, role } };
}

async function authRequired(req, res, next) {
  try {
    const { clerk, user } = await identify(req);
    if (!clerk) return res.status(401).json({ error: 'Authentication required' });
    if (!user) return res.status(403).json({ error: 'Account link required', code: 'LINK_REQUIRED' });
    req.user = user;
    req.authUser = clerk;
    return next();
  } catch (err) {
    return next(err);
  }
}

module.exports = { configureAuth, identify, authRequired };
