const express = require('express');
const { store } = require('../db/store');
const { authenticate, authorize, tenantFilter } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');

const router = express.Router();
router.use(authenticate);

// GET /api/menu/categories
router.get('/categories', authorize('menu:read'), async (req, res, next) => {
  try {
    const cats = await store.find('categories', tenantFilter(req));
    cats.sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
    res.json(cats);
  } catch (err) {
    next(err);
  }
});

// POST /api/menu/categories
router.post('/categories', authorize('menu:write'), async (req, res, next) => {
  try {
    const { name, icon, sortOrder } = req.body || {};
    if (!name) return res.status(400).json({ error: 'Category name is required' });
    const cat = await store.insert('categories', {
      id: store.newId('cat'),
      restaurantId: req.tenantId,
      name: name.trim(),
      icon: icon || 'restaurant_menu',
      sortOrder: Number(sortOrder) || 99,
    });
    await logAudit(req, 'CATEGORY_CREATED', 'categories', cat.id, { name: cat.name });
    res.status(201).json(cat);
  } catch (err) {
    next(err);
  }
});

// PUT /api/menu/categories/:id
router.put('/categories/:id', authorize('menu:write'), async (req, res, next) => {
  try {
    const patch = {};
    for (const k of ['name', 'icon', 'sortOrder']) {
      if (req.body[k] !== undefined) patch[k] = k === 'sortOrder' ? Number(req.body[k]) : req.body[k];
    }
    const updated = await store.update('categories', tenantFilter(req, { id: req.params.id }), patch);
    if (!updated) return res.status(404).json({ error: 'Category not found' });
    await logAudit(req, 'CATEGORY_UPDATED', 'categories', updated.id, patch);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/menu/categories/:id
router.delete('/categories/:id', authorize('menu:write'), async (req, res, next) => {
  try {
    const ok = await store.remove('categories', tenantFilter(req, { id: req.params.id }));
    if (!ok) return res.status(404).json({ error: 'Category not found' });
    await logAudit(req, 'CATEGORY_DELETED', 'categories', req.params.id, {});
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

// GET /api/menu
router.get('/', authorize('menu:read'), async (req, res, next) => {
  try {
    const query = tenantFilter(req);
    if (req.query.categoryId) query.categoryId = req.query.categoryId;
    let items = await store.find('menu_items', query);
    if (req.query.isVeg === 'true') items = items.filter((i) => i.isVeg === true);
    if (req.query.isVeg === 'false') items = items.filter((i) => i.isVeg === false);
    if (req.query.available === 'true') items = items.filter((i) => i.available !== false);
    if (req.query.q) {
      const q = String(req.query.q).toLowerCase();
      items = items.filter((i) => (i.name || '').toLowerCase().includes(q));
    }
    const categories = await store.find('categories', tenantFilter(req));
    res.json({ items, categories });
  } catch (err) {
    next(err);
  }
});

// POST /api/menu
router.post('/', authorize('menu:write'), async (req, res, next) => {
  try {
    const { name, categoryId, price, isVeg, available, description, variants, addons, imageUrl } = req.body || {};
    if (!name || price === undefined) {
      return res.status(400).json({ error: 'Item name and price are required' });
    }
    const item = await store.insert('menu_items', {
      id: store.newId('item'),
      restaurantId: req.tenantId,
      branchId: req.branchId,
      categoryId: categoryId || 'cat_mains',
      name: name.trim(),
      price: Number(price),
      isVeg: isVeg !== false,
      available: available !== false,
      description: description || '',
      imageUrl: imageUrl || '',
      variants: Array.isArray(variants) ? variants : [],
      addons: Array.isArray(addons) ? addons : [],
    });
    await logAudit(req, 'MENU_ITEM_ADDED', 'menu_items', item.id, { name: item.name, price: item.price });
    req.app.get('io')?.to(req.tenantId).emit('menu:updated', item);
    res.status(201).json(item);
  } catch (err) {
    next(err);
  }
});

// PUT /api/menu/:id
router.put('/:id', authorize('menu:write'), async (req, res, next) => {
  try {
    const patch = {};
    for (const k of ['name', 'categoryId', 'price', 'isVeg', 'available', 'description', 'variants', 'addons', 'imageUrl']) {
      if (req.body[k] !== undefined) patch[k] = k === 'price' ? Number(req.body[k]) : req.body[k];
    }
    const updated = await store.update('menu_items', tenantFilter(req, { id: req.params.id }), patch);
    if (!updated) return res.status(404).json({ error: 'Menu item not found' });
    await logAudit(req, 'MENU_ITEM_UPDATED', 'menu_items', updated.id, patch);
    req.app.get('io')?.to(req.tenantId).emit('menu:updated', updated);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// PATCH /api/menu/:id/availability
router.patch('/:id/availability', authorize('menu:write'), async (req, res, next) => {
  try {
    const updated = await store.update(
      'menu_items',
      tenantFilter(req, { id: req.params.id }),
      { available: Boolean(req.body.available) }
    );
    if (!updated) return res.status(404).json({ error: 'Menu item not found' });
    req.app.get('io')?.to(req.tenantId).emit('menu:updated', updated);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/menu/:id
router.delete('/:id', authorize('menu:write'), async (req, res, next) => {
  try {
    const ok = await store.remove('menu_items', tenantFilter(req, { id: req.params.id }));
    if (!ok) return res.status(404).json({ error: 'Menu item not found' });
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
