const express = require('express');
const { store } = require('../db/store');
const { authenticate, authorize, tenantFilter } = require('../middleware/auth');
const { round2 } = require('../utils/invoice');

const router = express.Router();
router.use(authenticate);

// GET /api/reports/sales
router.get('/sales', authorize('reports:read'), async (req, res, next) => {
  try {
    const invoices = await store.find('invoices', tenantFilter(req, {}, { includeBranch: true }));
    const orders = await store.find('orders', tenantFilter(req, {}, { includeBranch: true }));
    const payments = await store.find('payments', tenantFilter(req, {}, { includeBranch: true }));
    const expenses = await store.find('expenses', tenantFilter(req, {}, { includeBranch: true }));
    const purchases = await store.find('purchases', tenantFilter(req, {}, { includeBranch: true }));

    const grossSales = round2(invoices.reduce((s, i) => s + Number(i.grandTotal || 0), 0));
    const subtotalSales = round2(invoices.reduce((s, i) => s + Number(i.subtotal || 0), 0));
    const totalGst = round2(invoices.reduce((s, i) => s + Number(i.gstAmount || 0), 0));
    const totalCgst = round2(invoices.reduce((s, i) => s + Number(i.cgstAmount || 0), 0));
    const totalSgst = round2(invoices.reduce((s, i) => s + Number(i.sgstAmount || 0), 0));
    const totalDiscounts = round2(invoices.reduce((s, i) => s + Number(i.discountAmount || 0), 0));
    const totalExpenses = round2(expenses.reduce((s, e) => s + Number(e.amount || 0), 0));
    const totalPurchases = round2(purchases.reduce((s, p) => s + Number(p.totalCost || 0), 0));
    const estimatedProfit = round2(subtotalSales - totalDiscounts - totalExpenses - totalPurchases * 0.35);

    const paymentBreakdown = {};
    for (const p of payments) {
      if (p.status === 'refunded') continue;
      const m = (p.method || 'cash').toUpperCase();
      paymentBreakdown[m] = round2((paymentBreakdown[m] || 0) + Number(p.amount || 0));
    }

    const itemMap = {};
    for (const inv of invoices) {
      for (const it of inv.items || []) {
        const key = it.name;
        if (!itemMap[key]) itemMap[key] = { name: key, quantity: 0, revenue: 0 };
        const q = Number(it.quantity || 1);
        itemMap[key].quantity += q;
        itemMap[key].revenue = round2(itemMap[key].revenue + q * Number(it.unitPrice || 0));
      }
    }
    const bestSellers = Object.values(itemMap).sort((a, b) => b.revenue - a.revenue).slice(0, 10);

    const cancelledOrders = orders.filter((o) => o.status === 'cancelled');

    const dailyMap = {};
    const monthlyMap = {};
    for (const inv of invoices) {
      const day = String(inv.createdAt || '').slice(0, 10) || 'today';
      const month = day.slice(0, 7) || 'current';
      dailyMap[day] = round2((dailyMap[day] || 0) + Number(inv.grandTotal || 0));
      monthlyMap[month] = round2((monthlyMap[month] || 0) + Number(inv.grandTotal || 0));
    }

    res.json({
      summary: {
        invoiceCount: invoices.length,
        grossSales,
        subtotalSales,
        totalDiscounts,
        totalGst,
        totalCgst,
        totalSgst,
        totalExpenses,
        totalPurchases,
        estimatedProfit,
        cancelledCount: cancelledOrders.length,
      },
      paymentBreakdown,
      bestSellers,
      dailySales: Object.entries(dailyMap).sort(([a], [b]) => b.localeCompare(a)).map(([date, amount]) => ({ date, amount })),
      monthlySales: Object.entries(monthlyMap).sort(([a], [b]) => b.localeCompare(a)).map(([month, amount]) => ({ month, amount })),
      cancelledOrders,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
