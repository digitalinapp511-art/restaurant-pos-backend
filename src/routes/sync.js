const express = require('express');
const { store } = require('../db/store');
const { authenticate, tenantFilter } = require('../middleware/auth');
const { calculateInvoiceTotals, nextInvoiceNumber, nextKotNumber } = require('../utils/invoice');
const { requirePlanFeature } = require('../utils/planFeatures');

const router = express.Router();
router.use(authenticate);
router.use(requirePlanFeature('offline_sync'));

// POST /api/sync (reconcile offline-created orders & invoices idempotently)
router.post('/', async (req, res, next) => {
  try {
    const { operations = [] } = req.body || {};
    const results = [];
    for (const op of operations) {
      const { localId, type, payload } = op || {};
      try {
        if (type === 'create_order') {
          const existing = await store.findOne('orders', tenantFilter(req, { id: localId }));
          if (existing) {
            results.push({ localId, status: 'already_synced', serverId: existing.id });
            continue;
          }
          const order = await store.insert('orders', {
            id: localId || store.newId('ord'),
            restaurantId: req.tenantId,
            branchId: req.branchId,
            orderNumber: payload.orderNumber || `OFF-${Date.now().toString().slice(-4)}`,
            orderType: payload.orderType || 'counter',
            tableId: payload.tableId || null,
            tableNumber: payload.tableNumber || 'COUNTER',
            customerName: payload.customerName || 'Walk-in Guest',
            waiterId: req.user.id,
            waiterName: req.user.name,
            status: payload.status || 'pending',
            items: payload.items || [],
            subtotal: payload.subtotal || 0,
            billed: Boolean(payload.billed),
            syncedFromOffline: true,
          });
          const existingKots = await store.find('kot', tenantFilter(req));
          await store.insert('kot', {
            id: store.newId('kot'),
            restaurantId: req.tenantId,
            branchId: req.branchId,
            kotNumber: nextKotNumber(existingKots),
            orderId: order.id,
            orderNumber: order.orderNumber,
            tableNumber: order.tableNumber,
            orderType: order.orderType,
            status: 'new',
            items: order.items,
            notes: 'Synced from offline queue',
          });
          results.push({ localId, status: 'synced', serverId: order.id });
        } else if (type === 'create_invoice') {
          const existing = await store.findOne('invoices', tenantFilter(req, { id: localId }));
          if (existing) {
            results.push({ localId, status: 'already_synced', serverId: existing.id });
            continue;
          }
          const existingInvoices = await store.find('invoices', tenantFilter(req));
          const totals = calculateInvoiceTotals({
            items: payload.items || [],
            discountType: payload.discountType || 'flat',
            discountValue: payload.discountValue || 0,
            serviceChargePercent: payload.serviceChargePercent || 0,
            gstPercent: payload.gstPercent ?? 5,
          });
          const inv = await store.insert('invoices', {
            id: localId || store.newId('inv'),
            restaurantId: req.tenantId,
            branchId: req.branchId,
            invoiceNumber: payload.invoiceNumber || nextInvoiceNumber(existingInvoices),
            orderType: payload.orderType || 'counter',
            tableNumber: payload.tableNumber || 'COUNTER',
            customerName: payload.customerName || 'Walk-in Guest',
            cashierId: req.user.id,
            cashierName: req.user.name,
            items: payload.items || [],
            ...totals,
            paidAmount: payload.paidAmount ?? totals.grandTotal,
            balanceDue: Math.max(0, totals.grandTotal - (payload.paidAmount ?? totals.grandTotal)),
            paymentStatus: payload.paymentStatus || 'paid',
            syncedFromOffline: true,
          });
          if (payload.paymentMethod) {
            await store.insert('payments', {
              id: store.newId('pay'),
              restaurantId: req.tenantId,
              branchId: req.branchId,
              invoiceId: inv.id,
              invoiceNumber: inv.invoiceNumber,
              method: payload.paymentMethod,
              amount: inv.paidAmount,
              reference: 'OFFLINE-SYNC',
              receivedBy: req.user.name,
              status: 'completed',
            });
          }
          results.push({ localId, status: 'synced', serverId: inv.id });
        } else {
          results.push({ localId, status: 'ignored' });
        }
      } catch (e) {
        results.push({ localId, status: 'error', error: e.message });
      }
    }
    res.json({ syncedCount: results.filter((r) => r.status === 'synced').length, results });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
