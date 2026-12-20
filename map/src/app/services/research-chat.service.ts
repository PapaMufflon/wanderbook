import { Injectable } from '@angular/core';
import { API_BASE } from '../api-base';
import { ResearchItem, RouteGeometry } from '../models/route.model';

export type ResearchChatEvent =
  | { type: 'session'; sessionId: string }
  | { type: 'text'; text: string }
  | { type: 'status'; text: string }
  | { type: 'research'; research: ResearchItem[] }
  | { type: 'route'; route: RouteGeometry }
  | { type: 'done' }
  | { type: 'error'; message: string };

/**
 * Splits a server-sent-events buffer into complete events. Returns the parsed events and the
 * unfinished tail to keep for the next chunk.
 */
export function parseSseChunk(buffer: string): { events: ResearchChatEvent[]; rest: string } {
  const events: ResearchChatEvent[] = [];
  const normalized = buffer.replace(/\r\n?/g, '\n');
  const blocks = normalized.split('\n\n');
  const rest = blocks.pop() ?? '';

  for (const block of blocks) {
    let name = 'message';
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) {
        name = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (data.length === 0) {
      continue;
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(data.join('\n')) as Record<string, unknown>;
    } catch {
      continue;
    }
    switch (name) {
      case 'session':
        if (typeof payload['sessionId'] === 'string') {
          events.push({ type: 'session', sessionId: payload['sessionId'] });
        }
        break;
      case 'text':
      case 'status':
        if (typeof payload['text'] === 'string') {
          events.push({ type: name, text: payload['text'] });
        }
        break;
      case 'research':
        if (Array.isArray(payload['research'])) {
          events.push({ type: 'research', research: payload['research'] as ResearchItem[] });
        }
        break;
      case 'route': {
        const route = payload['route'] as Partial<RouteGeometry> | undefined;
        if (
          route &&
          Array.isArray(route.waypoints) &&
          Array.isArray(route.geometry) &&
          Array.isArray(route.segments)
        ) {
          events.push({
            type: 'route',
            route: { waypoints: route.waypoints, geometry: route.geometry, segments: route.segments },
          });
        }
        break;
      }
      case 'done':
        events.push({ type: 'done' });
        break;
      case 'error':
        events.push({
          type: 'error',
          message: typeof payload['message'] === 'string' ? payload['message'] : 'Chat fehlgeschlagen',
        });
        break;
    }
  }
  return { events, rest };
}

/**
 * Talks to the backend's route assistant (Claude Code run by the backend). The conversation
 * itself lives in that Claude Code session; each message continues it by `sessionId`.
 */
@Injectable({ providedIn: 'root' })
export class ResearchChatService {
  async *send(
    routeId: string,
    message: { text: string; sessionId: string | null },
    research: ResearchItem[],
    signal: AbortSignal,
  ): AsyncGenerator<ResearchChatEvent> {
    const response = await fetch(
      `${API_BASE}/routes/${encodeURIComponent(routeId)}/research/chat`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ ...message, research }),
        signal,
      },
    );
    if (!response.ok || !response.body) {
      const body = (await response.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error ?? `Chat-Anfrage fehlgeschlagen (${response.status})`);
    }

    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        buffer += value;
        const { events, rest } = parseSseChunk(buffer);
        buffer = rest;
        yield* events;
      }
      yield* parseSseChunk(buffer + '\n\n').events;
    } finally {
      reader.releaseLock();
    }
  }
}
