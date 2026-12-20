import { describe, expect, it } from 'vitest';
import { Waypoint } from '../models/route.model';
import { isOvernightHut, toggleOvernightHut } from './overnight-hut.utils';

const route: Waypoint[] = [
  { id: 'a', lat: 47.01, lng: 11.0 },
  { id: 'b', lat: 47.03, lng: 11.0 },
  { id: 'c', lat: 47.05, lng: 11.0 },
];

describe('toggleOvernightHut', () => {
  it('inserts a far hut as an overnight waypoint in the hop with the shortest detour', () => {
    const change = toggleOvernightHut(route, 'Hut', 47.04, 11.001);
    expect(change.kind).toBe('inserted');
    if (change.kind !== 'inserted') return;
    expect(change.index).toBe(2);
    expect(change.waypoints.map((w) => w.id).slice(0, 2)).toEqual(['a', 'b']);
    expect(change.waypoints[2]).toMatchObject({ lat: 47.04, lng: 11.001, overnight: true });
    expect(change.waypoints[3].id).toBe('c');
  });

  it('toggles the overnight mark of a waypoint at the hut', () => {
    const on = toggleOvernightHut(route, 'Hut', 47.0305, 11.0005);
    expect(on).toMatchObject({ kind: 'toggled', index: 1, overnight: true });
    if (on.kind !== 'toggled') return;
    expect(isOvernightHut(on.waypoints, 47.0305, 11.0005)).toBe(true);

    const off = toggleOvernightHut(on.waypoints, 'Hut', 47.0305, 11.0005);
    expect(off).toMatchObject({ kind: 'toggled', overnight: false });
    if (off.kind !== 'toggled') return;
    expect(off.waypoints[1].overnight).toBeUndefined();
  });

  it('refuses the start or end of the route, and routes with fewer than two waypoints', () => {
    expect(toggleOvernightHut(route, 'Hut', 47.0101, 11.0).kind).toBe('refused');
    expect(toggleOvernightHut(route, 'Hut', 47.05, 11.0001).kind).toBe('refused');
    expect(toggleOvernightHut(route.slice(0, 1), 'Hut', 47.03, 11.0).kind).toBe('refused');
  });
});
