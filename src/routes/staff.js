const express = require('express');
const bcrypt = require('bcryptjs');
const { store } = require('../db/store');
const { authenticate, authorize, tenantFilter } = require('../middleware/auth');
const { round2 } = require('../utils/invoice');
const { logAudit } = require('../utils/audit');
const { findMatchingPlan, requirePlanFeature } = require('../utils/planFeatures');

const router = express.Router();
router.use(authenticate);

function getDutyConfig(restaurant) {
  const dutyHours = Number(restaurant?.dutyHours) > 0 ? Number(restaurant.dutyHours) : 8;
  const shortLeaveMinHours =
    Number(restaurant?.shortLeaveMinHours) > 0 ? Number(restaurant.shortLeaveMinHours) : Math.max(1, dutyHours - 2);
  const halfDayMinHours =
    Number(restaurant?.halfDayMinHours) > 0 ? Number(restaurant.halfDayMinHours) : Math.max(0.5, dutyHours / 2);
  return { dutyHours, shortLeaveMinHours, halfDayMinHours };
}

function calculateDutyResult(checkInIso, checkOutIso, restaurant) {
  const { dutyHours, shortLeaveMinHours, halfDayMinHours } = getDutyConfig(restaurant);
  if (!checkInIso || !checkOutIso) {
    return { workedMinutes: 0, workedHours: 0, workedLabel: '-', requiredHours: dutyHours, status: 'present' };
  }
  const start = new Date(checkInIso).getTime();
  const end = new Date(checkOutIso).getTime();
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start) {
    return { workedMinutes: 0, workedHours: 0, workedLabel: '0h 0m', requiredHours: dutyHours, status: 'absent' };
  }
  const workedMinutes = Math.round((end - start) / 60000);
  const workedHours = round2(workedMinutes / 60);
  const hrs = Math.floor(workedMinutes / 60);
  const mins = workedMinutes % 60;
  const workedLabel = `${hrs}h ${mins}m`;

  let status = 'present';
  if (workedHours >= dutyHours) status = 'present';
  else if (workedHours >= shortLeaveMinHours) status = 'short_leave';
  else if (workedHours >= halfDayMinHours) status = 'half_day';
  else status = 'absent';

  return { workedMinutes, workedHours, workedLabel, requiredHours: dutyHours, status };
}

