const express = require('express');
const { store } = require('../db/store');
const { authenticate, authorize, tenantFilter } = require('../middleware/auth');

const router = express.Router();
router.use(authenticate);

router.get('/', authorize('customers:read'), async (req, res, next) => {
  try {
    let customers = await store.find('customers', tenantFilter(req));
    if (req.query.q) {
      const q = String(req.query.q).toLowerCase();
      customers = customers.filter(
        (c) => (c.name || '').toLowerCase().includes(q) || (c.mobile || '').includes(q)
      );
    }
    res.json(customers);
  } catch (err) {
    next(err);
  }
});

router.post('/', authorize('customers:write'), async (req, res, next) => {
  try {
    const { name, mobile, email, feedback } = req.body || {};
    if (!name || !mobile) return res.status(400).json({ error: 'Name and mobile are required' });
    const customer = await store.insert('customers', {
      id: store.newId('cust'),
      restaurantId: req.tenantId,
      name: name.trim(),
      mobile: String(mobile).trim(),
      email: email || '',
      loyaltyPoints: 0,
      totalVisits: 0,
      totalSpent: 0,
      feedback: feedback || '',
    });
    res.status(201).json(customer);
  } catch (err) {
    next(err);
  }
});

router.put('/:id', authorize('customers:write'), async (req, res, next) => {
  try {
    const patch = {};
    for (const k of ['name', 'mobile', 'email', 'loyaltyPoints', 'feedback']) {
      if (req.body[k] !== undefined) patch[k] = req.body[k];
    }
    const updated = await store.update('customers', tenantFilter(req, { id: req.params.id }), patch);
    if (!updated) return res.status(404).json({ error: 'Customer not found' });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

router.get('/:id/orders', authorize('customers:read'), async (req, res, next) => {
  try {
    const orders = await store.find('orders', tenantFilter(req, { customerId: req.params.id }));
    res.json(orders);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
