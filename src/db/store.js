const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const env = require('../config/env');
const { collections, getModel, connectMongo } = require('./mongo');
const { buildSeedData } = require('../seed/seedData');

function clone(val) {
  return JSON.parse(JSON.stringify(val));
}

function matchesQuery(doc, query = {}) {
  for (const [key, expected] of Object.entries(query)) {
    if (expected === undefined) continue;
    const actual = doc[key];
    if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
      if ('$in' in expected && !expected.$in.includes(actual)) return false;
      if ('$ne' in expected && actual === expected.$ne) return false;
      if ('$gte' in expected && !(actual >= expected.$gte)) return false;
      if ('$lte' in expected && !(actual <= expected.$lte)) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

class DataStore {
  constructor() {
    this.mode = 'json';
    this.data = {};
    for (const c of collections) this.data[c] = [];
  }

  async init() {
    const mongoOk = await connectMongo(env.mongodbUri, env.mongodbDbName);
    if (mongoOk) {
      this.mode = 'mongo';
      const userCount = await getModel('users').countDocuments();
      if (userCount === 0) {
        console.log('[DB] Seeding MongoDB with initial SaaS restaurant data...');
        const seed = buildSeedData();
        for (const c of collections) {
          if (seed[c]?.length) {
            await getModel(c).insertMany(seed[c]);
          }
        }
      }
      return;
    }

    this.mode = 'json';
    const dir = path.dirname(env.dataFile);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(env.dataFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(env.dataFile, 'utf8'));
        for (const c of collections) {
          this.data[c] = Array.isArray(parsed[c]) ? parsed[c] : [];
        }
        if ((this.data.users || []).length > 0) {
          console.log(`[DB] Loaded local JSON store from ${env.dataFile}`);
          return;
        }
      } catch (err) {
        console.warn('[DB] Failed to parse local store, reseeding:', err.message);
      }
    }
    this.data = buildSeedData();
    for (const c of collections) {
      if (!Array.isArray(this.data[c])) this.data[c] = [];
    }
    this._persist();
    console.log(`[DB] Seeded local JSON store at ${env.dataFile}`);
  }

  _persist() {
    if (this.mode !== 'json') return;
    const dir = path.dirname(env.dataFile);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${env.dataFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, env.dataFile);
  }

  newId(prefix = 'id') {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  }

  async find(collection, query = {}) {
    if (this.mode === 'mongo') {
      const docs = await getModel(collection).find(query).lean();
      return docs.map(({ _id, ...rest }) => rest);
    }
    return clone((this.data[collection] || []).filter((d) => matchesQuery(d, query)));
  }

  async findOne(collection, query = {}) {
    if (this.mode === 'mongo') {
      const doc = await getModel(collection).findOne(query).lean();
      if (!doc) return null;
      const { _id, ...rest } = doc;
      return rest;
    }
    const found = (this.data[collection] || []).find((d) => matchesQuery(d, query));
    return found ? clone(found) : null;
  }

  async insert(collection, doc) {
    const now = new Date().toISOString();
    const record = {
      id: doc.id || this.newId(collection.slice(0, 3)),
      ...doc,
      createdAt: doc.createdAt || now,
      updatedAt: now,
    };
    if (this.mode === 'mongo') {
      await getModel(collection).create(record);
      return clone(record);
    }
    if (!this.data[collection]) this.data[collection] = [];
    this.data[collection].push(record);
    this._persist();
    return clone(record);
  }

  async update(collection, query, patch) {
    const now = new Date().toISOString();
    if (this.mode === 'mongo') {
      const updated = await getModel(collection)
        .findOneAndUpdate(query, { $set: { ...patch, updatedAt: now } }, { new: true })
        .lean();
      if (!updated) return null;
      const { _id, ...rest } = updated;
      return rest;
    }
    const list = this.data[collection] || [];
    const idx = list.findIndex((d) => matchesQuery(d, query));
    if (idx === -1) return null;
    list[idx] = { ...list[idx], ...patch, updatedAt: now };
    this._persist();
    return clone(list[idx]);
  }

  async remove(collection, query) {
    if (this.mode === 'mongo') {
      const res = await getModel(collection).deleteOne(query);
      return res.deletedCount > 0;
    }
    const list = this.data[collection] || [];
    const idx = list.findIndex((d) => matchesQuery(d, query));
    if (idx === -1) return false;
    list.splice(idx, 1);
    this._persist();
    return true;
  }
}

const store = new DataStore();
module.exports = { store };
