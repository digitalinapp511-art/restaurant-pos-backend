const express = require('express');
const { store } = require('../db/store');
const { authenticate, authorize, tenantFilter } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');

const router = express.Router();
router.use(authenticate);

// GET /api/tables
router.get('/', authorize('tables:read'), async (req, res, next) => {
  try {
    const tables = await store.find('tables', tenantFilter(req, {}, { includeBranch: true }));
    tables.sort((a, b) => String(a.number).localeCompare(String(b.number), undefined, { numeric: true }));
    res.json(tables);
  } catch (err) {
    next(err);
  }
});

// POST /api/tables
router.post('/', authorize('tables:write'), async (req, res, next) => {
  try {
    const { number, capacity, floor } = req.body || {};
    if (!number) return res.status(400).json({ error: 'Table number is required' });
    const table = await store.insert('tables', {
      id: store.newId('tbl'),
      restaurantId: req.tenantId,
      branchId: req.branchId,
      number: String(number).trim(),
      capacity: Number(capacity) || 4,
      floor: floor || 'Main Hall',
      status: 'available',
      activeOrderId: null,
      mergedWith: [],
    });
    req.app.get('io')?.to(req.tenantId).emit('tables:updated', table);
    res.status(201).json(table);
  } catch (err) {
    next(err);
  }
});

// PUT /api/tables/:id
router.put('/:id', authorize('tables:write'), async (req, res, next) => {
  try {
    const patch = {};
    for (const k of ['number', 'capacity', 'floor', 'status']) {
      if (req.body[k] !== undefined) patch[k] = k === 'capacity' ? Number(req.body[k]) : req.body[k];
    }
    const updated = await store.update('tables', tenantFilter(req, { id: req.params.id }), patch);
    if (!updated) return res.status(404).json({ error: 'Table not found' });
    req.app.get('io')?.to(req.tenantId).emit('tables:updated', updated);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/tables/:id
router.delete('/:id', authorize('tables:write'), async (req, res, next) => {
  try {
    const ok = await store.remove('tables', tenantFilter(req, { id: req.params.id }));
    if (!ok) return res.status(404).json({ error: 'Table not found' });
    req.app.get('io')?.to(req.tenantId).emit('tables:updated', { id: req.params.id, deleted: true });
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/tables/:id/status
router.patch('/:id/status', authorize('tables:write'), async (req, res, next) => {
  try {
    const { status, reservationName } = req.body || {};
    if (!['available', 'occupied', 'reserved'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    const patch = { status };
    if (status === 'available') {
      patch.activeOrderId = null;
      patch.reservationName = null;
      patch.mergedWith = [];
    }
    if (reservationName !== undefined) patch.reservationName = reservationName;
    const updated = await store.update('tables', tenantFilter(req, { id: req.params.id }), patch);
    if (!updated) return res.status(404).json({ error: 'Table not found' });
    req.app.get('io')?.to(req.tenantId).emit('tables:updated', updated);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// POST /api/tables/merge
router.post('/merge', authorize('tables:write'), async (req, res, next) => {
  try {
    const { primaryTableId, secondaryTableIds } = req.body || {};
    if (!primaryTableId || !Array.isArray(secondaryTableIds) || !secondaryTableIds.length) {
      return res.status(400).json({ error: 'primaryTableId and secondaryTableIds are required' });
    }
    const primary = await store.findOne('tables', tenantFilter(req, { id: primaryTableId }));
    if (!primary) return res.status(404).json({ error: 'Primary table not found' });

    const mergedNumbers = [...(primary.mergedWith || [])];
    let combinedCapacity = primary.capacity || 0;
    for (const sid of secondaryTableIds) {
      if (sid === primaryTableId) continue;
      const sec = await store.findOne('tables', tenantFilter(req, { id: sid }));
      if (sec) {
        if (!mergedNumbers.includes(sec.number)) mergedNumbers.push(sec.number);
        combinedCapacity += sec.capacity || 0;
        await store.update('tables', { id: sid }, { status: 'occupied', mergedInto: primary.id });
      }
    }
    const updated = await store.update('tables', { id: primary.id }, {
      mergedWith: mergedNumbers,
      capacity: combinedCapacity,
      status: 'occupied',
    });
    await logAudit(req, 'TABLES_MERGED', 'tables', primary.id, { mergedWith: mergedNumbers });
    req.app.get('io')?.to(req.tenantId).emit('tables:updated', updated);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// POST /api/tables/transfer
router.post('/transfer', authorize('tables:write'), async (req, res, next) => {
  try {
    const { fromTableId, toTableId } = req.body || {};
    const fromTable = await store.findOne('tables', tenantFilter(req, { id: fromTableId }));
    const toTable = await store.findOne('tables', tenantFilter(req, { id: toTableId }));
    if (!fromTable || !toTable) return res.status(404).json({ error: 'Table not found' });
    if (toTable.status === 'occupied') {
      return res.status(400).json({ error: `Target table ${toTable.number} is already occupied` });
    }

    if (fromTable.activeOrderId) {
      await store.update('orders', { id: fromTable.activeOrderId }, {
        tableId: toTable.id,
        tableNumber: toTable.number,
      });
      const kots = await store.find('kot', { orderId: fromTable.activeOrderId });
      for (const k of kots) {
        await store.update('kot', { id: k.id }, { tableNumber: toTable.number });
      }
    }

    const updatedTo = await store.update('tables', { id: toTable.id }, {
      status: fromTable.activeOrderId ? 'occupied' : 'reserved',
      activeOrderId: fromTable.activeOrderId || null,
    });
    const updatedFrom = await store.update('tables', { id: fromTable.id }, {
      status: 'available',
      activeOrderId: null,
      mergedWith: [],
    });
    await logAudit(req, 'TABLE_TRANSFERRED', 'tables', toTable.id, { from: fromTable.number, to: toTable.number });
    req.app.get('io')?.to(req.tenantId).emit('tables:updated', { from: updatedFrom, to: updatedTo });
    res.json({ from: updatedFrom, to: updatedTo });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
