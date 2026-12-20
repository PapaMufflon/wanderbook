export interface ScreenPoint {
  x: number;
  y: number;
}

/**
 * Which candidates can be shown without coming within `radius` pixels of a blocker, or of a
 * candidate shown before them (in the order given). Blockers are always shown; candidates that
 * would crowd them are hidden instead. A grid of `radius`-sized cells keeps it fast for thousands
 * of points.
 */
export function spreadOut(blockers: ScreenPoint[], candidates: ScreenPoint[], radius: number): boolean[] {
  const cells = new Map<string, ScreenPoint[]>();
  const key = (cx: number, cy: number) => `${cx},${cy}`;
  const add = (p: ScreenPoint) => {
    const k = key(Math.floor(p.x / radius), Math.floor(p.y / radius));
    const cell = cells.get(k);
    if (cell) {
      cell.push(p);
    } else {
      cells.set(k, [p]);
    }
  };
  const crowded = (p: ScreenPoint) => {
    const cx = Math.floor(p.x / radius);
    const cy = Math.floor(p.y / radius);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (const q of cells.get(key(cx + dx, cy + dy)) ?? []) {
          if ((p.x - q.x) ** 2 + (p.y - q.y) ** 2 <= radius * radius) {
            return true;
          }
        }
      }
    }
    return false;
  };

  blockers.forEach(add);
  return candidates.map((p) => {
    if (crowded(p)) {
      return false;
    }
    add(p);
    return true;
  });
}
