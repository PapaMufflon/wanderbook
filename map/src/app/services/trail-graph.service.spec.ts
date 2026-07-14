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
