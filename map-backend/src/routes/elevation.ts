import { Hono } from 'hono';
import { getElevations } from '../elevation.js';

export const elevationApp = new Hono();

elevationApp.post('/', async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object' || !Array.isArray((body as { points?: unknown }).points)) {
    return c.json({ error: 'Expected { points: { lat, lng }[] }' }, 400);
  }

  const points = (body as { points: unknown[] }).points;
  if (
    !points.every(
      (point) =>
        point &&
        typeof point === 'object' &&
        typeof (point as { lat: unknown }).lat === 'number' &&
        typeof (point as { lng: unknown }).lng === 'number' &&
        Number.isFinite((point as { lat: number }).lat) &&
        Number.isFinite((point as { lng: number }).lng),
    )
  ) {
    return c.json({ error: 'Invalid points' }, 400);
  }

  try {
    const elevations = await getElevations(points as Array<{ lat: number; lng: number }>);
    return c.json({ elevations });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Elevation lookup failed';
    return c.json({ error: message }, 502);
  }
});
