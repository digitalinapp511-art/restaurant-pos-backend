const express = require('express');
const { store } = require('../db/store');
const { authenticate, authorize, tenantFilter } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');
const { requirePlanFeature } = require('../utils/planFeatures');

const router = express.Router();
router.use(authenticate);
router.use(requirePlanFeature('inventory'));

// GET /api/inventory
router.get('/', authorize('inventory:read'), async (req, res, next) => {
  try {
    const items = await store.find('inventory', tenantFilter(req, {}, { includeBranch: true }));
    const suppliers = await store.find('suppliers', tenantFilter(req));
    const purchases = await store.find('purchases', tenantFilter(req, {}, { includeBranch: true }));
    const expenses = await store.find('expenses', tenantFilter(req, {}, { includeBranch: true }));
    const lowStock = items.filter((i) => Number(i.quantity) <= Number(i.minStock || 0));
    res.json({ items, lowStock, suppliers, purchases, expenses });
  } catch (err) {
    next(err);
  }
});

// POST /api/inventory (add new raw material)
router.post('/', authorize('inventory:write'), async (req, res, next) => {
  try {
    const { name, unit = 'kg', quantity = 0, minStock = 5, costPerUnit = 0, supplierId } = req.body || {};
    if (!name) return res.status(400).json({ error: 'Item name is required' });
    const item = await store.insert('inventory', {
      id: store.newId('invt'),
      restaurantId: req.tenantId,
      branchId: req.branchId,
      name: name.trim(),
      unit,
      quantity: Number(quantity),
      minStock: Number(minStock),
      costPerUnit: Number(costPerUnit),
      supplierId: supplierId || null,
      wastage: 0,
    });
    await logAudit(req, 'INVENTORY_ADDED', 'inventory', item.id, { name: item.name });
    res.status(201).json(item);
  } catch (err) {
    next(err);
  }
});

// POST /api/inventory/:id/adjust (stock in / stock out / wastage)
router.post('/:id/adjust', authorize('inventory:write'), async (req, res, next) => {
  try {
    const { type, quantity, notes = '' } = req.body || {};
    const qty = Number(quantity);
    if (!['in', 'out', 'wastage'].includes(type) || !qty || qty <= 0) {
      return res.status(400).json({ error: 'type (in|out|wastage) and positive quantity required' });
    }
    const item = await store.findOne('inventory', tenantFilter(req, { id: req.params.id }));
    if (!item) return res.status(404).json({ error: 'Inventory item not found' });

    const newQty =
      type === 'in' ? Number(item.quantity) + qty : Math.max(0, Number(item.quantity) - qty);
    const newWastage = type === 'wastage' ? Number(item.wastage || 0) + qty : Number(item.wastage || 0);
    const updated = await store.update('inventory', { id: item.id }, {
      quantity: Math.round(newQty * 100) / 100,
      wastage: Math.round(newWastage * 100) / 100,
    });
    await logAudit(req, `STOCK_${type.toUpperCase()}`, 'inventory', item.id, { qty, notes });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// POST /api/inventory/purchases
router.post('/purchases', authorize('inventory:write'), async (req, res, next) => {
  try {
    const { inventoryId, supplierId, quantity, totalCost } = req.body || {};
    const item = await store.findOne('inventory', tenantFilter(req, { id: inventoryId }));
    if (!item) return res.status(404).json({ error: 'Inventory item not found' });
    const supplier = supplierId
      ? await store.findOne('suppliers', tenantFilter(req, { id: supplierId }))
      : null;
    const purchase = await store.insert('purchases', {
      id: store.newId('pur'),
      restaurantId: req.tenantId,
      branchId: req.branchId,
      supplierId: supplier?.id || null,
      supplierName: supplier?.name || 'Direct Vendor',
      inventoryId: item.id,
      itemName: item.name,
      quantity: Number(quantity),
      unit: item.unit,
      totalCost: Number(totalCost),
      date: new Date().toISOString().slice(0, 10),
    });
    await store.update('inventory', { id: item.id }, {
      quantity: Math.round((Number(item.quantity) + Number(quantity)) * 100) / 100,
    });
    res.status(201).json(purchase);
  } catch (err) {
    next(err);
  }
});

// POST /api/inventory/suppliers
router.post('/suppliers', authorize('inventory:write'), async (req, res, next) => {
  try {
    const { name, phone, category, address } = req.body || {};
    if (!name) return res.status(400).json({ error: 'Supplier name is required' });
    const sup = await store.insert('suppliers', {
      id: store.newId('sup'),
      restaurantId: req.tenantId,
      name,
      phone: phone || '',
      category: category || 'General',
      address: address || '',
    });
    res.status(201).json(sup);
  } catch (err) {
    next(err);
  }
});

// POST /api/inventory/expenses
router.post('/expenses', authorize('expenses:write'), async (req, res, next) => {
  try {
    const { title, category = 'Operations', amount, notes = '' } = req.body || {};
    if (!title || amount === undefined) return res.status(400).json({ error: 'Title and amount required' });
    const exp = await store.insert('expenses', {
      id: store.newId('exp'),
      restaurantId: req.tenantId,
      branchId: req.branchId,
      title,
      category,
      amount: Number(amount),
      date: new Date().toISOString().slice(0, 10),
      notes,
    });
    res.status(201).json(exp);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/inventory/:id
router.delete('/:id', authorize('inventory:write'), async (req, res, next) => {
  try {
    const ok = await store.remove('inventory', tenantFilter(req, { id: req.params.id }));
    if (!ok) return res.status(404).json({ error: 'Inventory item not found' });
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/inventory/suppliers/:id
router.delete('/suppliers/:id', authorize('inventory:write'), async (req, res, next) => {
  try {
    const ok = await store.remove('suppliers', tenantFilter(req, { id: req.params.id }));
    if (!ok) return res.status(404).json({ error: 'Supplier not found' });
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/inventory/expenses/:id
router.delete('/expenses/:id', authorize('expenses:write'), async (req, res, next) => {
  try {
    const ok = await store.remove('expenses', tenantFilter(req, { id: req.params.id }));
    if (!ok) return res.status(404).json({ error: 'Expense not found' });
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
