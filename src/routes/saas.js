const express = require('express');
const bcrypt = require('bcryptjs');
const { store } = require('../db/store');
const { authenticate, requireRoles, authorize } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');
const {
  PLAN_FEATURE_CATALOG,
  attachPlanMeta,
  findMatchingPlan,
  resolveFeatureFlags,
} = require('../utils/planFeatures');

const router = express.Router();
router.use(authenticate);

// GET /api/saas/restaurants (Super Admin sees all; others see own)
router.get('/restaurants', async (req, res, next) => {
  try {
    if (req.user.role === 'super_admin') {
      const list = await store.find('restaurants');
      const enriched = await Promise.all(list.map((r) => attachPlanMeta(r)));
      return res.json(enriched);
    }
    const own = await store.find('restaurants', { id: req.tenantId });
    const enriched = await Promise.all(own.map((r) => attachPlanMeta(r)));
    res.json(enriched);
  } catch (err) {
    next(err);
  }
});

// POST /api/saas/restaurants (Super Admin creates a new restaurant + default branch + optional owner)
router.post('/restaurants', requireRoles('super_admin'), async (req, res, next) => {
  try {
    const {
      name,
      legalName,
      gstNumber = '',
      fssaiNumber = '',
      phone = '',
      email = '',
      address = '',
      defaultGstPercent = 5,
      defaultServiceChargePercent = 0,
      invoicePrefix,
      subscriptionPlan = 'Pro SaaS',
      subscriptionStatus = 'active',
      subscriptionRenewalDate,
      ownerName,
      ownerEmail,
      ownerPassword,
    } = req.body || {};

    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'Restaurant name is required' });
    }

    const restaurant = await store.insert('restaurants', {
      id: store.newId('rest'),
      name: String(name).trim(),
      legalName: String(legalName || name).trim(),
      gstNumber,
      fssaiNumber,
      phone,
      email: email ? String(email).trim().toLowerCase() : '',
      address,
      currency: 'INR',
      currencySymbol: '₹',
      defaultGstPercent: Number(defaultGstPercent) || 5,
      defaultServiceChargePercent: Number(defaultServiceChargePercent) || 0,
      invoicePrefix: (invoicePrefix || String(name).trim().slice(0, 3)).toUpperCase(),
      subscriptionPlan,
      subscriptionStatus,
      subscriptionRenewalDate:
        subscriptionRenewalDate || new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10),
    });

    const branch = await store.insert('branches', {
      id: store.newId('br'),
      restaurantId: restaurant.id,
      name: 'Main Branch',
      code: 'MAIN-01',
      address,
      phone,
      active: true,
    });

    let owner = null;
    if (ownerEmail && ownerPassword) {
      const normalizedEmail = String(ownerEmail).trim().toLowerCase();
      const exists = await store.findOne('users', { email: normalizedEmail });
      if (exists) {
        return res.status(409).json({ error: `Owner email '${normalizedEmail}' already exists` });
      }
      const created = await store.insert('users', {
        id: store.newId('usr'),
        name: String(ownerName || `${restaurant.name} Owner`).trim(),
        email: normalizedEmail,
        phone,
        role: 'owner',
        restaurantId: restaurant.id,
        branchId: branch.id,
        passwordHash: await bcrypt.hash(String(ownerPassword), 10),
        active: true,
      });
      const { passwordHash, ...safeOwner } = created;
      owner = safeOwner;
    }

    await logAudit(req, 'RESTAURANT_CREATED', 'restaurants', restaurant.id, { name: restaurant.name });
    res.status(201).json({ restaurant, branch, owner });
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
      'dutyHours', 'shortLeaveMinHours', 'halfDayMinHours',
    ];
    if (req.user.role === 'super_admin') {
      allowed.push('subscriptionPlan', 'subscriptionStatus', 'subscriptionRenewalDate');
    }
    const patch = {};
    for (const k of allowed) {
      if (req.body[k] !== undefined) {
        if (['dutyHours', 'shortLeaveMinHours', 'halfDayMinHours', 'defaultGstPercent', 'defaultServiceChargePercent'].includes(k)) {
          patch[k] = Number(req.body[k]);
        } else {
          patch[k] = req.body[k];
        }
      }
    }
    const updated = await store.update('restaurants', { id: targetId }, patch);
    if (!updated) return res.status(404).json({ error: 'Restaurant not found' });
    await logAudit(req, 'RESTAURANT_UPDATED', 'restaurants', targetId, patch);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/saas/restaurants/:id (Super Admin only — also locks all staff logins & branches)
