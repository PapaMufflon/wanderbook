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

  it('skips malformed and unknown events', () => {
    const { events } = parseSseChunk(
      'event: text\ndata: {oops\n\nevent: ping\ndata: {}\n\nevent: done\ndata: {}\n\n',
    );
    expect(events).toEqual([{ type: 'done' }]);
  });
});
