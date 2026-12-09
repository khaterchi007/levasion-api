import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { Server as SocketServer } from 'socket.io';
import {
  ORDER_STATUSES,
  ACTIVE_STATUSES,
  getMenu,
  createOrder,
  getOrderPublic,
  listOrders,
  setOrderStatus,
  updateItem,
  createItem,
} from './db.js';
import { verifyTable } from './tables.js';
import { verifyGoogleIdToken, issueSession, verifySession, AuthError } from './auth.js';

const ADMIN_ROOM = 'admins';

export async function buildApp({ config, db, googleJwks, logger = true }) {
  const app = Fastify({ logger, trustProxy: true, bodyLimit: 64 * 1024 });

  await app.register(rateLimit, { global: false });

  // Temps réel : les tablettes se connectent en Socket.IO avec leur jeton de session.
  const io = new SocketServer(app.server, {
    path: '/socket.io',
    cors: config.corsOrigins.length ? { origin: config.corsOrigins } : undefined,
  });
  io.use(async (socket, next) => {
    const user = await verifySession(config, socket.handshake.auth?.token);
    if (!user) return next(new Error('unauthorized'));
    socket.data.user = user;
    next();
  });
  io.on('connection', (socket) => socket.join(ADMIN_ROOM));
  app.decorate('io', io);
  app.addHook('onClose', (_, done) => io.close(() => done()));

  if (config.corsOrigins.length) {
    app.addHook('onRequest', async (req, reply) => {
      const origin = req.headers.origin;
      if (origin && config.corsOrigins.includes(origin)) {
        reply.header('Access-Control-Allow-Origin', origin);
        reply.header('Vary', 'Origin');
        reply.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        reply.header('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
      }
      if (req.method === 'OPTIONS') return reply.code(204).send();
    });
  }

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AuthError) return reply.code(err.statusCode).send({ error: err.message });
    if (err.validation) return reply.code(400).send({ error: 'Requête invalide', details: err.message });
    if (err.statusCode === 429) return reply.code(429).send({ error: 'Trop de requêtes, réessayez dans un instant' });
    req.log.error(err);
    reply.code(err.statusCode ?? 500).send({ error: err.statusCode ? err.message : 'Erreur interne' });
  });

  // ---------------------------------------------------------------- Public
  app.get('/api/health', async () => ({ ok: true }));

  app.get('/api/menu', async () => ({ categories: getMenu(db) }));

  app.get(
    '/api/tables/:table/check',
    {
      schema: {
        params: { type: 'object', properties: { table: { type: 'integer' } }, required: ['table'] },
        querystring: { type: 'object', properties: { k: { type: 'string', maxLength: 64 } } },
      },
    },
    async (req) => ({ valid: verifyTable(config, req.params.table, req.query.k) }),
  );

  app.post(
    '/api/orders',
    {
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: {
        body: {
          type: 'object',
          required: ['table', 'key', 'lines'],
          additionalProperties: false,
          properties: {
            table: { type: 'integer', minimum: 1 },
            key: { type: 'string', maxLength: 64 },
            note: { type: 'string', maxLength: 300 },
            lines: {
              type: 'array',
              minItems: 1,
              maxItems: 30,
              items: {
                type: 'object',
                required: ['itemId', 'qty'],
                additionalProperties: false,
                properties: {
                  itemId: { type: 'string', maxLength: 64 },
                  qty: { type: 'integer', minimum: 1, maximum: 20 },
                  note: { type: 'string', maxLength: 200 },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const { table, key, lines, note } = req.body;
      if (!verifyTable(config, table, key))
        return reply.code(403).send({ error: 'QR code de table invalide. Rescannez le QR code de votre table.' });

      const result = createOrder(db, { table, lines, note: note?.trim() ?? '' });
      if (result.error) return reply.code(409).send({ error: result.error });

      io.to(ADMIN_ROOM).emit('order:new', result.order);
      req.log.info({ orderId: result.order.id, table }, 'nouvelle commande');
      return reply.code(201).send({
        id: result.order.id,
        token: result.publicToken,
        status: result.order.status,
        totalCents: result.order.totalCents,
      });
    },
  );

  app.get(
    '/api/orders/:id',
    {
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
      schema: { querystring: { type: 'object', required: ['t'], properties: { t: { type: 'string' } } } },
    },
    async (req, reply) => {
      const order = getOrderPublic(db, req.params.id, req.query.t);
      if (!order) return reply.code(404).send({ error: 'Commande introuvable' });
      return order;
    },
  );

  // ---------------------------------------------------------------- Auth (SSO Google)
  app.post(
    '/api/auth/google',
    {
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: {
        body: {
          type: 'object',
          required: ['idToken'],
          properties: { idToken: { type: 'string', maxLength: 4096 } },
        },
      },
    },
    async (req) => {
      const user = await verifyGoogleIdToken(config, req.body.idToken, googleJwks ? { jwks: googleJwks } : {});
      req.log.info({ email: user.email }, 'connexion admin');
      return { token: await issueSession(config, user), user };
    },
  );

  // ---------------------------------------------------------------- Admin (protégé)
  app.register(async (admin) => {
    admin.addHook('onRequest', async (req, reply) => {
      const h = req.headers.authorization ?? '';
      const user = h.startsWith('Bearer ') ? await verifySession(config, h.slice(7)) : null;
      if (!user) return reply.code(401).send({ error: 'Non authentifié' });
      req.user = user;
    });

    admin.get('/api/admin/me', async (req) => req.user);

    admin.get(
      '/api/admin/orders',
      {
        schema: {
          querystring: {
            type: 'object',
            properties: {
              status: { type: 'string' }, // ex: "new,preparing"
              since: { type: 'string', format: 'date-time' },
            },
          },
        },
      },
      async (req) => {
        const statuses = req.query.status
          ? req.query.status.split(',').filter((s) => ORDER_STATUSES.includes(s))
          : ACTIVE_STATUSES;
        return { orders: listOrders(db, { statuses: statuses.length ? statuses : ACTIVE_STATUSES, since: req.query.since }) };
      },
    );

    admin.patch(
      '/api/admin/orders/:id',
      {
        schema: {
          body: {
            type: 'object',
            required: ['status'],
            properties: { status: { type: 'string', enum: ORDER_STATUSES } },
          },
        },
      },
      async (req, reply) => {
        const order = setOrderStatus(db, req.params.id, req.body.status, req.user.email);
        if (!order) return reply.code(404).send({ error: 'Commande introuvable' });
        io.to(ADMIN_ROOM).emit('order:updated', order);
        return order;
      },
    );

    admin.get('/api/admin/menu', async () => ({ categories: getMenu(db, { includeUnavailable: true }) }));

    admin.post(
      '/api/admin/menu/items',
      {
        schema: {
          body: {
            type: 'object',
            required: ['categoryId', 'name', 'priceCents'],
            additionalProperties: false,
            properties: {
              categoryId: { type: 'string' },
              name: { type: 'string', minLength: 1, maxLength: 80 },
              description: { type: 'string', maxLength: 300 },
              priceCents: { type: 'integer', minimum: 0, maximum: 100000 },
            },
          },
        },
      },
      async (req, reply) => {
        const item = createItem(db, req.body);
        if (!item) return reply.code(404).send({ error: 'Catégorie introuvable' });
        io.to(ADMIN_ROOM).emit('menu:updated');
        return reply.code(201).send(item);
      },
    );

    admin.patch(
      '/api/admin/menu/items/:id',
      {
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string', minLength: 1, maxLength: 80 },
              description: { type: 'string', maxLength: 300 },
              priceCents: { type: 'integer', minimum: 0, maximum: 100000 },
              available: { type: 'boolean' },
            },
          },
        },
      },
      async (req, reply) => {
        const item = updateItem(db, req.params.id, req.body);
        if (!item) return reply.code(404).send({ error: 'Article introuvable' });
        io.to(ADMIN_ROOM).emit('menu:updated');
        return item;
      },
    );
  });

  return app;
}