// GET /api/staff
router.get('/', authorize('staff:read'), async (req, res, next) => {
  try {
    const users = await store.find('users', tenantFilter(req));
    const safeUsers = users.map(({ passwordHash, ...rest }) => rest);
    const attendance = await store.find('attendance', tenantFilter(req));
    attendance.sort((a, b) => `${b.date} ${b.checkIn || ''}`.localeCompare(`${a.date} ${a.checkIn || ''}`));
    const payouts = await store.find('payouts', tenantFilter(req));
    payouts.sort((a, b) => String(b.createdAt || b.date).localeCompare(String(a.createdAt || a.date)));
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

    const restaurant = req.tenantId ? await store.findOne('restaurants', { id: req.tenantId }) : null;
    res.json({
      staff: safeUsers,
      attendance,
      payouts,
      dutyConfig: getDutyConfig(restaurant),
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
    const { name, email, phone, role = 'waiter', password, branchId } = req.body || {};
    if (!name || !email) return res.status(400).json({ error: 'Name and email are required' });
    if (!password || String(password).length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }
    if (role === 'super_admin' && req.user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Only super admin can assign super_admin role' });
    }
    const normalizedEmail = String(email).trim().toLowerCase();
    const existing = await store.findOne('users', { email: normalizedEmail });
    if (existing) return res.status(409).json({ error: 'Email already exists' });

    if (req.user.role !== 'super_admin' && req.tenantId) {
      const rest = await store.findOne('restaurants', { id: req.tenantId });
      const plans = await store.find('subscriptions');
      const plan = findMatchingPlan(plans, rest?.subscriptionPlan);
      const maxStaff = Number(plan?.maxStaff || (String(rest?.subscriptionPlan || '').toLowerCase().includes('enterprise') ? 200 : String(rest?.subscriptionPlan || '').toLowerCase().includes('pro') ? 25 : 5));
      const existingUsers = await store.find('users', { restaurantId: req.tenantId });
      if (existingUsers.length >= maxStaff) {
        return res.status(403).json({
          error: `Plan limit reached: ${plan?.name || rest?.subscriptionPlan || 'Starter'} allows up to ${maxStaff} staff user(s).`,
        });
      }
    }

    const user = await store.insert('users', {
      id: store.newId('usr'),
      name: name.trim(),
      email: normalizedEmail,
      phone: phone || '',
      role,
      restaurantId: req.tenantId,
      branchId: branchId || req.branchId,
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

// PUT /api/staff/:id (update name, phone, role, branchId, active)
router.put('/:id', authorize('staff:write'), async (req, res, next) => {
  try {
    const target = await store.findOne('users', tenantFilter(req, { id: req.params.id }));
    if (!target) return res.status(404).json({ error: 'Staff member not found' });
    if (req.body.role === 'super_admin' && req.user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Only super admin can assign super_admin role' });
    }
    const patch = {};
    for (const k of ['name', 'phone', 'role', 'branchId', 'active']) {
      if (req.body[k] !== undefined) patch[k] = req.body[k];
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
    await logAudit(req, 'STAFF_UPDATED', 'users', target.id, patch);
    res.json(safeUser);
  } catch (err) {
    next(err);
  }
});

// PATCH /api/staff/:id/password
router.patch('/:id/password', authorize('staff:write'), async (req, res, next) => {
  try {
    const { password } = req.body || {};
    if (!password || String(password).length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }
    const target = await store.findOne('users', tenantFilter(req, { id: req.params.id }));
    if (!target) return res.status(404).json({ error: 'Staff member not found' });
    await store.update('users', { id: target.id }, {
      passwordHash: await bcrypt.hash(String(password), 10),
    });
    await logAudit(req, 'STAFF_PASSWORD_RESET', 'users', target.id, { email: target.email });
    res.json({ updated: true });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/staff/:id
router.delete('/:id', authorize('staff:write'), async (req, res, next) => {
  try {
    if (req.params.id === req.user.id) {
      return res.status(400).json({ error: 'Cannot delete your own logged-in account' });
    }
    const ok = await store.remove('users', tenantFilter(req, { id: req.params.id }));
    if (!ok) return res.status(404).json({ error: 'Staff member not found' });
    await logAudit(req, 'STAFF_DELETED', 'users', req.params.id, {});
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

// GET /api/staff/attendance/me (any logged-in staff checks their own attendance)
router.get('/attendance/me', requirePlanFeature('attendance_payouts'), async (req, res, next) => {
  try {
    const records = await store.find('attendance', {
      restaurantId: req.tenantId,
      userId: req.user.id,
    });
    records.sort((a, b) => String(b.date).localeCompare(String(a.date)));
    const today = new Date().toISOString().slice(0, 10);
    const todayRecord = records.find((r) => r.date === today) || null;
    const restaurant = req.tenantId ? await store.findOne('restaurants', { id: req.tenantId }) : null;
    res.json({ today: todayRecord, dutyConfig: getDutyConfig(restaurant), history: records.slice(0, 30) });
  } catch (err) {
    next(err);
  }
});

// GET /api/staff/attendance (admin/manager views attendance list, optional ?date=YYYY-MM-DD)
router.get('/attendance', authorize('staff:read'), requirePlanFeature('attendance_payouts'), async (req, res, next) => {
  try {
    const filter = tenantFilter(req, {}, { includeBranch: true });
    if (req.query.date) filter.date = String(req.query.date);
    if (req.query.userId) filter.userId = String(req.query.userId);
    const records = await store.find('attendance', filter);
    records.sort((a, b) => `${b.date} ${b.checkIn || ''}`.localeCompare(`${a.date} ${a.checkIn || ''}`));
    res.json(records);
  } catch (err) {
    next(err);
  }
});

// POST /api/staff/attendance/self (any logged-in staff marks own check-in / check-out)
router.post('/attendance/self', requirePlanFeature('attendance_payouts'), async (req, res, next) => {
  try {
    const { action = 'check_in', notes = '' } = req.body || {};
    if (!['check_in', 'check_out'].includes(action)) {
      return res.status(400).json({ error: 'action must be check_in or check_out' });
    }
    const nowIso = new Date().toISOString();
    const today = nowIso.slice(0, 10);
    const timeStr = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
    const restaurant = req.tenantId ? await store.findOne('restaurants', { id: req.tenantId }) : null;
    const existing = await store.findOne('attendance', {
      restaurantId: req.tenantId,
      userId: req.user.id,
      date: today,
    });

    if (action === 'check_out') {
      if (!existing) {
        return res.status(400).json({ error: 'Please check in first before checking out.' });
      }
      const calc = calculateDutyResult(existing.checkInAt || existing.createdAt, nowIso, restaurant);
      const updated = await store.update('attendance', { id: existing.id }, {
        checkOut: timeStr,
        checkOutAt: nowIso,
        workedMinutes: calc.workedMinutes,
        workedHours: calc.workedHours,
        workedLabel: calc.workedLabel,
        requiredHours: calc.requiredHours,
        status: calc.status,
        notes: notes || existing.notes || '',
      });
      await logAudit(req, 'STAFF_CHECK_OUT', 'attendance', existing.id, {
        userName: req.user.name,
        workedLabel: calc.workedLabel,
        status: calc.status,
      });
      return res.json(updated);
    }

    if (existing) return res.json(existing);

    const duty = getDutyConfig(restaurant);
    const record = await store.insert('attendance', {
      id: store.newId('att'),
      restaurantId: req.tenantId,
      branchId: req.branchId,
      userId: req.user.id,
      userName: req.user.name,
      role: req.user.role,
      date: today,
      checkIn: timeStr,
      checkInAt: nowIso,
      checkOut: null,
      checkOutAt: null,
      workedMinutes: 0,
      workedHours: 0,
      workedLabel: '-',
      requiredHours: duty.dutyHours,
      status: 'present',
      notes,
    });
    await logAudit(req, 'STAFF_CHECK_IN', 'attendance', record.id, { userName: req.user.name, date: today });
    res.status(201).json(record);
  } catch (err) {
    next(err);
  }
});

// POST /api/staff/attendance (admin/manager marks any staff check_in | check_out | absent | half_day | leave)
router.post('/attendance', authorize('staff:read'), requirePlanFeature('attendance_payouts'), async (req, res, next) => {
  try {
    const { userId, action = 'check_in', date, notes = '' } = req.body || {};
    const targetId = userId || req.user.id;
    const staffUser = await store.findOne('users', tenantFilter(req, { id: targetId }));
    if (!staffUser) return res.status(404).json({ error: 'Staff member not found' });

    const nowIso = new Date().toISOString();
    const targetDate = date || nowIso.slice(0, 10);
    const timeStr = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
    const restaurant = await store.findOne('restaurants', { id: staffUser.restaurantId || req.tenantId });
    const duty = getDutyConfig(restaurant);
    const existing = await store.findOne('attendance', {
      restaurantId: staffUser.restaurantId || req.tenantId,
      userId: targetId,
      date: targetDate,
    });

    if (action === 'check_out') {
      if (existing) {
        const calc = calculateDutyResult(existing.checkInAt || existing.createdAt, nowIso, restaurant);
        const updated = await store.update('attendance', { id: existing.id }, {
          checkOut: timeStr,
          checkOutAt: nowIso,
          workedMinutes: calc.workedMinutes,
          workedHours: calc.workedHours,
          workedLabel: calc.workedLabel,
          requiredHours: calc.requiredHours,
          status: calc.status,
          notes: notes || existing.notes || '',
        });
        return res.json(updated);
      }
      const record = await store.insert('attendance', {
        id: store.newId('att'),
        restaurantId: staffUser.restaurantId || req.tenantId,
        branchId: staffUser.branchId || req.branchId,
        userId: staffUser.id,
        userName: staffUser.name,
        role: staffUser.role,
        date: targetDate,
        checkIn: '-',
        checkOut: timeStr,
        checkOutAt: nowIso,
        workedHours: 0,
        workedLabel: '-',
        requiredHours: duty.dutyHours,
        status: 'present',
        notes,
      });
      return res.status(201).json(record);
    }

    if (['absent', 'half_day', 'short_leave', 'leave'].includes(action)) {
      if (existing) {
        const updated = await store.update('attendance', { id: existing.id }, {
          status: action,
          notes: notes || existing.notes || '',
        });
        return res.json(updated);
      }
      const record = await store.insert('attendance', {
        id: store.newId('att'),
        restaurantId: staffUser.restaurantId || req.tenantId,
        branchId: staffUser.branchId || req.branchId,
        userId: staffUser.id,
        userName: staffUser.name,
        role: staffUser.role,
        date: targetDate,
        checkIn: '-',
        checkOut: null,
        workedHours: 0,
        workedLabel: '-',
        requiredHours: duty.dutyHours,
        status: action,
        notes,
      });
      await logAudit(req, `ATTENDANCE_${action.toUpperCase()}`, 'attendance', record.id, { userName: staffUser.name, date: targetDate });
      return res.status(201).json(record);
    }

    // Default: check_in / present
    if (existing) {
      const updated = await store.update('attendance', { id: existing.id }, {
        status: 'present',
        checkIn: existing.checkIn && existing.checkIn !== '-' ? existing.checkIn : timeStr,
        checkInAt: existing.checkInAt || nowIso,
        notes: notes || existing.notes || '',
      });
      return res.json(updated);
    }

    const record = await store.insert('attendance', {
      id: store.newId('att'),
      restaurantId: staffUser.restaurantId || req.tenantId,
      branchId: staffUser.branchId || req.branchId,
      userId: staffUser.id,
      userName: staffUser.name,
      role: staffUser.role,
      date: targetDate,
      checkIn: timeStr,
      checkInAt: nowIso,
      checkOut: null,
      checkOutAt: null,
      workedHours: 0,
      workedLabel: '-',
      requiredHours: duty.dutyHours,
      status: 'present',
      notes,
    });
    await logAudit(req, 'ATTENDANCE_MARKED', 'attendance', record.id, { userName: staffUser.name, date: targetDate });
    res.status(201).json(record);
  } catch (err) {
    next(err);
  }
});

// GET /api/staff/payouts/me (any logged-in staff views ONLY their own payouts)
router.get('/payouts/me', requirePlanFeature('attendance_payouts'), async (req, res, next) => {
  try {
    const payouts = await store.find('payouts', {
      restaurantId: req.tenantId,
      userId: req.user.id,
    });
    payouts.sort((a, b) => String(b.createdAt || b.date).localeCompare(String(a.createdAt || a.date)));
    res.json(payouts);
  } catch (err) {
    next(err);
  }
});

// GET /api/staff/payouts (strictly scoped to THIS restaurant)
router.get('/payouts', authorize('staff:read'), requirePlanFeature('attendance_payouts'), async (req, res, next) => {
  try {
    const filter = tenantFilter(req);
    if (req.query.userId) filter.userId = String(req.query.userId);
    if (req.query.month) filter.month = String(req.query.month);
    const payouts = await store.find('payouts', filter);
    payouts.sort((a, b) => String(b.createdAt || b.date).localeCompare(String(a.createdAt || a.date)));
    res.json(payouts);
  } catch (err) {
    next(err);
  }
});

// POST /api/staff/payouts (record salary / advance / bonus / tip payout for staff of THIS restaurant)
router.post('/payouts', authorize('staff:write'), requirePlanFeature('attendance_payouts'), async (req, res, next) => {
  try {
    const {
      userId,
      amount,
      type = 'salary',
      method = 'cash',
      month,
      date,
      reference = '',
      notes = '',
      addToExpenses = true,
    } = req.body || {};

    if (!userId || amount === undefined || Number(amount) <= 0) {
      return res.status(400).json({ error: 'Staff member and positive amount are required' });
    }
    if (!['salary', 'advance', 'bonus', 'tip', 'deduction'].includes(type)) {
      return res.status(400).json({ error: 'Invalid payout type' });
    }

    const staffUser = await store.findOne('users', tenantFilter(req, { id: userId }));
    if (!staffUser) {
      return res.status(404).json({ error: 'Staff member not found in this restaurant' });
    }

    const payDate = date || new Date().toISOString().slice(0, 10);
    const payMonth = month || payDate.slice(0, 7);
    const payAmount = round2(Number(amount));

    const payout = await store.insert('payouts', {
      id: store.newId('pout'),
      restaurantId: staffUser.restaurantId || req.tenantId,
      branchId: staffUser.branchId || req.branchId,
      userId: staffUser.id,
      userName: staffUser.name,
      role: staffUser.role,
      amount: payAmount,
      type,
      method,
      month: payMonth,
      date: payDate,
      reference,
      notes,
      paidBy: req.user.name,
      status: 'paid',
    });

    // Optionally mirror into restaurant expenses so P&L profit reflects staff payouts
    if (addToExpenses && type !== 'deduction') {
      await store.insert('expenses', {
        id: store.newId('exp'),
        restaurantId: payout.restaurantId,
        branchId: payout.branchId,
        title: `Staff ${type.toUpperCase()} - ${staffUser.name} (${payMonth})`,
        category: 'Staff Payout',
        amount: payAmount,
        date: payDate,
        notes: notes || `Paid via ${String(method).toUpperCase()}`,
        payoutId: payout.id,
      });
    }

    await logAudit(req, 'STAFF_PAYOUT_RECORDED', 'payouts', payout.id, {
      userName: staffUser.name,
      type,
      amount: payAmount,
      method,
    });
    res.status(201).json(payout);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/staff/payouts/:id
router.delete('/payouts/:id', authorize('staff:write'), requirePlanFeature('attendance_payouts'), async (req, res, next) => {
  try {
    const existing = await store.findOne('payouts', tenantFilter(req, { id: req.params.id }));
    if (!existing) return res.status(404).json({ error: 'Payout not found' });
    await store.remove('payouts', { id: existing.id });
    // Remove mirrored expense if it exists
    const linkedExp = await store.findOne('expenses', { payoutId: existing.id, restaurantId: existing.restaurantId });
    if (linkedExp) {
      await store.remove('expenses', { id: linkedExp.id });
    }
    await logAudit(req, 'STAFF_PAYOUT_DELETED', 'payouts', existing.id, { userName: existing.userName, amount: existing.amount });
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
module.exports.getDutyConfig = getDutyConfig;
module.exports.calculateDutyResult = calculateDutyResult;
