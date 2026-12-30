const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');
const env = require('./config/env');
const { store } = require('./db/store');

const authRoutes = require('./routes/auth');
const adminRoutes = require('./routes/admin');
const saasRoutes = require('./routes/saas');
const menuRoutes = require('./routes/menu');
const tablesRoutes = require('./routes/tables');
const ordersRoutes = require('./routes/orders');
const kotRoutes = require('./routes/kot');
const billingRoutes = require('./routes/billing');
const paymentsRoutes = require('./routes/payments');
const customersRoutes = require('./routes/customers');
const inventoryRoutes = require('./routes/inventory');
const staffRoutes = require('./routes/staff');
const reportsRoutes = require('./routes/reports');
const dashboardRoutes = require('./routes/dashboard');
const syncRoutes = require('./routes/sync');

async function start() {
  await store.init();

  const app = express();
  const server = http.createServer(app);
  const io = new Server(server, {
    cors: { origin: env.corsOrigin, methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
  });
  app.set('io', io);

  const jwt = require('jsonwebtoken');
  const { checkRestaurantAccess } = require('./middleware/auth');

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token || socket.handshake.query?.token;
      if (!token) return next(new Error('Authentication required'));
      const decoded = jwt.verify(String(token), env.jwtSecret);
      const user = await store.findOne('users', { id: decoded.sub });
      if (!user || user.active === false) {
        return next(new Error('User inactive or not found'));
      }
      if (user.role !== 'super_admin') {
        const rest = user.restaurantId
          ? await store.findOne('restaurants', { id: user.restaurantId })
          : null;
        const access = checkRestaurantAccess(rest, user.role);
        if (!access.allowed) return next(new Error(access.reason));
      }
      socket.user = decoded;
      next();
    } catch {
      next(new Error('Invalid or expired socket token'));
    }
  });

  io.on('connection', (socket) => {
    if (socket.user?.restaurantId) {
      socket.join(socket.user.restaurantId);
    }
    socket.on('join:tenant', (restaurantId) => {
      if (!restaurantId) return;
      if (socket.user?.role === 'super_admin' || socket.user?.restaurantId === restaurantId) {
        socket.join(restaurantId);
      }
    });
  });

  app.use(cors({ origin: env.corsOrigin }));
  app.use(express.json({ limit: '5mb' }));

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'DineX POS - Smart Restaurant Management API (by Digital In App)',
      dbMode: store.mode,
      timestamp: new Date().toISOString(),
    });
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/admin', adminRoutes);
  app.use('/api/saas', saasRoutes);
  app.use('/api/menu', menuRoutes);
  app.use('/api/tables', tablesRoutes);
  app.use('/api/orders', ordersRoutes);
  app.use('/api/kot', kotRoutes);
  app.use('/api/billing', billingRoutes);
  app.use('/api/payments', paymentsRoutes);
  app.use('/api/customers', customersRoutes);
  app.use('/api/inventory', inventoryRoutes);
  app.use('/api/staff', staffRoutes);
  app.use('/api/reports', reportsRoutes);
  app.use('/api/dashboard', dashboardRoutes);
  app.use('/api/sync', syncRoutes);

  // Serve built Admin Web SPA at /admin
  const adminDist = path.resolve(__dirname, '../public/admin');
  if (fs.existsSync(adminDist)) {
    app.use('/admin', express.static(adminDist));
    app.get(/^\/admin(\/.*)?$/, (_req, res) => {
      res.sendFile(path.join(adminDist, 'index.html'));
    });
  }

  app.get('/', (_req, res) => {
    if (fs.existsSync(adminDist)) {
      return res.redirect('/admin/');
    }
    res.json({
      status: 'ok',
      service: 'DineX POS - Smart Restaurant Management API (by Digital In App)',
      health: '/health',
      admin: '/admin/',
    });
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'Endpoint not found' });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    console.error('[API Error]', err);
    res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
  });

  server.listen(env.port, () => {
    console.log(`[API] Restaurant POS SaaS Server running on http://localhost:${env.port} (DB: ${store.mode})`);
  });
}

start().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
