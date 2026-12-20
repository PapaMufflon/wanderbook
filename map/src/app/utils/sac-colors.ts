import { RouteSegmentScale } from '../models/route.model';
import { SacScale } from '../models/trail.model';

export const ROAD_SEGMENT_COLOR = '#94a3b8';
export const TRANSIT_SEGMENT_COLOR = '#a855f7';

export const SAC_COLORS: Record<SacScale | 'unknown', string> = {
  T1: '#2563eb',
  T2: '#2563eb',
  T3: '#dc2626',
  T4: '#111111',
  T5: '#111111',
  T6: '#111111',
  unknown: '#9ca3af',
};

export function getRouteSegmentColor(scale: RouteSegmentScale, transit = false): string {
  if (transit) {
    return TRANSIT_SEGMENT_COLOR;
  }
  if (scale === 'road') {
    return ROAD_SEGMENT_COLOR;
  }
  return SAC_COLORS[scale];
}
