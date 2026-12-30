const path = require('path');
require('dotenv').config();

module.exports = {
  port: Number(process.env.PORT || 4000),
  jwtSecret: process.env.JWT_SECRET || 'digital-in-app-dev-jwt-secret-change-in-prod',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  mongodbUri: process.env.MONGODB_URI || process.env.MONGO_URI || '',
  mongodbDbName: process.env.MONGODB_DB_NAME || 'restaurant_pos_saas',
  dataFile: process.env.DATA_FILE
    ? path.resolve(process.env.DATA_FILE)
    : path.resolve(__dirname, '../../data/store.json'),
  corsOrigin: process.env.CORS_ORIGIN || '*',
};
