import { AfterViewInit, Component, ElementRef, OnDestroy, ViewChild } from '@angular/core';
import * as L from 'leaflet';
import 'leaflet.markercluster';
import {
  Hut,
  HutGeoJsonCollection,
  HutType,
} from '../../models/hut.model';
import {
  SacScale,
  TrailGeoJsonCollection,
  TrailGeoJsonFeature,
} from '../../models/trail.model';
import { createHutMarkerIcon } from './hut-marker.icon';

const EASTERN_ALPS_CENTER: L.LatLngExpression = [47.3, 12.8];
const DEFAULT_ZOOM = 8;
/** Trails are only drawn at/above this zoom (avoids painting 200k+ lines at region scale). */
const TRAIL_MIN_ZOOM = 11;
const TRAIL_MAX_FEATURES = 8000;

const SAC_COLORS: Record<SacScale | 'unknown', string> = {
  T1: '#2563eb',
  T2: '#2563eb',
  T3: '#dc2626',
  T4: '#111111',
  T5: '#111111',
  T6: '#111111',
  unknown: '#9ca3af',
};

interface IndexedTrail {
  feature: TrailGeoJsonFeature;
  bounds: L.LatLngBounds;
}

@Component({
  selector: 'app-hut-map',
  templateUrl: './hut-map.component.html',
  styleUrl: './hut-map.component.scss',
})
export class HutMapComponent implements AfterViewInit, OnDestroy {
  @ViewChild('mapContainer', { static: true })
  private mapContainer!: ElementRef<HTMLDivElement>;

  protected hutCount = 0;
  protected trailCount = 0;
  protected loadError: string | null = null;
  protected loading = true;

  protected readonly legendItems = [
    { label: 'T1–T2', color: SAC_COLORS.T1 },
    { label: 'T3', color: SAC_COLORS.T3 },
    { label: 'T4–T6', color: SAC_COLORS.T4 },
    { label: 'Unknown', color: SAC_COLORS.unknown },
  ] as const;

  private map?: L.Map;
  private clusterGroup?: L.MarkerClusterGroup;
  private trailPaneName = 'sacTrails';
  private trailRenderer?: L.Renderer;
  private trailLayer?: L.GeoJSON;
  private trailIndex: IndexedTrail[] = [];
  private onMapMove = (): void => {
    this.refreshVisibleTrails();
  };

  ngAfterViewInit(): void {
    this.initMap();
    void this.loadData();
  }

  ngOnDestroy(): void {
    this.map?.off('moveend', this.onMapMove);
    this.map?.off('zoomend', this.onMapMove);
    this.clusterGroup?.clearLayers();
    this.trailLayer?.clearLayers();
    this.map?.remove();
    this.map = undefined;
    this.clusterGroup = undefined;
    this.trailLayer = undefined;
    this.trailRenderer = undefined;
    this.trailIndex = [];
  }

