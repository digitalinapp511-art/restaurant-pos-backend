const express = require('express');
const { store } = require('../db/store');
const { authenticate, authorize, tenantFilter } = require('../middleware/auth');
const { nextKotNumber } = require('../utils/invoice');
const { logAudit } = require('../utils/audit');

const router = express.Router();
router.use(authenticate);

// GET /api/kot
router.get('/', authorize('kot:read'), async (req, res, next) => {
  try {
    let kots = await store.find('kot', tenantFilter(req, {}, { includeBranch: true }));
    if (req.query.status) kots = kots.filter((k) => k.status === req.query.status);
    kots.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    res.json(kots);
  } catch (err) {
    next(err);
  }
});

// POST /api/kot
router.post('/', authorize('kot:write'), async (req, res, next) => {
  try {
    const { orderId, items, tableNumber, orderType = 'dine_in', notes = '' } = req.body || {};
    let order = null;
    if (orderId) {
      order = await store.findOne('orders', tenantFilter(req, { id: orderId }));
    }
    const existingKots = await store.find('kot', tenantFilter(req));
    const kot = await store.insert('kot', {
      id: store.newId('kot'),
      restaurantId: req.tenantId,
      branchId: req.branchId,
      kotNumber: nextKotNumber(existingKots),
      orderId: order?.id || orderId || null,
      orderNumber: order?.orderNumber || 'MANUAL',
      tableNumber: tableNumber || order?.tableNumber || 'COUNTER',
      orderType: order?.orderType || orderType,
      status: 'new',
      items: items || order?.items || [],
      notes,
    });
    await logAudit(req, 'KOT_CREATED', 'kot', kot.id, { kotNumber: kot.kotNumber });
    req.app.get('io')?.to(req.tenantId).emit('kot:created', kot);
    res.status(201).json(kot);
  } catch (err) {
    next(err);
  }
});

// PATCH /api/kot/:id/status (Diagram 2: new -> accepted -> preparing -> ready -> served)
router.patch('/:id/status', authorize('kot:write'), async (req, res, next) => {
  try {
    const { status } = req.body || {};
    if (!['new', 'accepted', 'preparing', 'ready', 'served', 'cancelled'].includes(status)) {
      return res.status(400).json({ error: 'Invalid KOT status' });
    }
    const updated = await store.update('kot', tenantFilter(req, { id: req.params.id }), { status });
    if (!updated) return res.status(404).json({ error: 'KOT not found' });

    if (updated.orderId) {
      const orderStatus = status === 'new' ? 'pending' : status;
      const ord = await store.update('orders', tenantFilter(req, { id: updated.orderId }), {
        status: orderStatus,
      });
      if (ord) req.app.get('io')?.to(req.tenantId).emit('order:updated', ord);
    }

    const io = req.app.get('io');
    io?.to(req.tenantId).emit('kot:updated', updated);
    if (status === 'ready') {
      io?.to(req.tenantId).emit('waiter:notification', {
        kotId: updated.id,
        kotNumber: updated.kotNumber,
        orderId: updated.orderId,
        orderNumber: updated.orderNumber,
        tableNumber: updated.tableNumber,
        message: `${updated.kotNumber} (${updated.tableNumber}) is ready to serve!`,
        timestamp: new Date().toISOString(),
      });
    }
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
