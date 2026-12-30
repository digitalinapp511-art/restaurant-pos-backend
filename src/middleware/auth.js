const jwt = require('jsonwebtoken');
const env = require('../config/env');
const { store } = require('../db/store');

const ROLE_PERMISSIONS = {
  super_admin: ['*'],
  owner: [
    'dashboard:read',
    'menu:read', 'menu:write',
    'tables:read', 'tables:write',
    'orders:read', 'orders:write', 'orders:cancel',
    'kot:read', 'kot:write',
    'billing:read', 'billing:write', 'refund:approve',
    'payments:read', 'payments:write',
    'customers:read', 'customers:write',
    'inventory:read', 'inventory:write',
    'expenses:read', 'expenses:write',
    'staff:read', 'staff:write',
    'reports:read',
    'branches:read', 'branches:write',
    'subscription:read',
    'settings:write',
    'audit:read',
  ],
  manager: [
    'dashboard:read',
    'menu:read', 'menu:write',
    'tables:read', 'tables:write',
    'orders:read', 'orders:write', 'orders:cancel',
    'kot:read', 'kot:write',
    'billing:read', 'billing:write', 'refund:approve',
    'payments:read', 'payments:write',
    'customers:read', 'customers:write',
    'inventory:read', 'inventory:write',
    'expenses:read', 'expenses:write',
    'staff:read', 'staff:write',
    'reports:read',
    'branches:read',
    'audit:read',
  ],
  cashier: [
    'dashboard:read',
    'menu:read',
    'tables:read', 'tables:write',
    'orders:read', 'orders:write',
    'kot:read', 'kot:write',
    'billing:read', 'billing:write',
    'payments:read', 'payments:write',
    'customers:read', 'customers:write',
    'reports:read',
  ],
  waiter: [
    'dashboard:read',
    'menu:read',
    'tables:read', 'tables:write',
    'orders:read', 'orders:write',
    'kot:read', 'kot:write',
    'customers:read', 'customers:write',
  ],
};

function hasPermission(role, permission) {
  const perms = ROLE_PERMISSIONS[role] || [];
  return perms.includes('*') || perms.includes(permission);
}

function signToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      role: user.role,
      restaurantId: user.restaurantId || null,
      branchId: user.branchId || null,
      name: user.name,
      email: user.email,
    },
    env.jwtSecret,
    { expiresIn: env.jwtExpiresIn }
  );
}

function checkRestaurantAccess(restaurant, role) {
  if (role === 'super_admin') return { allowed: true };
  if (!restaurant) {
    return {
      allowed: false,
      reason: 'Restaurant account has been deleted or deactivated. Please contact your administrator.',
    };
  }
  const status = String(restaurant.subscriptionStatus || 'active').toLowerCase();
  if (status === 'suspended' || status === 'cancelled' || status === 'inactive') {
    return {
      allowed: false,
      reason: `Restaurant account is ${status}. Please contact your administrator.`,
    };
  }
  if (status === 'expired') {
    return {
      allowed: false,
      reason: 'Your restaurant subscription plan has expired. Please renew your plan to continue.',
    };
  }
  const renewalDate = restaurant.subscriptionRenewalDate ? String(restaurant.subscriptionRenewalDate).slice(0, 10) : '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(renewalDate)) {
    const today = new Date().toISOString().slice(0, 10);
    if (renewalDate < today) {
      return {
        allowed: false,
        reason: `Your restaurant subscription plan expired on ${renewalDate}. Please renew your plan to continue.`,
      };
    }
  }
  return { allowed: true };
}

async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const decoded = jwt.verify(token, env.jwtSecret);
    const user = await store.findOne('users', { id: decoded.sub });
    if (!user || user.active === false) {
      return res.status(401).json({ error: 'User inactive or not found' });
    }
    const { passwordHash, ...safeUser } = user;
    req.user = safeUser;

    // Multi-tenant isolation:
    // Non-super-admin users are strictly locked to their own restaurantId.
    if (safeUser.role === 'super_admin') {
      req.tenantId =
        req.headers['x-restaurant-id'] || req.query.restaurantId || safeUser.restaurantId || null;
      req.branchId = req.headers['x-branch-id'] || req.query.branchId || null;
    } else {
      req.tenantId = safeUser.restaurantId;
      const rest = safeUser.restaurantId
        ? await store.findOne('restaurants', { id: safeUser.restaurantId })
        : null;
      const access = checkRestaurantAccess(rest, safeUser.role);
      if (!access.allowed) {
        return res.status(403).json({ error: access.reason });
      }
      req.branchId =
        safeUser.role === 'owner'
          ? req.headers['x-branch-id'] || req.query.branchId || safeUser.branchId || null
          : safeUser.branchId || req.headers['x-branch-id'] || null;
    }
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function authorize(...permissions) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
    if (permissions.some((p) => hasPermission(req.user.role, p))) return next();
    return res.status(403).json({
      error: `Forbidden: role '${req.user.role}' lacks permission [${permissions.join(', ')}]`,
    });
  };
}

function requireRoles(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
    if (roles.includes(req.user.role)) return next();
    return res.status(403).json({ error: `Forbidden: requires role ${roles.join(' or ')}` });
  };
}

function tenantFilter(req, extra = {}, { includeBranch = false } = {}) {
  const query = { ...extra };
  if (req.tenantId) query.restaurantId = req.tenantId;
  // Include branch-wide records (branchId null/missing) so staff created in Admin Web
  // always see tables, orders, KOTs, and bills created for their restaurant.
  if (includeBranch && req.branchId) {
    query.branchId = { $in: [req.branchId, null, undefined] };
  }
  return query;
}

module.exports = {
  ROLE_PERMISSIONS,
  hasPermission,
  checkRestaurantAccess,
  signToken,
  authenticate,
  authorize,
  requireRoles,
  tenantFilter,
};
