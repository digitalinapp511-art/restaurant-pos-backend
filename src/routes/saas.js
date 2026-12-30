const express = require('express');
const { store } = require('../db/store');
const { authenticate, requireRoles, authorize } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');

const router = express.Router();
router.use(authenticate);

// GET /api/saas/restaurants (Super Admin sees all; others see own)
router.get('/restaurants', async (req, res, next) => {
  try {
    if (req.user.role === 'super_admin') {
      const list = await store.find('restaurants');
      return res.json(list);
    }
    const own = await store.find('restaurants', { id: req.tenantId });
    res.json(own);
  } catch (err) {
    next(err);
  }
});

// PUT /api/saas/restaurants/:id (update profile, GST, tax config, or subscription)
router.put('/restaurants/:id', authorize('settings:write'), async (req, res, next) => {
  try {
    const targetId = req.params.id;
    if (req.user.role !== 'super_admin' && targetId !== req.tenantId) {
      return res.status(403).json({ error: 'Cannot modify another restaurant' });
    }
    const allowed = [
      'name', 'legalName', 'gstNumber', 'fssaiNumber', 'phone', 'email', 'address',
      'defaultGstPercent', 'defaultServiceChargePercent', 'invoicePrefix',
    ];
    if (req.user.role === 'super_admin') {
      allowed.push('subscriptionPlan', 'subscriptionStatus', 'subscriptionRenewalDate');
    }
    const patch = {};
    for (const k of allowed) {
      if (req.body[k] !== undefined) patch[k] = req.body[k];
    }
    const updated = await store.update('restaurants', { id: targetId }, patch);
    if (!updated) return res.status(404).json({ error: 'Restaurant not found' });
    await logAudit(req, 'RESTAURANT_UPDATED', 'restaurants', targetId, patch);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// GET /api/saas/branches
router.get('/branches', async (req, res, next) => {
  try {
    const branches = await store.find('branches', { restaurantId: req.tenantId });
    res.json(branches);
  } catch (err) {
    next(err);
  }
});

// POST /api/saas/branches
router.post('/branches', requireRoles('super_admin', 'owner'), async (req, res, next) => {
  try {
    const { name, code, address, phone } = req.body || {};
    if (!name) return res.status(400).json({ error: 'Branch name is required' });
    const branch = await store.insert('branches', {
      id: store.newId('br'),
      restaurantId: req.tenantId,
      name,
      code: code || `BR-${Math.floor(10 + Math.random() * 89)}`,
      address: address || '',
      phone: phone || '',
      active: true,
    });
    await logAudit(req, 'BRANCH_CREATED', 'branches', branch.id, { name });
    res.status(201).json(branch);
  } catch (err) {
    next(err);
  }
});

// GET /api/saas/subscriptions
router.get('/subscriptions', async (req, res, next) => {
  try {
    const plans = await store.find('subscriptions');
    res.json(plans);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
