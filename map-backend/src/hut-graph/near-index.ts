import { haversineM } from './graph.js';

const CELL_DEG = 0.01;

/**
 * Answers "is this point within `radiusM` of any of these lines?" quickly, for scoring tours
 * against the routes already saved. Lines are [lat, lng] polylines; they are densified so that
 * checking against their vertices is accurate to a few percent of the radius.
 */
export class NearIndex {
  private readonly cells = new Map<string, Array<[number, number]>>();
  private readonly reachLat: number;

  constructor(
    lines: ReadonlyArray<ReadonlyArray<[number, number]>>,
    readonly radiusM: number,
  ) {
    this.reachLat = Math.ceil(radiusM / 111_000 / CELL_DEG);
    const spacingM = radiusM / 4;
    for (const line of lines) {
      for (let i = 0; i < line.length; i += 1) {
        this.add(line[i]);
        if (i === 0) {
          continue;
        }
        const [lat1, lng1] = line[i - 1];
        const [lat2, lng2] = line[i];
        const steps = Math.floor(haversineM(lat1, lng1, lat2, lng2) / spacingM);
        for (let step = 1; step < steps; step += 1) {
          const t = step / steps;
          this.add([lat1 + (lat2 - lat1) * t, lng1 + (lng2 - lng1) * t]);
        }
      }
    }
  }

  get isEmpty(): boolean {
    return this.cells.size === 0;
  }

  isNear(lat: number, lng: number): boolean {
    const cellLat = Math.floor(lat / CELL_DEG);
    const cellLng = Math.floor(lng / CELL_DEG);
    const reachLng = Math.ceil(this.reachLat / Math.cos((lat * Math.PI) / 180));
    for (let dLat = -this.reachLat; dLat <= this.reachLat; dLat += 1) {
      for (let dLng = -reachLng; dLng <= reachLng; dLng += 1) {
        for (const [pLat, pLng] of this.cells.get(`${cellLat + dLat},${cellLng + dLng}`) ?? []) {
          if (haversineM(lat, lng, pLat, pLng) <= this.radiusM) {
            return true;
          }
        }
      }
    }
    return false;
  }

  private add(point: [number, number]): void {
    const key = `${Math.floor(point[0] / CELL_DEG)},${Math.floor(point[1] / CELL_DEG)}`;
    const bucket = this.cells.get(key);
    if (bucket) {
      bucket.push(point);
    } else {
      this.cells.set(key, [point]);
    }
  }
}
