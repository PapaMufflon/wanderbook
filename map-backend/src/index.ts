import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { getDb } from './db.js';
import { startHutResearchWorker } from './hut-research-worker.js';
import { endMediaTools } from './route-images.js';
import { chaptersApp } from './routes/chapters.js';
import { elevationApp } from './routes/elevation.js';
import { hutsApp } from './routes/huts.js';
import { mcpApp } from './routes/mcp.js';
import { researchChatApp } from './routes/research-chat.js';
import { roadsApp } from './routes/roads.js';
import { routingApp } from './routes/routing.js';
import { routesApp } from './routes/routes.js';
import { trailsApp } from './routes/trails.js';

const PORT = Number(process.env.PORT ?? 3001);

getDb();

const app = new Hono();

app.use(
  '*',
  cors({
    origin: ['http://localhost:4200'],
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Range'],
    exposeHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length'],
  }),
);

app.get('/api/health', (c) => c.json({ ok: true }));

app.route('/api', researchChatApp);
app.route('/api/routes', routesApp);
app.route('/api/chapters', chaptersApp);
app.route('/api/elevation', elevationApp);
app.route('/api/huts', hutsApp);
app.route('/api/trails', trailsApp);
app.route('/api/roads', roadsApp);
app.route('/api/routing', routingApp);
// MCP server for Claude Code (hut-tour tools): claude mcp add --transport http wanderbook http://localhost:3001/mcp
app.route('/mcp', mcpApp);

// Deployed, the backend also serves the built frontend; in development `ng serve` does.
const WEB_DIR = process.env.WEB_DIR;
if (WEB_DIR) {
  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404));
  app.use('*', serveStatic({ root: WEB_DIR }));
  app.get('*', serveStatic({ root: WEB_DIR, path: 'index.html' }));
}

console.log(`map-backend listening on http://localhost:${PORT}`);
serve({ fetch: app.fetch, port: PORT });

const stopHutResearchWorker = startHutResearchWorker();

async function shutdown(): Promise<void> {
  stopHutResearchWorker();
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