router.delete('/restaurants/:id', requireRoles('super_admin'), async (req, res, next) => {
  try {
    const restId = req.params.id;
    const ok = await store.remove('restaurants', { id: restId });
    if (!ok) return res.status(404).json({ error: 'Restaurant not found' });

    // Disable all staff/owner logins and branches of this deleted restaurant (never disable super_admin)
    const users = await store.find('users', { restaurantId: restId });
    let disabledUsers = 0;
    for (const u of users) {
      if (u.role !== 'super_admin') {
        await store.update('users', { id: u.id }, { active: false });
        disabledUsers += 1;
      }
    }
    const branches = await store.find('branches', { restaurantId: restId });
    for (const b of branches) {
      await store.update('branches', { id: b.id }, { active: false });
    }

    await logAudit(req, 'RESTAURANT_DELETED', 'restaurants', restId, { disabledUsers });
    res.json({ deleted: true, disabledUsers });
  } catch (err) {
    next(err);
  }
});

// GET /api/saas/branches
router.get('/branches', async (req, res, next) => {
  try {
    if (req.user.role === 'super_admin' && req.query.all === 'true') {
      return res.json(await store.find('branches'));
    }
    const branches = await store.find('branches', req.tenantId ? { restaurantId: req.tenantId } : {});
    res.json(branches);
  } catch (err) {
    next(err);
  }
});

