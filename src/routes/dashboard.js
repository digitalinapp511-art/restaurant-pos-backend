const express = require('express');
const { store } = require('../db/store');
const { authenticate, authorize, tenantFilter } = require('../middleware/auth');
const { round2 } = require('../utils/invoice');

const router = express.Router();
router.use(authenticate);

// GET /api/dashboard
router.get('/', authorize('dashboard:read'), async (req, res, next) => {
  try {
    const orders = await store.find('orders', tenantFilter(req, {}, { includeBranch: true }));
    const invoices = await store.find('invoices', tenantFilter(req, {}, { includeBranch: true }));
    const tables = await store.find('tables', tenantFilter(req, {}, { includeBranch: true }));
    const kots = await store.find('kot', tenantFilter(req, {}, { includeBranch: true }));
    const inventory = await store.find('inventory', tenantFilter(req, {}, { includeBranch: true }));

    const todayKey = new Date().toISOString().slice(0, 10);
    const todayInvoices = invoices.filter((i) => String(i.createdAt || '').slice(0, 10) === todayKey);
    const todaySales = round2(todayInvoices.reduce((s, i) => s + Number(i.grandTotal || 0), 0));
    const totalSales = round2(invoices.reduce((s, i) => s + Number(i.grandTotal || 0), 0));
    const pendingOrders = orders.filter((o) =>
      ['pending', 'accepted', 'preparing', 'ready', 'served'].includes(o.status)
    ).length;
    const completedOrders = orders.filter((o) => o.status === 'completed').length;
    const cancelledOrders = orders.filter((o) => o.status === 'cancelled').length;

    const tableStatus = {
      total: tables.length,
      available: tables.filter((t) => t.status === 'available').length,
      occupied: tables.filter((t) => t.status === 'occupied').length,
      reserved: tables.filter((t) => t.status === 'reserved').length,
    };

    const activeKots = kots.filter((k) => ['new', 'accepted', 'preparing', 'ready'].includes(k.status)).length;
    const lowStockAlerts = inventory.filter((i) => Number(i.quantity) <= Number(i.minStock || 0));

    res.json({
      todaySales,
      totalSales,
      todayInvoiceCount: todayInvoices.length,
      totalOrders: orders.length,
      pendingOrders,
      completedOrders,
      cancelledOrders,
      activeKots,
      tableStatus,
      lowStockAlerts,
      recentOrders: orders
        .slice()
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
        .slice(0, 6),
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
