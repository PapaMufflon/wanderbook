// MCP server (stdio) that gives a `claude -p` route chat its tools: editing the route's research
// outline, editing the route's waypoints, and looking up huts and stations. It holds no state;
// each call goes to the backend, which applies the change, saves the route and shows it in the
// browser. Started by Claude Code with RESEARCH_CHAT_URL pointing at the chat's endpoints.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const chatUrl = process.env.RESEARCH_CHAT_URL;
if (!chatUrl) {
  console.error('RESEARCH_CHAT_URL is not set');
  process.exit(1);
}

/** POSTs to the chat's endpoint `path` and turns the answer into a tool result. */
async function callBackend(path, body, format) {
  try {
    const response = await fetch(`${chatUrl}/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      return { isError: true, content: [{ type: 'text', text: result.error ?? `HTTP ${response.status}` }] };
    }
    return { content: [{ type: 'text', text: format(result) }] };
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Backend not reachable: ${err.message}` }] };
  }
}

const op = z.object({
  op: z.enum(['add', 'update', 'delete', 'move', 'collapse', 'expand']),
  id: z.string().nullable().describe('Line to change (update/delete/move/collapse/expand).'),
  text: z.string().nullable().describe('Line text (add/update). One line, no newlines.'),
  parentId: z.string().nullable().describe('Parent line for add/move; null for top level.'),
  afterId: z
    .string()
    .nullable()
    .describe('Sibling to place after (add/move); null appends as the last child, "start" places it first.'),
  ref: z
    .string()
    .nullable()
    .describe('add only: a short name for the new line, usable as id/parentId by later ops.'),
});

const server = new McpServer({ name: 'wanderbook-research', version: '1.0.0' });

server.registerTool(
  'edit_research',
  {
    description:
      'Edit the research outline. Applies the ops in order, all or nothing, saves the outline and returns it with the current ids. Fails without changes if an id is unknown.',
    inputSchema: { ops: z.array(op).min(1) },
  },
  async ({ ops }) => callBackend('edit', { ops }, (body) => `Saved. The outline is now:
${body.outline}`),
);

const routeOp = z.object({
  op: z.enum(['insert', 'update', 'delete']),
  id: z.string().nullable().describe('Waypoint to change (update/delete), or a ref from an earlier insert.'),
  afterId: z
    .string()
    .nullable()
    .describe('insert only: the waypoint to insert after; "start" makes the new waypoint the first.'),
  lat: z.number().nullable().describe('insert: required; update: new position (with lng), or null to keep it.'),
  lng: z.number().nullable(),
  link: z
    .enum(['hike', 'transit'])
    .nullable()
    .describe(
      'How the waypoint is reached from the previous one: "hike" along trails, or "transit" (train, cog railway, bus, cable car, gondola). insert: null = hike; update: null = unchanged.',
    ),
  overnight: z
    .boolean()
    .nullable()
    .describe('The day ends at this waypoint (night at a hut). update: null = unchanged.'),
  ref: z.string().nullable().describe('insert only: a short name for the new waypoint, usable as id/afterId by later ops.'),
});

server.registerTool(
  'edit_route',
  {
    description:
      "Edit the route's waypoints. Applies the ops in order, all or nothing, reroutes the hiking stretches that changed along trails (unchanged stretches are kept), saves the route and shows it on the map. Returns the rerouted stretches and the new waypoint list with ids.",
    inputSchema: { ops: z.array(routeOp).min(1).max(100) },
  },
  async ({ ops }) => callBackend('route', { ops }, (body) => body.report),
);

server.registerTool(
  'find_places',
  {
    description:
      'Find huts, train and bus stations, lift (cable car, gondola) stations and parking places by name and/or near a point, with coordinates for edit_route. Without lat/lng it searches around the route.',
    inputSchema: {
      query: z.string().nullable().describe('Part of the name or kind, e.g. "Zugspitzplatt", "Gletscherbahn", "train station".'),
      lat: z.number().nullable(),
      lng: z.number().nullable(),
      radiusKm: z.number().positive().max(30).nullable().describe('Search radius; default 5 km around a point, or the whole route.'),
    },
  },
  async (input) => callBackend('places', input, (body) => body.places),
);

await server.connect(new StdioServerTransport());
