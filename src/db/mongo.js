const mongoose = require('mongoose');

const collections = [
  'restaurants',
  'branches',
  'roles',
  'users',
  'categories',
  'menu_items',
  'tables',
  'orders',
  'order_items',
  'kot',
  'invoices',
  'payments',
  'customers',
  'inventory',
  'suppliers',
  'purchases',
  'expenses',
  'attendance',
  'payouts',
  'subscriptions',
  'audit_logs',
];

function createFlexibleSchema(name) {
  const schema = new mongoose.Schema(
    {
      id: { type: String, required: true, unique: true, index: true },
      restaurantId: { type: String, index: true, default: null },
      branchId: { type: String, index: true, default: null },
    },
    {
      strict: false,
      timestamps: true,
      collection: name,
      versionKey: false,
    }
  );
  return schema;
}

const models = {};
function getModel(collectionName) {
  if (!models[collectionName]) {
    const modelName = `Col_${collectionName}`;
    models[collectionName] =
      mongoose.models[modelName] ||
      mongoose.model(modelName, createFlexibleSchema(collectionName));
  }
  return models[collectionName];
}

async function connectMongo(uri, dbName) {
  if (!uri) return false;
  try {
    const opts = {
      serverSelectionTimeoutMS: 10000,
      connectTimeoutMS: 10000,
    };
    // Avoid colliding with Atlas default "test" DB when URI omits a database path
    const hasPathDb = /^mongodb(\+srv)?:\/\/[^/]+\/[^?]+/.test(uri);
    if (!hasPathDb && dbName) {
      opts.dbName = dbName;
    }
    await mongoose.connect(uri, opts);
    console.log(`[DB] Connected to MongoDB (db: ${mongoose.connection.name})`);
    return true;
  } catch (err) {
    console.log(`[DB] MongoDB unavailable (${err.message}). Using local JSON persisted store.`);
    return false;
  }
}

module.exports = {
  collections,
  getModel,
  connectMongo,
};
