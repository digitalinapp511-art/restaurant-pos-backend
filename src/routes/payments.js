const express = require('express');
const { store } = require('../db/store');
const { authenticate, authorize, tenantFilter } = require('../middleware/auth');
const { round2 } = require('../utils/invoice');
const { logAudit } = require('../utils/audit');

const router = express.Router();
router.use(authenticate);

// GET /api/payments
router.get('/', authorize('payments:read'), async (req, res, next) => {
  try {
    const payments = await store.find('payments', tenantFilter(req, {}, { includeBranch: true }));
    payments.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    res.json(payments);
  } catch (err) {
    next(err);
  }
});

// POST /api/payments (supports partial payment & multi-method settlement)
router.post('/', authorize('payments:write'), async (req, res, next) => {
  try {
    const { invoiceId, method = 'cash', amount, reference = '' } = req.body || {};
    if (!invoiceId || amount === undefined) {
      return res.status(400).json({ error: 'invoiceId and amount are required' });
    }
    const invoice = await store.findOne('invoices', tenantFilter(req, { id: invoiceId }));
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });

    const payAmount = round2(Number(amount));
    if (payAmount <= 0) return res.status(400).json({ error: 'Amount must be greater than zero' });

    const payment = await store.insert('payments', {
      id: store.newId('pay'),
      restaurantId: req.tenantId,
      branchId: req.branchId,
      invoiceId: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      method,
      amount: payAmount,
      reference: reference || String(method).toUpperCase(),
      receivedBy: req.user.name,
      status: 'completed',
    });

    const newPaid = round2((invoice.paidAmount || 0) + payAmount);
    const balanceDue = round2(Math.max(0, invoice.grandTotal - newPaid));
    const paymentStatus = balanceDue === 0 ? 'paid' : 'partial';

    const updatedInvoice = await store.update('invoices', { id: invoice.id }, {
      paidAmount: newPaid,
      balanceDue,
      paymentStatus,
    });

    if (paymentStatus === 'paid' && invoice.orderId) {
      const order = await store.update('orders', { id: invoice.orderId }, { status: 'completed' });
      if (order?.tableId) {
        await store.update('tables', { id: order.tableId }, {
          status: 'available',
          activeOrderId: null,
          mergedWith: [],
        });
      }
    }

    await logAudit(req, 'PAYMENT_RECEIVED', 'payments', payment.id, {
      invoiceNumber: invoice.invoiceNumber,
      method,
      amount: payAmount,
    });
    res.status(201).json({ payment, invoice: updatedInvoice });
  } catch (err) {
    next(err);
  }
});

// POST /api/payments/:id/refund (requires Manager / Owner / Super Admin)
router.post('/:id/refund', authorize('refund:approve'), async (req, res, next) => {
  try {
    const payment = await store.findOne('payments', tenantFilter(req, { id: req.params.id }));
    if (!payment) return res.status(404).json({ error: 'Payment not found' });
    if (payment.status === 'refunded') {
      return res.status(400).json({ error: 'Payment is already refunded' });
    }
    const updated = await store.update('payments', { id: payment.id }, {
      status: 'refunded',
      refundReason: req.body?.reason || 'Approved refund',
      refundedBy: req.user.name,
    });

    // Keep linked invoice balance and status in sync after refund
    let updatedInvoice = null;
    if (payment.invoiceId) {
      const inv = await store.findOne('invoices', tenantFilter(req, { id: payment.invoiceId }));
      if (inv) {
        const newPaid = round2(Math.max(0, Number(inv.paidAmount || 0) - Number(payment.amount || 0)));
        const balanceDue = round2(Math.max(0, Number(inv.grandTotal || 0) - newPaid));
        const paymentStatus = newPaid === 0 ? 'refunded' : balanceDue === 0 ? 'paid' : 'partial';
        updatedInvoice = await store.update('invoices', { id: inv.id }, {
          paidAmount: newPaid,
          balanceDue,
          paymentStatus,
        });
      }
    }

    await logAudit(req, 'PAYMENT_REFUNDED', 'payments', payment.id, { amount: payment.amount });
    res.json({ ...updated, invoice: updatedInvoice });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
