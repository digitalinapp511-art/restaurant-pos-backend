const express = require('express');
const bcrypt = require('bcryptjs');
const { store } = require('../db/store');
const { authenticate, authorize, tenantFilter } = require('../middleware/auth');
const { round2 } = require('../utils/invoice');
const { logAudit } = require('../utils/audit');

const router = express.Router();
router.use(authenticate);

// GET /api/staff
router.get('/', authorize('staff:read'), async (req, res, next) => {
  try {
    const users = await store.find('users', tenantFilter(req));
    const safeUsers = users.map(({ passwordHash, ...rest }) => rest);
    const attendance = await store.find('attendance', tenantFilter(req, {}, { includeBranch: true }));
    const invoices = await store.find('invoices', tenantFilter(req, {}, { includeBranch: true }));
    const logs = await store.find('audit_logs', tenantFilter(req));
    logs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));

    const cashierSalesMap = {};
    for (const inv of invoices) {
      const name = inv.cashierName || 'Unknown';
      if (!cashierSalesMap[name]) cashierSalesMap[name] = { cashierName: name, bills: 0, totalSales: 0 };
      cashierSalesMap[name].bills += 1;
      cashierSalesMap[name].totalSales = round2(cashierSalesMap[name].totalSales + Number(inv.grandTotal || 0));
    }

    res.json({
      staff: safeUsers,
      attendance,
      cashierSales: Object.values(cashierSalesMap),
      auditLogs: logs.slice(0, 40),
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/staff
router.post('/', authorize('staff:write'), async (req, res, next) => {
  try {
    const { name, email, phone, role = 'waiter', password = 'password123' } = req.body || {};
    if (!name || !email) return res.status(400).json({ error: 'Name and email are required' });
    const normalizedEmail = String(email).trim().toLowerCase();
    const existing = await store.findOne('users', { email: normalizedEmail });
    if (existing) return res.status(409).json({ error: 'Email already exists' });

    const user = await store.insert('users', {
      id: store.newId('usr'),
      name: name.trim(),
      email: normalizedEmail,
      phone: phone || '',
      role,
      restaurantId: req.tenantId,
      branchId: req.branchId,
      passwordHash: await bcrypt.hash(String(password), 10),
      active: true,
    });
    const { passwordHash, ...safeUser } = user;
    await logAudit(req, 'STAFF_ADDED', 'users', user.id, { name: user.name, role });
    res.status(201).json(safeUser);
  } catch (err) {
    next(err);
  }
});

// POST /api/staff/attendance
router.post('/attendance', authorize('staff:read'), async (req, res, next) => {
  try {
    const { userId, action = 'check_in' } = req.body || {};
    const targetId = userId || req.user.id;
    const staffUser = await store.findOne('users', tenantFilter(req, { id: targetId }));
    if (!staffUser) return res.status(404).json({ error: 'Staff member not found' });

    const today = new Date().toISOString().slice(0, 10);
    const timeStr = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
    const existing = await store.findOne('attendance', {
      restaurantId: req.tenantId,
      userId: targetId,
      date: today,
    });

    if (action === 'check_out' && existing) {
      const updated = await store.update('attendance', { id: existing.id }, { checkOut: timeStr });
      return res.json(updated);
    }
    if (existing) return res.json(existing);

    const record = await store.insert('attendance', {
      id: store.newId('att'),
      restaurantId: req.tenantId,
      branchId: req.branchId,
      userId: staffUser.id,
      userName: staffUser.name,
      role: staffUser.role,
      date: today,
      checkIn: timeStr,
      checkOut: null,
      status: 'present',
    });
    res.status(201).json(record);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
