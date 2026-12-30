const express = require('express');
const { store } = require('../db/store');
const { authenticate, authorize, tenantFilter } = require('../middleware/auth');
const { calculateInvoiceTotals, nextInvoiceNumber, round2 } = require('../utils/invoice');
const { logAudit } = require('../utils/audit');
const { findMatchingPlan, resolveFeatureFlags } = require('../utils/planFeatures');

const router = express.Router();
router.use(authenticate);

// GET /api/billing (invoices list)
router.get('/', authorize('billing:read'), async (req, res, next) => {
  try {
    const invoices = await store.find('invoices', tenantFilter(req, {}, { includeBranch: true }));
    invoices.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    res.json(invoices);
  } catch (err) {
    next(err);
  }
});

// GET /api/billing/:id
router.get('/:id', authorize('billing:read'), async (req, res, next) => {
  try {
    const inv = await store.findOne('invoices', tenantFilter(req, { id: req.params.id }));
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });
    const payments = await store.find('payments', tenantFilter(req, { invoiceId: inv.id }));
    res.json({ ...inv, payments });
  } catch (err) {
    next(err);
  }
});

// POST /api/billing (generate invoice with GST, discount, service charge, split bill, optional payment)
router.post('/', authorize('billing:write'), async (req, res, next) => {
  try {
    const {
      id: clientId,
      orderId,
      orderType = 'counter',
      tableId,
      tableNumber,
      customerId,
      customerName = 'Walk-in Guest',
      items = [],
      discountType = 'flat',
      discountValue = 0,
      serviceChargePercent,
      gstPercent,
      splitCount = 1,
      paymentMethod, // optional immediate payment: cash | upi | card | partial
      paidAmount,
      paymentReference = '',
    } = req.body || {};

    let order = null;
    if (orderId) {
      order = await store.findOne('orders', tenantFilter(req, { id: orderId }));
    }

    const billItems = (items && items.length ? items : order?.items) || [];
    if (billItems.length === 0) {
      return res.status(400).json({ error: 'Invoice requires at least one item' });
    }

    const restaurant = await store.findOne('restaurants', { id: req.tenantId });
    const totals = calculateInvoiceTotals({
      items: billItems,
      discountType,
      discountValue,
      serviceChargePercent: serviceChargePercent ?? restaurant?.defaultServiceChargePercent ?? 0,
      gstPercent: gstPercent ?? restaurant?.defaultGstPercent ?? 5,
    });

    const existingInvoices = await store.find('invoices', tenantFilter(req));
    const invoiceNumber = nextInvoiceNumber(existingInvoices, restaurant?.invoicePrefix || 'INV');

    const resolvedPaid =
      paymentMethod === undefined || paymentMethod === null
        ? 0
        : round2(paidAmount !== undefined ? Math.min(totals.grandTotal, Number(paidAmount)) : totals.grandTotal);
    const balanceDue = round2(Math.max(0, totals.grandTotal - resolvedPaid));
    const paymentStatus = balanceDue === 0 && resolvedPaid > 0 ? 'paid' : resolvedPaid > 0 ? 'partial' : 'unpaid';

    const invoice = await store.insert('invoices', {
      id: clientId || store.newId('inv'),
      restaurantId: req.tenantId,
      branchId: req.branchId,
      invoiceNumber,
      orderId: order?.id || orderId || null,
      orderNumber: order?.orderNumber || 'DIRECT',
      orderType: order?.orderType || orderType,
      tableNumber: order?.tableNumber || tableNumber || (orderType === 'counter' ? 'COUNTER' : 'T1'),
      customerId: customerId || order?.customerId || null,
      customerName: customerName || order?.customerName || 'Walk-in Guest',
      cashierId: req.user.id,
      cashierName: req.user.name,
      items: billItems,
      ...totals,
      paidAmount: resolvedPaid,
      balanceDue,
      paymentStatus,
      splitCount: Math.max(1, Number(splitCount) || 1),
      perPersonAmount: round2(totals.grandTotal / Math.max(1, Number(splitCount) || 1)),
    });

    let payment = null;
    if (resolvedPaid > 0 && paymentMethod) {
      payment = await store.insert('payments', {
        id: store.newId('pay'),
        restaurantId: req.tenantId,
        branchId: req.branchId,
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        method: paymentMethod === 'partial' ? 'cash' : paymentMethod,
        amount: resolvedPaid,
        reference: paymentReference || String(paymentMethod).toUpperCase(),
        receivedBy: req.user.name,
        status: 'completed',
      });
    }

    if (order) {
      await store.update('orders', { id: order.id }, {
        billed: true,
        invoiceId: invoice.id,
        status: paymentStatus === 'paid' ? 'completed' : 'served',
      });
      if (order.tableId && paymentStatus === 'paid') {
        await store.update('tables', { id: order.tableId }, {
          status: 'available',
          activeOrderId: null,
          mergedWith: [],
        });
      }
    } else if (tableId && paymentStatus === 'paid') {
      await store.update('tables', { id: tableId }, {
        status: 'available',
        activeOrderId: null,
        mergedWith: [],
      });
    }

    // Update customer loyalty points (1 point per ₹25 spent) — only if plan includes loyalty
    const cid = invoice.customerId;
    if (cid) {
      const cust = await store.findOne('customers', tenantFilter(req, { id: cid }));
      if (cust) {
        const plans = await store.find('subscriptions');
        const planDoc = findMatchingPlan(plans, restaurant?.subscriptionPlan);
        const flags = resolveFeatureFlags(restaurant?.subscriptionPlan, planDoc);
        const earned = flags.loyalty ? Math.floor(totals.grandTotal / 25) : 0;
        await store.update('customers', { id: cid }, {
          loyaltyPoints: (cust.loyaltyPoints || 0) + earned,
          totalVisits: (cust.totalVisits || 0) + 1,
          totalSpent: round2((cust.totalSpent || 0) + totals.grandTotal),
        });
      }
    }

    await logAudit(req, 'INVOICE_GENERATED', 'invoices', invoice.id, {
      invoiceNumber: invoice.invoiceNumber,
      grandTotal: invoice.grandTotal,
      paymentStatus,
    });
    req.app.get('io')?.to(req.tenantId).emit('invoice:created', invoice);

    res.status(201).json({ invoice, payment });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
