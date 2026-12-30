const { store } = require('../db/store');

async function logAudit(req, action, entity, entityId, details = {}) {
  try {
    await store.insert('audit_logs', {
      id: store.newId('aud'),
      restaurantId: req.tenantId || req.user?.restaurantId || null,
      branchId: req.branchId || req.user?.branchId || null,
      userId: req.user?.id || null,
      userName: req.user?.name || 'System',
      role: req.user?.role || 'system',
      action,
      entity,
      entityId,
      details,
    });
  } catch (err) {
    console.warn('[Audit] failed:', err.message);
  }
}

module.exports = { logAudit };