  private initMap(): void {
    this.map = L.map(this.mapContainer.nativeElement, {
      center: EASTERN_ALPS_CENTER,
      zoom: DEFAULT_ZOOM,
      preferCanvas: true,
    });

    L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
      attribution:
        'Map data: &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, SRTM | Map style: &copy; <a href="https://opentopomap.org">OpenTopoMap</a> | Huts &amp; trails (sac_scale): OSM',
      maxZoom: 17,
    }).addTo(this.map);

    this.map.createPane(this.trailPaneName);
    const trailPane = this.map.getPane(this.trailPaneName);
    if (trailPane) {
      trailPane.style.zIndex = '350';
    }

    this.trailRenderer = L.canvas({ padding: 0.5, pane: this.trailPaneName });
    this.trailLayer = L.geoJSON(undefined, {
      pane: this.trailPaneName,
      renderer: this.trailRenderer,
      style: (feature) => {
        const scale = feature?.properties?.['sacScale'] as SacScale | undefined;
        return {
          color: SAC_COLORS[scale ?? 'unknown'],
          weight: 3,
          opacity: 0.85,
          lineCap: 'round',
          lineJoin: 'round',
        };
      },
      onEachFeature: (feature, layer) => {
        const props = feature.properties as TrailGeoJsonFeature['properties'] | undefined;
        const name = props?.name || 'Unnamed trail';
        const rating = props?.sacScale ?? 'Unknown';
        layer.bindPopup(`
          <div class="hut-popup">
            <strong class="hut-popup__name">${escapeHtml(name)}</strong>
            <div class="hut-popup__type">${escapeHtml(rating)}</div>
          </div>
        `);
      },
    } as L.GeoJSONOptions).addTo(this.map);

    this.clusterGroup = L.markerClusterGroup({
      maxClusterRadius: 50,
      showCoverageOnHover: false,
      spiderfyOnMaxZoom: true,
    });
    this.map.addLayer(this.clusterGroup);

    this.map.on('moveend', this.onMapMove);
    this.map.on('zoomend', this.onMapMove);
  }

  private async loadData(): Promise<void> {
    this.loading = true;
    this.loadError = null;

    try {
      const [hutResult, trailResult] = await Promise.allSettled([
        this.fetchHuts(),
        this.fetchTrails(),
      ]);

      const errors: string[] = [];

      if (hutResult.status === 'fulfilled') {
        this.renderHuts(hutResult.value);
        this.hutCount = hutResult.value.length;
      } else {
        this.hutCount = 0;
        errors.push(
          hutResult.reason instanceof Error
            ? hutResult.reason.message
            : 'Failed to load huts',
        );
      }

      if (trailResult.status === 'fulfilled') {
        this.trailIndex = trailResult.value;
        this.trailCount = trailResult.value.length;
        this.refreshVisibleTrails();
      } else {
        this.trailCount = 0;
        errors.push(
          trailResult.reason instanceof Error
            ? trailResult.reason.message
            : 'Failed to load trails',
        );
      }

      if (errors.length === 2) {
        this.loadError = errors.join('; ');
      } else if (errors.length === 1) {
        this.loadError = errors[0];
      }
    } finally {
      this.loading = false;
    }
  }

  private async fetchHuts(): Promise<Hut[]> {
    const response = await fetch('/huts.geojson');
    if (!response.ok) {
      throw new Error(`Failed to load huts (${response.status})`);
    }

    const collection = (await response.json()) as HutGeoJsonCollection;
    return collection.features
      .map((feature) => this.featureToHut(feature))
      .filter((hut): hut is Hut => hut != null);
  }

  private async fetchTrails(): Promise<IndexedTrail[]> {
    const response = await fetch('/trails.geojson');
    if (!response.ok) {
      throw new Error(`Failed to load trails (${response.status})`);
    }

    const collection = (await response.json()) as TrailGeoJsonCollection;
    const indexed: IndexedTrail[] = [];

    for (const feature of collection.features) {
      if (feature.geometry?.type !== 'LineString' || feature.geometry.coordinates.length < 2) {
        continue;
      }
      const bounds = lineBounds(feature.geometry.coordinates);
      if (!bounds) {
        continue;
      }
      indexed.push({ feature, bounds });
    }

    return indexed;
  }

  private featureToHut(
    feature: HutGeoJsonCollection['features'][number],
  ): Hut | null {
    const [lng, lat] = feature.geometry.coordinates;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return null;
    }

    const hutType = feature.properties.hutType as HutType;
    if (hutType !== 'alpine_hut' && hutType !== 'wilderness_hut') {
      return null;
    }

    return {
      id: feature.properties.osmId,
      name: feature.properties.name || 'Unnamed hut',
      lat,
      lng,
      elevation: feature.properties.ele,
      hutType,
      operator: feature.properties.operator,
    };
  }

  private renderHuts(huts: Hut[]): void {
    if (!this.map || !this.clusterGroup) {
      return;
    }

    this.clusterGroup.clearLayers();

    const markers = huts.map((hut) => {
      const marker = L.marker([hut.lat, hut.lng], {
        icon: createHutMarkerIcon(hut.hutType),
        title: hut.name,
      });
      marker.bindPopup(this.buildHutPopupHtml(hut));
      return marker;
    });

    this.clusterGroup.addLayers(markers);
  }

  private refreshVisibleTrails(): void {
    if (!this.map || !this.trailLayer) {
      return;
    }

    this.trailLayer.clearLayers();

    if (this.trailIndex.length === 0 || this.map.getZoom() < TRAIL_MIN_ZOOM) {
      return;
    }

    const viewBounds = this.map.getBounds().pad(0.1);
    const visible: TrailGeoJsonFeature[] = [];

    for (const entry of this.trailIndex) {
      if (!viewBounds.intersects(entry.bounds)) {
        continue;
      }
      visible.push(entry.feature);
      if (visible.length >= TRAIL_MAX_FEATURES) {
        break;
      }
    }

    this.trailLayer.addData({
      type: 'FeatureCollection',
      features: visible,
    } as GeoJSON.FeatureCollection);
  }

  private buildHutPopupHtml(hut: Hut): string {
    const typeLabel = hut.hutType === 'alpine_hut' ? 'Alpine hut' : 'Wilderness hut';
    const elevation =
      hut.elevation != null ? `<div class="hut-popup__meta">${Math.round(hut.elevation)} m</div>` : '';
    const operator = hut.operator
      ? `<div class="hut-popup__meta">${escapeHtml(hut.operator)}</div>`
      : '';

    return `
      <div class="hut-popup">
        <strong class="hut-popup__name">${escapeHtml(hut.name)}</strong>
        <div class="hut-popup__type">${typeLabel}</div>
        ${elevation}
        ${operator}
      </div>
    `;
  }
}

function lineBounds(coordinates: [number, number][]): L.LatLngBounds | null {
  let minLat = Infinity;
  let minLng = Infinity;
  let maxLat = -Infinity;
  let maxLng = -Infinity;

  for (const [lng, lat] of coordinates) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      continue;
    }
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
  }

  if (!Number.isFinite(minLat) || !Number.isFinite(minLng)) {
    return null;
  }

  return L.latLngBounds([minLat, minLng], [maxLat, maxLng]);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}
