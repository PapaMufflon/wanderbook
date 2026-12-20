import { describe, expect, it } from 'vitest';
import { parseSseChunk } from './research-chat.service';

describe('parseSseChunk', () => {
  it('parses complete events and keeps the unfinished tail', () => {
    const { events, rest } = parseSseChunk(
      'event: text\ndata: {"text":"Hi"}\n\nevent: research\ndata: {"research":[]}\n\nevent: do',
    );
    expect(events).toEqual([
      { type: 'text', text: 'Hi' },
      { type: 'research', research: [] },
    ]);
    expect(rest).toBe('event: do');
  });

  it('parses the session event', () => {
    const { events } = parseSseChunk('event: session\ndata: {"sessionId":"abc"}\n\n');
    expect(events).toEqual([{ type: 'session', sessionId: 'abc' }]);
  });

  it('handles CRLF line endings and error events', () => {
    const { events } = parseSseChunk('event: error\r\ndata: {"message":"nope"}\r\n\r\n');
    expect(events).toEqual([{ type: 'error', message: 'nope' }]);
  });

  it('parses route events and drops incomplete ones', () => {
    const route = {
      waypoints: [{ id: 'a', lat: 47, lng: 11 }],
      geometry: [[47, 11]],
      segments: [{ geometry: [[47, 11]], sacScale: 'T2' }],
    };
    const { events } = parseSseChunk(
      `event: route
data: ${JSON.stringify({ route })}

event: route
data: {"route":{"waypoints":[]}}

`,
    );
    expect(events).toEqual([{ type: 'route', route } as never]);
  });

  it('skips malformed and unknown events', () => {
    const { events } = parseSseChunk(
      'event: text\ndata: {oops\n\nevent: ping\ndata: {}\n\nevent: done\ndata: {}\n\n',
    );
    expect(events).toEqual([{ type: 'done' }]);
  });
});
