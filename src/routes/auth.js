const express = require('express');
const bcrypt = require('bcryptjs');
const { store } = require('../db/store');
const { signToken, authenticate, checkRestaurantAccess, ROLE_PERMISSIONS } = require('../middleware/auth');
const { attachPlanMeta } = require('../utils/planFeatures');
const { logAudit } = require('../utils/audit');

const router = express.Router();

// POST /api/auth/login
router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }
    const user = await store.findOne('users', { email: String(email).trim().toLowerCase() });
    if (!user || user.active === false) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    const ok = await bcrypt.compare(String(password), user.passwordHash);
    if (!ok) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const restaurant = user.restaurantId
      ? await store.findOne('restaurants', { id: user.restaurantId })
      : null;
    const access = checkRestaurantAccess(restaurant, user.role);
    if (!access.allowed) {
      return res.status(403).json({ error: access.reason });
    }

    const token = signToken(user);
    const { passwordHash, ...safeUser } = user;
    const branches = user.restaurantId
      ? await store.find('branches', { restaurantId: user.restaurantId })
      : [];

    req.user = safeUser;
    req.tenantId = user.restaurantId;
    req.branchId = user.branchId;
    await logAudit(req, 'LOGIN', 'users', user.id, { email: user.email });

    res.json({
      token,
      user: {
        ...safeUser,
        permissions: ROLE_PERMISSIONS[safeUser.role] || [],
      },
      restaurant: await attachPlanMeta(restaurant),
      branches,
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/register (self-service SaaS restaurant owner signup)
router.post('/register', async (req, res, next) => {
  try {
    const { restaurantName, ownerName, email, password, phone, gstNumber, address } = req.body || {};
    if (!restaurantName || !ownerName || !email || !password) {
      return res.status(400).json({ error: 'restaurantName, ownerName, email and password are required' });
    }
    const normalizedEmail = String(email).trim().toLowerCase();
    const existing = await store.findOne('users', { email: normalizedEmail });
    if (existing) {
      return res.status(409).json({ error: 'Email already registered' });
    }

    const restaurant = await store.insert('restaurants', {
      id: store.newId('rest'),
      name: restaurantName.trim(),
      legalName: restaurantName.trim(),
      gstNumber: gstNumber || '',
      phone: phone || '',
      email: normalizedEmail,
      address: address || '',
      currency: 'INR',
      currencySymbol: '₹',
      defaultGstPercent: 5,
      defaultServiceChargePercent: 0,
      invoicePrefix: restaurantName.trim().slice(0, 3).toUpperCase(),
      subscriptionPlan: 'Starter',
      subscriptionStatus: 'trial',
      subscriptionRenewalDate: new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10),
    });

    const branch = await store.insert('branches', {
      id: store.newId('br'),
      restaurantId: restaurant.id,
      name: 'Main Branch',
      code: 'MAIN-01',
      address: address || '',
      phone: phone || '',
      active: true,
    });

    const passwordHash = await bcrypt.hash(String(password), 10);
    const user = await store.insert('users', {
      id: store.newId('usr'),
      name: ownerName.trim(),
      email: normalizedEmail,
      phone: phone || '',
      role: 'owner',
      restaurantId: restaurant.id,
      branchId: branch.id,
      passwordHash,
      active: true,
    });

    const token = signToken(user);
    const { passwordHash: _, ...safeUser } = user;
    res.status(201).json({
      token,
      user: { ...safeUser, permissions: ROLE_PERMISSIONS.owner },
      restaurant,
      branches: [branch],
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/auth/me
router.get('/me', authenticate, async (req, res, next) => {
  try {
    const restaurant = req.tenantId
      ? await store.findOne('restaurants', { id: req.tenantId })
      : null;
    const branches = req.tenantId
      ? await store.find('branches', { restaurantId: req.tenantId })
      : [];
    res.json({
      user: {
        ...req.user,
        permissions: ROLE_PERMISSIONS[req.user.role] || [],
      },
      restaurant: await attachPlanMeta(restaurant),
      branches,
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/auth/roles (roles & permissions matrix)
router.get('/roles', authenticate, (_req, res) => {
  res.json(ROLE_PERMISSIONS);
});

module.exports = router;
