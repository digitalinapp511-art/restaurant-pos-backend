const express = require('express');
const { store } = require('../db/store');
const { authenticate, authorize, hasPermission, tenantFilter } = require('../middleware/auth');
const { nextKotNumber, round2 } = require('../utils/invoice');
const { logAudit } = require('../utils/audit');

const router = express.Router();
router.use(authenticate);

function computeSubtotal(items = []) {
  return round2(
    items.reduce((sum, it) => {
      const unit = Number(it.unitPrice ?? it.price ?? 0);
      const addons = Array.isArray(it.addons)
        ? it.addons.reduce((a, b) => a + Number(b.price || 0), 0)
        : 0;
      return sum + (unit + addons) * Number(it.quantity ?? it.qty ?? 1);
    }, 0)
  );
}

// GET /api/orders
router.get('/', authorize('orders:read'), async (req, res, next) => {
  try {
    let orders = await store.find('orders', tenantFilter(req, {}, { includeBranch: true }));
    if (req.query.status) orders = orders.filter((o) => o.status === req.query.status);
    if (req.query.orderType) orders = orders.filter((o) => o.orderType === req.query.orderType);
    orders.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    res.json(orders);
  } catch (err) {
    next(err);
  }
});

// GET /api/orders/:id
router.get('/:id', authorize('orders:read'), async (req, res, next) => {
  try {
    const order = await store.findOne('orders', tenantFilter(req, { id: req.params.id }));
    if (!order) return res.status(404).json({ error: 'Order not found' });
    res.json(order);
  } catch (err) {
    next(err);
  }
});

// POST /api/orders (creates order, occupies table, auto-generates KOT if sendKot != false)
router.post('/', authorize('orders:write'), async (req, res, next) => {
  try {
    const {
      id: clientId,
      orderType = 'dine_in',
      tableId,
      tableNumber,
      customerId,
      customerName = 'Walk-in Guest',
      items = [],
      notes = '',
      sendKot = true,
    } = req.body || {};

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'At least one order item is required' });
    }

    const existingOrders = await store.find('orders', tenantFilter(req));
    let maxOrdSeq = 1000;
    for (const o of existingOrders) {
      const n = parseInt(String(o.orderNumber || '').replace(/\D/g, ''), 10);
      if (!Number.isNaN(n) && n > maxOrdSeq) maxOrdSeq = n;
    }
    const orderNumber = `ORD-${maxOrdSeq + 1}`;
    const normalizedItems = items.map((it) => ({
      menuItemId: it.menuItemId || it.id || '',
      name: it.name,
      variant: it.variant || '',
      quantity: Number(it.quantity ?? it.qty ?? 1),
      unitPrice: Number(it.unitPrice ?? it.price ?? 0),
      addons: Array.isArray(it.addons) ? it.addons : [],
      notes: it.notes || '',
    }));

    let resolvedTableNumber = orderType === 'counter' ? 'COUNTER' : (tableNumber || 'T1');
    if (orderType === 'dine_in' && tableId) {
      const tbl = await store.findOne('tables', tenantFilter(req, { id: tableId }));
      if (tbl) resolvedTableNumber = tbl.number;
    }

    const order = await store.insert('orders', {
      id: clientId || store.newId('ord'),
      restaurantId: req.tenantId,
      branchId: req.branchId,
      orderNumber,
      orderType,
      tableId: orderType === 'dine_in' ? (tableId || null) : null,
      tableNumber: resolvedTableNumber,
      customerId: customerId || null,
      customerName,
      waiterId: req.user.id,
      waiterName: req.user.name,
      status: 'pending',
      items: normalizedItems,
      notes,
      subtotal: computeSubtotal(normalizedItems),
      billed: false,
    });

    for (const it of normalizedItems) {
      await store.insert('order_items', {
        id: store.newId('oi'),
        restaurantId: req.tenantId,
        branchId: req.branchId,
        orderId: order.id,
        ...it,
      });
    }

    if (orderType === 'dine_in' && tableId) {
      await store.update('tables', tenantFilter(req, { id: tableId }), {
        status: 'occupied',
        activeOrderId: order.id,
      });
    }

    let createdKot = null;
    if (sendKot) {
      const existingKots = await store.find('kot', tenantFilter(req));
      createdKot = await store.insert('kot', {
        id: store.newId('kot'),
        restaurantId: req.tenantId,
        branchId: req.branchId,
        kotNumber: nextKotNumber(existingKots),
        orderId: order.id,
        orderNumber: order.orderNumber,
        tableNumber: order.tableNumber,
        orderType: order.orderType,
        status: 'new',
        items: normalizedItems,
        notes: notes || `${order.tableNumber} - New Order`,
      });
      req.app.get('io')?.to(req.tenantId).emit('kot:created', createdKot);
    }

    await logAudit(req, 'ORDER_CREATED', 'orders', order.id, {
      orderNumber: order.orderNumber,
      tableNumber: order.tableNumber,
      subtotal: order.subtotal,
    });
    req.app.get('io')?.to(req.tenantId).emit('order:created', order);

    res.status(201).json({ order, kot: createdKot });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/orders/:id/status
router.patch('/:id/status', authorize('orders:write'), async (req, res, next) => {
  try {
    const { status, cancelReason } = req.body || {};
    const valid = ['pending', 'accepted', 'preparing', 'ready', 'served', 'completed', 'cancelled'];
    if (!valid.includes(status)) {
      return res.status(400).json({ error: `Status must be one of: ${valid.join(', ')}` });
    }
    if (status === 'cancelled' && !hasPermission(req.user.role, 'orders:cancel')) {
      return res.status(403).json({
        error: `Forbidden: role '${req.user.role}' lacks permission [orders:cancel]`,
      });
    }
    const patch = { status };
    if (status === 'cancelled') patch.cancelReason = cancelReason || 'Cancelled by staff';
    const updated = await store.update('orders', tenantFilter(req, { id: req.params.id }), patch);
    if (!updated) return res.status(404).json({ error: 'Order not found' });

    if (status === 'cancelled' || status === 'completed') {
      if (updated.tableId) {
        await store.update('tables', tenantFilter(req, { id: updated.tableId }), {
          status: 'available',
          activeOrderId: null,
        });
      }
    }
    await logAudit(req, 'ORDER_STATUS_UPDATED', 'orders', updated.id, { status });
    req.app.get('io')?.to(req.tenantId).emit('order:updated', updated);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
