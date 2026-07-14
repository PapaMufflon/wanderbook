import * as L from 'leaflet';
import type { HutType } from '../../models/hut.model';

const HUT_COLORS: Record<HutType, { fill: string; stroke: string }> = {
  alpine_hut: { fill: '#c45c26', stroke: '#8a3d14' },
  wilderness_hut: { fill: '#5a7a4a', stroke: '#3a5230' },
};

export function createHutMarkerIcon(hutType: HutType): L.DivIcon {
  const { fill, stroke } = HUT_COLORS[hutType];
  const roof =
    hutType === 'alpine_hut'
      ? `<path fill="${stroke}" d="M8 14 L16 6 L24 14 Z"/>`
      : `<path fill="${stroke}" d="M9 14 L16 8 L23 14 Z"/>`;

  const svg = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 40" width="28" height="35" aria-hidden="true">
  <path fill="${fill}" stroke="${stroke}" stroke-width="1.5"
    d="M16 0C9.4 0 4 5.4 4 12c0 9 12 28 12 28s12-19 12-28C28 5.4 22.6 0 16 0z"/>
  <circle cx="16" cy="12" r="8" fill="#fff"/>
  ${roof}
  <rect x="11" y="14" width="10" height="7" rx="0.5" fill="${stroke}"/>
  <rect x="14.5" y="16" width="3" height="5" fill="#fff"/>
</svg>`;

  return L.divIcon({
    className: 'hut-marker-icon',
    html: svg,
    iconSize: [28, 35],
    iconAnchor: [14, 35],
    popupAnchor: [0, -32],
  });
}