// POST /api/saas/branches
router.post('/branches', requireRoles('super_admin', 'owner'), async (req, res, next) => {
  try {
    const { name, code, address, phone, restaurantId } = req.body || {};
    if (!name) return res.status(400).json({ error: 'Branch name is required' });
    const targetTenant = req.user.role === 'super_admin' ? (restaurantId || req.tenantId) : req.tenantId;
    if (!targetTenant) return res.status(400).json({ error: 'restaurantId is required' });

    if (req.user.role !== 'super_admin') {
      const rest = await store.findOne('restaurants', { id: targetTenant });
      const plans = await store.find('subscriptions');
      const plan = findMatchingPlan(plans, rest?.subscriptionPlan);
      const maxBranches = Number(plan?.maxBranches || (String(rest?.subscriptionPlan || '').toLowerCase().includes('enterprise') ? 50 : String(rest?.subscriptionPlan || '').toLowerCase().includes('pro') ? 5 : 1));
      const existingBranches = await store.find('branches', { restaurantId: targetTenant });
      if (existingBranches.length >= maxBranches) {
        return res.status(403).json({
          error: `Plan limit reached: ${plan?.name || rest?.subscriptionPlan || 'Starter'} allows up to ${maxBranches} branch(es). Please upgrade.`,
        });
      }
    }
    const branch = await store.insert('branches', {
      id: store.newId('br'),
      restaurantId: targetTenant,
      name: String(name).trim(),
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

// PUT /api/saas/branches/:id
router.put('/branches/:id', requireRoles('super_admin', 'owner'), async (req, res, next) => {
  try {
    const existing = await store.findOne('branches', { id: req.params.id });
    if (!existing) return res.status(404).json({ error: 'Branch not found' });
    if (req.user.role !== 'super_admin' && existing.restaurantId !== req.tenantId) {
      return res.status(403).json({ error: 'Cannot modify branch of another restaurant' });
    }
    const patch = {};
    for (const k of ['name', 'code', 'address', 'phone', 'active']) {
      if (req.body[k] !== undefined) patch[k] = req.body[k];
    }
    const updated = await store.update('branches', { id: existing.id }, patch);
    await logAudit(req, 'BRANCH_UPDATED', 'branches', existing.id, patch);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/saas/branches/:id
router.delete('/branches/:id', requireRoles('super_admin', 'owner'), async (req, res, next) => {
  try {
    const existing = await store.findOne('branches', { id: req.params.id });
    if (!existing) return res.status(404).json({ error: 'Branch not found' });
    if (req.user.role !== 'super_admin' && existing.restaurantId !== req.tenantId) {
      return res.status(403).json({ error: 'Cannot delete branch of another restaurant' });
    }
    await store.remove('branches', { id: existing.id });
    await logAudit(req, 'BRANCH_DELETED', 'branches', existing.id, { name: existing.name });
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

// GET /api/saas/feature-catalog (list of toggleable plan features)
router.get('/feature-catalog', (_req, res) => {
  res.json(PLAN_FEATURE_CATALOG);
});

// GET /api/saas/subscriptions
// Super Admin sees all plans; restaurants see ONLY their own assigned plan.
router.get('/subscriptions', async (req, res, next) => {
  try {
    const plans = await store.find('subscriptions');
    const enrichedPlans = plans.map((p) => ({
      ...p,
      featureFlags: resolveFeatureFlags(p.name, p),
    }));
    if (req.user.role === 'super_admin') {
      return res.json(enrichedPlans);
    }
    if (!req.tenantId) return res.json([]);
    const restaurant = await store.findOne('restaurants', { id: req.tenantId });
    if (!restaurant?.subscriptionPlan) return res.json([]);
    const matchedPlan = findMatchingPlan(enrichedPlans, restaurant.subscriptionPlan);
    if (matchedPlan) return res.json([matchedPlan]);
    res.json([{
      id: `assigned_${restaurant.id}`,
      name: restaurant.subscriptionPlan,
      priceMonthly: 0,
      maxBranches: 1,
      maxStaff: 5,
      features: ['Assigned by Admin'],
      featureFlags: resolveFeatureFlags(restaurant.subscriptionPlan, null),
    }]);
  } catch (err) {
    next(err);
  }
});

// POST /api/saas/subscriptions (Super Admin only)
router.post('/subscriptions', requireRoles('super_admin'), async (req, res, next) => {
  try {
    const { name, priceMonthly, maxBranches = 1, maxStaff = 10, features = [], featureFlags } = req.body || {};
    if (!name || priceMonthly === undefined) {
      return res.status(400).json({ error: 'Plan name and priceMonthly are required' });
    }
    const plan = await store.insert('subscriptions', {
      id: store.newId('plan'),
      name: String(name).trim(),
      priceMonthly: Number(priceMonthly),
      maxBranches: Number(maxBranches),
      maxStaff: Number(maxStaff),
      features: Array.isArray(features) ? features : String(features).split(',').map((s) => s.trim()).filter(Boolean),
      featureFlags: resolveFeatureFlags(name, { name, featureFlags }),
    });
    await logAudit(req, 'PLAN_CREATED', 'subscriptions', plan.id, { name: plan.name });
    res.status(201).json(plan);
  } catch (err) {
    next(err);
  }
});

// PUT /api/saas/subscriptions/:id (Super Admin only)
router.put('/subscriptions/:id', requireRoles('super_admin'), async (req, res, next) => {
  try {
    const patch = {};
    for (const k of ['name', 'priceMonthly', 'maxBranches', 'maxStaff', 'features', 'featureFlags']) {
      if (req.body[k] !== undefined) {
        if (['priceMonthly', 'maxBranches', 'maxStaff'].includes(k)) patch[k] = Number(req.body[k]);
        else if (k === 'features') {
          patch[k] = Array.isArray(req.body[k])
            ? req.body[k]
            : String(req.body[k]).split(',').map((s) => s.trim()).filter(Boolean);
        } else if (k === 'featureFlags' && req.body[k] && typeof req.body[k] === 'object') {
          patch[k] = req.body[k];
        } else patch[k] = req.body[k];
      }
    }
    const updated = await store.update('subscriptions', { id: req.params.id }, patch);
    if (!updated) return res.status(404).json({ error: 'Subscription plan not found' });
    await logAudit(req, 'PLAN_UPDATED', 'subscriptions', updated.id, patch);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/saas/subscriptions/:id (Super Admin only)
router.delete('/subscriptions/:id', requireRoles('super_admin'), async (req, res, next) => {
  try {
    const ok = await store.remove('subscriptions', { id: req.params.id });
    if (!ok) return res.status(404).json({ error: 'Subscription plan not found' });
    await logAudit(req, 'PLAN_DELETED', 'subscriptions', req.params.id, {});
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
