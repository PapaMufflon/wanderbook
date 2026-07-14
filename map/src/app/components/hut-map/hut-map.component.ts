import { AfterViewInit, Component, ElementRef, OnDestroy, ViewChild } from '@angular/core';
import * as L from 'leaflet';
import 'leaflet.markercluster';
import {
  Hut,
  HutGeoJsonCollection,
  HutType,
} from '../../models/hut.model';
import { createHutMarkerIcon } from './hut-marker.icon';

const EASTERN_ALPS_CENTER: L.LatLngExpression = [47.3, 12.8];
const DEFAULT_ZOOM = 8;

@Component({
  selector: 'app-hut-map',
  templateUrl: './hut-map.component.html',
  styleUrl: './hut-map.component.scss',
})
export class HutMapComponent implements AfterViewInit, OnDestroy {
  @ViewChild('mapContainer', { static: true })
  private mapContainer!: ElementRef<HTMLDivElement>;

  protected hutCount = 0;
  protected loadError: string | null = null;
  protected loading = true;

  private map?: L.Map;
  private clusterGroup?: L.MarkerClusterGroup;

  ngAfterViewInit(): void {
    this.initMap();
    void this.loadHuts();
  }

  ngOnDestroy(): void {
    this.clusterGroup?.clearLayers();
    this.map?.remove();
    this.map = undefined;
    this.clusterGroup = undefined;
  }

  private initMap(): void {
    this.map = L.map(this.mapContainer.nativeElement, {
      center: EASTERN_ALPS_CENTER,
      zoom: DEFAULT_ZOOM,
    });

    L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
      attribution:
        'Map data: &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, SRTM | Map style: &copy; <a href="https://opentopomap.org">OpenTopoMap</a> | Huts: OSM',
      maxZoom: 17,
    }).addTo(this.map);

    this.clusterGroup = L.markerClusterGroup({
      maxClusterRadius: 50,
      showCoverageOnHover: false,
      spiderfyOnMaxZoom: true,
    });
    this.map.addLayer(this.clusterGroup);
  }

  private async loadHuts(): Promise<void> {
    this.loading = true;
    this.loadError = null;

    try {
      const response = await fetch('/huts.geojson');
      if (!response.ok) {
        throw new Error(`Failed to load huts (${response.status})`);
      }

      const collection = (await response.json()) as HutGeoJsonCollection;
      const huts = collection.features
        .map((feature) => this.featureToHut(feature))
        .filter((hut): hut is Hut => hut != null);

      this.renderHuts(huts);
      this.hutCount = huts.length;
    } catch (err) {
      console.error(err);
      this.loadError = err instanceof Error ? err.message : 'Failed to load huts';
      this.hutCount = 0;
    } finally {
      this.loading = false;
    }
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
      marker.bindPopup(this.buildPopupHtml(hut));
      return marker;
    });

    this.clusterGroup.addLayers(markers);
  }

  private buildPopupHtml(hut: Hut): string {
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

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}
