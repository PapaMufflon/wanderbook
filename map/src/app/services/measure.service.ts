import { Injectable, computed, signal } from '@angular/core';
import { haversineKm } from '../utils/geo.utils';
import { newUuid } from '../utils/id.utils';

export interface MapPoint {
  lat: number;
  lng: number;
}

export interface PinnedMeasure {
  id: string;
  start: MapPoint;
  end: MapPoint;
  distanceKm: number;
}

export interface ActiveMeasure {
  start: MapPoint;
  end: MapPoint;
}

@Injectable({ providedIn: 'root' })
export class MeasureService {
  readonly active = signal<ActiveMeasure | null>(null);
  readonly pinned = signal<PinnedMeasure[]>([]);

  readonly isMeasuring = computed(() => this.active() != null);

  readonly activeDistanceKm = computed(() => {
    const current = this.active();
    if (!current) {
      return 0;
    }
    return haversineKm(current.start.lat, current.start.lng, current.end.lat, current.end.lng);
  });

  startAt(lat: number, lng: number): void {
    this.active.set({
      start: { lat, lng },
      end: { lat, lng },
    });
  }

  updateEnd(lat: number, lng: number): void {
    const current = this.active();
    if (!current) {
      return;
    }

    this.active.set({
      start: current.start,
      end: { lat, lng },
    });
  }

  pinAt(lat: number, lng: number): void {
    const current = this.active();
    if (!current) {
      return;
    }

    const end = { lat, lng };
    const distanceKm = haversineKm(current.start.lat, current.start.lng, end.lat, end.lng);

    this.pinned.update((measures) => [
      ...measures,
      {
        id: newUuid(),
        start: current.start,
        end,
        distanceKm,
      },
    ]);
    this.active.set(null);
  }

  cancelActive(): void {
    this.active.set(null);
  }

  removePinned(id: string): void {
    this.pinned.update((measures) => measures.filter((measure) => measure.id !== id));
  }

  clearAll(): void {
    this.active.set(null);
    this.pinned.set([]);
  }
}
