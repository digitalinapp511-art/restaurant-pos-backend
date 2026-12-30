const { store } = require('../db/store');

const PLAN_FEATURE_CATALOG = [
  { key: 'inventory', label: 'Inventory & Purchases', desc: 'Raw stock, low-stock alerts, suppliers, purchases & wastage' },
  { key: 'attendance_payouts', label: 'Attendance (SL/HL) & Payouts', desc: 'Duty-hour auto SL/HL attendance & staff salary payouts' },
  { key: 'bluetooth_printer', label: 'Bluetooth Thermal Printer', desc: '58mm / 80mm ESC/POS receipt printing' },
  { key: 'offline_sync', label: 'Offline Billing & Sync', desc: 'Continue billing offline with auto cloud sync queue' },
  { key: 'loyalty', label: 'Customer Loyalty Points', desc: 'Auto-earn loyalty points on invoices' },
  { key: 'whatsapp_share', label: 'WhatsApp Invoice Share', desc: 'One-tap bill share via WhatsApp' },
  { key: 'audit_logs', label: 'Security Audit Logs', desc: 'Full compliance & activity audit trail' },
];

function defaultFlagsForPlanName(planName = '') {
  const n = String(planName || '').trim().toLowerCase();
  if (n.includes('enterprise')) {
    return {
      inventory: true,
      attendance_payouts: true,
      bluetooth_printer: true,
      offline_sync: true,
      loyalty: true,
      whatsapp_share: true,
      audit_logs: true,
    };
  }
  if (n.includes('pro')) {
    return {
      inventory: true,
      attendance_payouts: true,
      bluetooth_printer: true,
      offline_sync: true,
      loyalty: true,
      whatsapp_share: true,
      audit_logs: false,
    };
  }
  // Starter / default conservative set
  return {
    inventory: false,
    attendance_payouts: false,
    bluetooth_printer: false,
    offline_sync: false,
    loyalty: false,
    whatsapp_share: false,
    audit_logs: false,
  };
}

function findMatchingPlan(plans = [], planName = '') {
  const target = String(planName || '').trim().toLowerCase();
  if (!target) return null;
  return plans.find((p) => String(p.name || '').trim().toLowerCase() === target) || null;
}

function resolveFeatureFlags(planName, planDoc) {
  const defaults = defaultFlagsForPlanName(planDoc?.name || planName);
  if (planDoc?.featureFlags && typeof planDoc.featureFlags === 'object') {
    const merged = { ...defaults };
    for (const f of PLAN_FEATURE_CATALOG) {
      if (planDoc.featureFlags[f.key] !== undefined) {
        merged[f.key] = Boolean(planDoc.featureFlags[f.key]);
      }
    }
    return merged;
  }
  return defaults;
}

async function attachPlanMeta(restaurant) {
  if (!restaurant) return null;
  const plans = await store.find('subscriptions');
  const planDoc = findMatchingPlan(plans, restaurant.subscriptionPlan);
  const planFeatures = resolveFeatureFlags(restaurant.subscriptionPlan, planDoc);
  return {
    ...restaurant,
    planFeatures,
    maxBranches: Number(planDoc?.maxBranches || (String(restaurant.subscriptionPlan).toLowerCase().includes('enterprise') ? 50 : String(restaurant.subscriptionPlan).toLowerCase().includes('pro') ? 5 : 1)),
    maxStaff: Number(planDoc?.maxStaff || (String(restaurant.subscriptionPlan).toLowerCase().includes('enterprise') ? 200 : String(restaurant.subscriptionPlan).toLowerCase().includes('pro') ? 25 : 5)),
  };
}

function requirePlanFeature(featureKey) {
  const meta = PLAN_FEATURE_CATALOG.find((f) => f.key === featureKey);
  const label = meta?.label || featureKey;

  return async (req, res, next) => {
    try {
      if (req.user?.role === 'super_admin') return next();
      if (!req.tenantId) {
        return res.status(403).json({ error: `Feature '${label}' requires an active restaurant plan.` });
      }
      const restaurant = await store.findOne('restaurants', { id: req.tenantId });
      if (!restaurant) {
        return res.status(403).json({ error: 'Restaurant not found.' });
      }
      const plans = await store.find('subscriptions');
      const planDoc = findMatchingPlan(plans, restaurant.subscriptionPlan);
      const flags = resolveFeatureFlags(restaurant.subscriptionPlan, planDoc);
      if (!flags[featureKey]) {
        return res.status(403).json({
          error: `Feature '${label}' is not included in your '${restaurant.subscriptionPlan || 'Starter'}' plan. Please upgrade your plan to unlock it.`,
          code: 'PLAN_FEATURE_LOCKED',
          feature: featureKey,
          plan: restaurant.subscriptionPlan || 'Starter',
        });
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

module.exports = {
  PLAN_FEATURE_CATALOG,
  defaultFlagsForPlanName,
  findMatchingPlan,
  resolveFeatureFlags,
  attachPlanMeta,
  requirePlanFeature,
};
