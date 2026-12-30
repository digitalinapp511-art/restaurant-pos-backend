const express = require('express');
const bcrypt = require('bcryptjs');
const { store } = require('../db/store');
const { authenticate, requireRoles, ROLE_PERMISSIONS } = require('../middleware/auth');
const { round2 } = require('../utils/invoice');
const { logAudit } = require('../utils/audit');
const { findMatchingPlan, requirePlanFeature } = require('../utils/planFeatures');

const router = express.Router();
router.use(authenticate);
router.use(requireRoles('super_admin', 'owner'));

// GET /api/admin/overview
router.get('/overview', async (req, res, next) => {
  try {
    const isSuper = req.user.role === 'super_admin';
    const filter = isSuper && req.query.scope === 'all'
      ? {}
      : (req.tenantId ? { restaurantId: req.tenantId } : {});

    const restaurants = isSuper
      ? await store.find('restaurants')
      : await store.find('restaurants', req.tenantId ? { id: req.tenantId } : {});
    const branches = await store.find('branches', filter);
    const users = await store.find('users', filter);
    const orders = await store.find('orders', filter);
    const invoices = await store.find('invoices', filter);
    const customers = await store.find('customers', filter);
    const inventory = await store.find('inventory', filter);
    const expenses = await store.find('expenses', filter);
    const subscriptions = await store.find('subscriptions');
    const logs = await store.find('audit_logs', filter);
    logs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));

    const grossSales = round2(invoices.reduce((s, i) => s + Number(i.grandTotal || 0), 0));
    const totalGst = round2(invoices.reduce((s, i) => s + Number(i.gstAmount || 0), 0));
    const totalExpenses = round2(expenses.reduce((s, e) => s + Number(e.amount || 0), 0));
    const lowStockCount = inventory.filter((i) => Number(i.quantity) <= Number(i.minStock || 0)).length;

    const paymentBreakdown = {};
    for (const inv of invoices) {
      const m = String(inv.paymentMethod || 'cash').toUpperCase();
      paymentBreakdown[m] = round2((paymentBreakdown[m] || 0) + Number(inv.paidAmount || inv.grandTotal || 0));
    }

    const planCounts = {};
    for (const r of restaurants) {
      const p = r.subscriptionPlan || 'Starter';
      planCounts[p] = (planCounts[p] || 0) + 1;
    }

    res.json({
      scope: isSuper && req.query.scope === 'all' ? 'all' : 'tenant',
      stats: {
        totalRestaurants: restaurants.length,
        activeRestaurants: restaurants.filter((r) => (r.subscriptionStatus || 'active') === 'active').length,
        totalBranches: branches.length,
        totalUsers: users.length,
        activeUsers: users.filter((u) => u.active !== false).length,
        totalOrders: orders.length,
        pendingOrders: orders.filter((o) => !['completed', 'cancelled'].includes(o.status)).length,
        totalInvoices: invoices.length,
        totalCustomers: customers.length,
        grossSales,
        totalGst,
        totalExpenses,
        estimatedProfit: round2(grossSales - totalExpenses),
        lowStockCount,
      },
      paymentBreakdown,
      planCounts,
      subscriptions,
      recentAuditLogs: logs.slice(0, 20),
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/users
router.get('/users', async (req, res, next) => {
  try {
    const isSuper = req.user.role === 'super_admin';
    const filter = isSuper && req.query.all === 'true'
      ? {}
      : (req.tenantId ? { restaurantId: req.tenantId } : {});
    const [users, restaurants, branches] = await Promise.all([
      store.find('users', filter),
      store.find('restaurants'),
      store.find('branches'),
    ]);
    const restMap = Object.fromEntries(restaurants.map((r) => [r.id, r.name]));
    const brMap = Object.fromEntries(branches.map((b) => [b.id, b.name]));

    const safeUsers = users.map(({ passwordHash, ...u }) => ({
      ...u,
      restaurantName: u.restaurantId ? (restMap[u.restaurantId] || u.restaurantId) : 'Platform (Global)',
      branchName: u.branchId ? (brMap[u.branchId] || u.branchId) : 'All Branches',
    }));
    res.json(safeUsers);
  } catch (err) {
    next(err);
  }
});

// POST /api/admin/users
router.post('/users', async (req, res, next) => {
  try {
    const {
      name,
      email,
      password,
      phone = '',
      role = 'cashier',
      restaurantId,
      branchId,
      active = true,
    } = req.body || {};

    if (!name || !email || !password) {
      return res.status(400).json({ error: 'Name, email, and password are required' });
    }
    if (!ROLE_PERMISSIONS[role]) {
      return res.status(400).json({ error: `Invalid role: ${role}` });
    }
    if (role === 'super_admin' && req.user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Only super admin can create super_admin users' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const existing = await store.findOne('users', { email: normalizedEmail });
    if (existing) return res.status(409).json({ error: 'Email already registered' });

    const targetRest = role === 'super_admin'
      ? null
      : (req.user.role === 'super_admin' ? (restaurantId || req.tenantId) : req.tenantId);

    if (req.user.role !== 'super_admin' && targetRest) {
      const rest = await store.findOne('restaurants', { id: targetRest });
      const plans = await store.find('subscriptions');
      const plan = findMatchingPlan(plans, rest?.subscriptionPlan);
      const maxStaff = Number(plan?.maxStaff || (String(rest?.subscriptionPlan || '').toLowerCase().includes('enterprise') ? 200 : String(rest?.subscriptionPlan || '').toLowerCase().includes('pro') ? 25 : 5));
      const existingUsers = await store.find('users', { restaurantId: targetRest });
      if (existingUsers.length >= maxStaff) {
        return res.status(403).json({
          error: `Plan limit reached: ${plan?.name || rest?.subscriptionPlan || 'Starter'} allows up to ${maxStaff} staff user(s). Please upgrade.`,
        });
      }
    }

    const user = await store.insert('users', {
      id: store.newId('usr'),
      name: String(name).trim(),
      email: normalizedEmail,
      phone,
      role,
      restaurantId: targetRest,
      branchId: branchId || null,
      passwordHash: await bcrypt.hash(String(password), 10),
      active: active !== false,
    });
    const { passwordHash, ...safeUser } = user;
    await logAudit(req, 'ADMIN_USER_CREATED', 'users', user.id, { email: user.email, role });
    res.status(201).json(safeUser);
  } catch (err) {
    next(err);
  }
});

// PUT /api/admin/users/:id
router.put('/users/:id', async (req, res, next) => {
  try {
    const target = await store.findOne('users', { id: req.params.id });
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (req.user.role !== 'super_admin' && target.restaurantId !== req.tenantId) {
      return res.status(403).json({ error: 'Cannot modify user from another restaurant' });
    }
    if (req.body.role === 'super_admin' && req.user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Only super admin can assign super_admin role' });
    }

    const patch = {};
    for (const k of ['name', 'phone', 'role', 'branchId', 'active']) {
      if (req.body[k] !== undefined) patch[k] = req.body[k];
    }
    if (req.user.role === 'super_admin' && req.body.restaurantId !== undefined) {
      patch.restaurantId = req.body.restaurantId || null;
    }
    if (req.body.email !== undefined) {
      const normalizedEmail = String(req.body.email).trim().toLowerCase();
      if (normalizedEmail !== target.email) {
        const dup = await store.findOne('users', { email: normalizedEmail });
        if (dup) return res.status(409).json({ error: 'Email already exists' });
        patch.email = normalizedEmail;
      }
    }

    const updated = await store.update('users', { id: target.id }, patch);
    const { passwordHash, ...safeUser } = updated;
    await logAudit(req, 'ADMIN_USER_UPDATED', 'users', target.id, patch);
    res.json(safeUser);
  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/users/:id/password
router.patch('/users/:id/password', async (req, res, next) => {
  try {
    const { password } = req.body || {};
    if (!password || String(password).length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }
    const target = await store.findOne('users', { id: req.params.id });
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (req.user.role !== 'super_admin' && target.restaurantId !== req.tenantId) {
      return res.status(403).json({ error: 'Cannot reset password for user from another restaurant' });
    }
    await store.update('users', { id: target.id }, {
      passwordHash: await bcrypt.hash(String(password), 10),
    });
    await logAudit(req, 'ADMIN_PASSWORD_RESET', 'users', target.id, { email: target.email });
    res.json({ updated: true });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/admin/users/:id
router.delete('/users/:id', async (req, res, next) => {
  try {
    if (req.params.id === req.user.id) {
      return res.status(400).json({ error: 'Cannot delete your own logged-in account' });
    }
    const target = await store.findOne('users', { id: req.params.id });
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (req.user.role !== 'super_admin' && target.restaurantId !== req.tenantId) {
      return res.status(403).json({ error: 'Cannot delete user from another restaurant' });
    }
    await store.remove('users', { id: target.id });
    await logAudit(req, 'ADMIN_USER_DELETED', 'users', target.id, { email: target.email });
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/audit-logs (requires audit_logs plan feature for non-super-admin)
router.get('/audit-logs', requirePlanFeature('audit_logs'), async (req, res, next) => {
  try {
    const isSuper = req.user.role === 'super_admin';
    const filter = isSuper && req.query.all === 'true'
      ? {}
      : (req.tenantId ? { restaurantId: req.tenantId } : {});
    const logs = await store.find('audit_logs', filter);
    logs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    res.json(logs.slice(0, Number(req.query.limit) || 150));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
