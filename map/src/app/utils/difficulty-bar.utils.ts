import { SavedRoute } from '../models/route.model';
import { countedRouteSegments, totalRouteLengthKm } from './route-profile.utils';

/** Difficulty groups, matching the map's trail colors (blue / red / black). */
export const DIFFICULTY_GROUPS = [
  { key: 'easy', scales: ['T1', 'T2'], rgb: '37, 99, 235' },
  { key: 'medium', scales: ['T3'], rgb: '220, 38, 38' },
  { key: 'hard', scales: ['T4', 'T5', 'T6'], rgb: '17, 17, 17' },
] as const;

const BAR_ALPHA = 0.16;

/** Share (0–1) of SAC-rated hiking distance per difficulty group. Empty when nothing is rated. */
export function routeDifficultyShares(route: SavedRoute): number[] {
  const km = DIFFICULTY_GROUPS.map(() => 0);
  for (const segment of countedRouteSegments(route)) {
    const index = DIFFICULTY_GROUPS.findIndex((group) =>
      (group.scales as readonly string[]).includes(segment.sacScale),
    );
    if (index >= 0) {
      km[index] += totalRouteLengthKm(segment.geometry);
    }
  }
  const total = km.reduce((sum, value) => sum + value, 0);
  return total > 0 ? km.map((value) => value / total) : [];
}

/** Horizontal stacked bar as a CSS background, or null when the route has no rated segments. */
export function routeDifficultyBackground(route: SavedRoute): string | null {
  const shares = routeDifficultyShares(route);
  if (shares.length === 0) {
    return null;
  }
  const stops: string[] = [];
  let start = 0;
  shares.forEach((share, i) => {
    if (share <= 0) {
      return;
    }
    const end = start + share * 100;
    const color = `rgba(${DIFFICULTY_GROUPS[i].rgb}, ${BAR_ALPHA})`;
    stops.push(`${color} ${start.toFixed(2)}%`, `${color} ${end.toFixed(2)}%`);
    start = end;
  });
  return `linear-gradient(to right, ${stops.join(', ')})`;
}
