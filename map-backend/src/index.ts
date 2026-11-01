import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { getDb } from './db.js';
import { endMediaTools } from './route-images.js';
import { elevationApp } from './routes/elevation.js';
import { hutsApp } from './routes/huts.js';
import { routesApp } from './routes/routes.js';
import { trailsApp } from './routes/trails.js';

const PORT = Number(process.env.PORT ?? 3001);

getDb();

const app = new Hono();

app.use(
  '*',
  cors({
    origin: ['http://localhost:4200'],
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Range'],
    exposeHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length'],
  }),
);

app.get('/api/health', (c) => c.json({ ok: true }));

app.route('/api/routes', routesApp);
app.route('/api/elevation', elevationApp);
app.route('/api/huts', hutsApp);
app.route('/api/trails', trailsApp);

console.log(`map-backend listening on http://localhost:${PORT}`);
serve({ fetch: app.fetch, port: PORT });

async function shutdown(): Promise<void> {
  try {
    await endMediaTools();
  } finally {
    process.exit(0);
  }
}

process.on('SIGINT', () => {
  void shutdown();
});
process.on('SIGTERM', () => {
  void shutdown();
});
