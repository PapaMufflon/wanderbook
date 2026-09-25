import { describe, expect, it } from 'vitest';
import { TrailGraphService } from './trail-graph.service';

function lineFeature(coordinates: [number, number][]) {
  return {
    geometry: {
      coordinates,
    },
  };
}

describe('TrailGraphService.extend', () => {
  it('connects a road segment to an existing trail node at the same coordinate', async () => {
    const graph = new TrailGraphService();

    graph.build([
      lineFeature([
        [12.0, 47.0],
        [12.001, 47.0],
      ]),
    ]);

    await waitForReady(graph);

    await graph.extend([
      lineFeature([
        [12.001, 47.0],
        [12.002, 47.0],
      ]),
    ]);

    await waitForNotExtending(graph);

    const trailSnap = graph.snap(47.0, 12.0);
    const roadSnap = graph.snap(47.0, 12.002);

    expect(trailSnap).not.toBeNull();
    expect(roadSnap).not.toBeNull();

    const route = graph.routeThroughWaypoints([
      { lat: trailSnap!.lat, lng: trailSnap!.lng, nodeId: trailSnap!.nodeId },
      { lat: roadSnap!.lat, lng: roadSnap!.lng, nodeId: roadSnap!.nodeId },
    ]);

    expect(route.found).toBe(true);
    expect(route.geometry.length).toBeGreaterThan(1);
    expect(route.geometry.at(-1)).toEqual([47.0, 12.002]);
  });

  it('does not reset the trail graph when extending with roads', async () => {
    const graph = new TrailGraphService();

    graph.build([
      lineFeature([
        [12.0, 47.0],
        [12.001, 47.0],
      ]),
    ]);

    await waitForReady(graph);

    const beforeSnap = graph.snap(47.0, 12.0);
    expect(beforeSnap).not.toBeNull();

    await graph.extend([
      lineFeature([
        [12.001, 47.0],
        [12.002, 47.0],
      ]),
    ]);

    await waitForNotExtending(graph);

    expect(graph.ready()).toBe(true);
    expect(graph.snap(47.0, 12.0)?.nodeId).toBe(beforeSnap!.nodeId);
  });
});

describe('TrailGraphService.routeThroughWaypoints', () => {
  it('falls back to a straight line when graph components are disconnected', async () => {
    const graph = new TrailGraphService();

    graph.build([
      lineFeature([
        [12.0, 47.0],
        [12.001, 47.0],
      ]),
      lineFeature([
        [12.1, 47.1],
        [12.101, 47.1],
      ]),
    ]);

    await waitForReady(graph);

    const a = graph.snap(47.0, 12.0);
    const b = graph.snap(47.1, 12.1);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();

    const route = graph.routeThroughWaypoints([
      { lat: a!.lat, lng: a!.lng, nodeId: a!.nodeId },
      { lat: b!.lat, lng: b!.lng, nodeId: b!.nodeId },
    ]);

    expect(route.found).toBe(true);
    expect(route.usedDirectConnect).toBe(true);
    expect(route.geometry).toEqual([
      [a!.lat, a!.lng],
      [b!.lat, b!.lng],
    ]);
    expect(route.segments.some((segment) => segment.sacScale === 'unknown')).toBe(true);
  });

  it('draws a straight transit hop without pathfinding or usedDirectConnect', async () => {
    const graph = new TrailGraphService();

    graph.build([
      lineFeature([
        [12.0, 47.0],
        [12.001, 47.0],
        [12.002, 47.0],
      ]),
    ]);

    await waitForReady(graph);

    const a = graph.snap(47.0, 12.0);
    const b = graph.snap(47.0, 12.002);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();

    const hike = graph.routeThroughWaypoints([
      { lat: a!.lat, lng: a!.lng, nodeId: a!.nodeId },
      { lat: b!.lat, lng: b!.lng, nodeId: b!.nodeId },
    ]);
    expect(hike.usedDirectConnect).toBeFalsy();
    expect(hike.geometry.length).toBeGreaterThan(2);
    expect(hike.segments.every((segment) => !segment.transit)).toBe(true);

    const transit = graph.routeThroughWaypoints([
      { lat: a!.lat, lng: a!.lng, nodeId: a!.nodeId },
      { lat: b!.lat, lng: b!.lng, nodeId: b!.nodeId, link: 'transit' },
    ]);

    expect(transit.found).toBe(true);
    expect(transit.usedDirectConnect).toBeFalsy();
    expect(transit.geometry).toEqual([
      [a!.lat, a!.lng],
      [b!.lat, b!.lng],
    ]);
    expect(transit.segments.some((segment) => segment.transit === true)).toBe(true);
  });

  it('does not merge a transit segment into an adjacent trail segment', async () => {
    const graph = new TrailGraphService();

    graph.build([
      lineFeature([
        [12.0, 47.0],
        [12.001, 47.0],
      ]),
      lineFeature([
        [12.01, 47.0],
        [12.011, 47.0],
      ]),
    ]);

    await waitForReady(graph);

    const a = graph.snap(47.0, 12.0);
    const b = graph.snap(47.0, 12.001);
    const c = graph.snap(47.0, 12.01);
    const d = graph.snap(47.0, 12.011);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(c).not.toBeNull();
    expect(d).not.toBeNull();

    const route = graph.routeThroughWaypoints([
      { lat: a!.lat, lng: a!.lng, nodeId: a!.nodeId },
      { lat: b!.lat, lng: b!.lng, nodeId: b!.nodeId },
      { lat: c!.lat, lng: c!.lng, nodeId: c!.nodeId, link: 'transit' },
      { lat: d!.lat, lng: d!.lng, nodeId: d!.nodeId },
    ]);

    const transitSegments = route.segments.filter((segment) => segment.transit);
    expect(transitSegments).toHaveLength(1);
    expect(transitSegments[0].geometry).toEqual([
      [b!.lat, b!.lng],
      [c!.lat, c!.lng],
    ]);
    expect(route.segments.filter((segment) => !segment.transit).length).toBeGreaterThanOrEqual(2);
  });
});

async function waitForReady(graph: TrailGraphService): Promise<void> {
  for (let attempt = 0; attempt < 50 && !graph.ready(); attempt += 1) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }

  expect(graph.ready()).toBe(true);
}

async function waitForNotExtending(graph: TrailGraphService): Promise<void> {
  for (let attempt = 0; attempt < 50 && graph.extending(); attempt += 1) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }

  expect(graph.extending()).toBe(false);
}
