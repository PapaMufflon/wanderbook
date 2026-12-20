import * as L from 'leaflet';
import type { Hut, HutResearch, HutType } from '../../models/hut.model';

const HUT_COLORS: Record<HutType, { fill: string; stroke: string }> = {
  alpine_hut: { fill: '#c45c26', stroke: '#8a3d14' },
  wilderness_hut: { fill: '#5a7a4a', stroke: '#3a5230' },
};
/** Likely an Alm without beds, not researched yet. */
const ALM_COLORS = { fill: '#8d949a', stroke: '#5c6369' };

/**
 * "Heumoosalm", "Wenger Alm", "Steiner-Hochalm": the name ends a word in "alm". Not "…almhütte"
 * or "Almgasthof", which are more often huts with beds.
 */
const ALM_NAME = /alm(?=$|[\s\-–(),/])/i;

/** Almen are often just restaurants without beds; until research says otherwise, show them grey. */
export function isUnresearchedAlm(hut: Pick<Hut, 'name' | 'research'>): boolean {
  return !hut.research && ALM_NAME.test(hut.name);
}

const STAR_SVG =
  '<svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true"><path fill="#e0a800" d="M8 1.2l2 4.3 4.7.5-3.5 3.2 1 4.6L8 11.5l-4.2 2.3 1-4.6L1.3 6l4.7-.5z"/></svg>';
const FLAME_SVG =
  '<svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true"><path fill="#d9480f" d="M8 1c.6 2.7 4.5 4.4 4.5 8.3A4.5 4.5 0 0 1 3.5 9.3c0-2 1-3.2 2.1-4.1-.1 1.5.5 2.6 1.4 2.9C7 6 6.6 3.3 8 1z"/></svg>';
const BED_SVG =
  '<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path fill="#3d5160" d="M1 4h1.5v5H7V6.5h5.5A2.5 2.5 0 0 1 15 9v4h-1.5v-1.5h-11V13H1zM4.5 8.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z"/></svg>';

/**
 * Only the full-colour brown huts cluster when zoomed out. The others (wilderness huts, grey Almen,
 * faded huts without beds or with unknown beds) are hidden where they would join a cluster.
 */
export function isClusteredHut(hut: Pick<Hut, 'name' | 'hutType' | 'research'>): boolean {
  return (
    hut.hutType === 'alpine_hut' &&
    !isUnresearchedAlm(hut) &&
    !(hut.research && (hasNoBeds(hut.research) || hasUnknownBeds(hut.research)))
  );
}

/**
 * Which hidden-when-crowded huts win a spot first: lower comes first. Huts with unknown beds rank
 * with unresearched Almen: either may still have beds, unlike huts known to have none.
 */
export function declutterRank(hut: Pick<Hut, 'name' | 'hutType' | 'research'>): number {
  if (hut.research && hasNoBeds(hut.research)) {
    return 2;
  }
  return isUnresearchedAlm(hut) || (hut.research && hasUnknownBeds(hut.research)) ? 1 : 0;
}

export function createHutMarkerIcon(hut: Pick<Hut, 'name' | 'hutType' | 'research'>): L.DivIcon {
  const { hutType, research } = hut;
  const alm = isUnresearchedAlm(hut);
  const { fill, stroke } = alm ? ALM_COLORS : HUT_COLORS[hutType];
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

  const classes = ['hut-marker-icon'];
  if (research) {
    classes.push('hut-marker-icon--researched');
    if (hasNoBeds(research)) {
      classes.push('hut-marker-icon--no-beds');
    } else if (hasUnknownBeds(research)) {
      classes.push('hut-marker-icon--unknown-beds');
    }
  }

  return L.divIcon({
    className: classes.join(' '),
    // A hut marked "no beds" by hand has no real stats to show.
    html: research && !research.manual ? svg + hutStatsHtml(research) : svg,
    iconSize: [28, 35],
    iconAnchor: [14, 35],
    popupAnchor: [0, -32],
  });
}

/**
 * Research found that the hut has no sleeping places (total 0), or the user faded it out by hand. Unknown (null) is not the same as
 * none, so those huts stay fully visible. Research saved before `totalBeds` existed falls back to
 * the split counts: no count above 0 and at least one 0.
 */
function hasNoBeds(research: HutResearch): boolean {
  // Faded by hand (e.g. beds only in winter): treated as no beds, whatever research found.
  if (research.fadedByHand) {
    return true;
  }
  if (research.totalBeds !== undefined) {
    return research.totalBeds === 0;
  }
  const counts = [research.dormBeds, research.roomBeds];
  return counts.some((n) => n === 0) && !counts.some((n) => n != null && n > 0);
}

/**
 * Research found no bed count at all: neither the split nor a total. It may still be a hut with
 * beds, so these huts are only half faded and their label shows "?".
 */
function hasUnknownBeds(research: HutResearch): boolean {
  return research.dormBeds == null && research.roomBeds == null && research.totalBeds == null;
}

/** Lager/Zimmer when both are known; otherwise the total when only that is known; "?" if none is. */
function bedsLabel(research: HutResearch): string {
  if (hasUnknownBeds(research)) {
    return '?';
  }
  const { dormBeds, roomBeds, totalBeds } = research;
  if ((dormBeds == null || roomBeds == null) && totalBeds != null) {
    return String(totalBeds);
  }
  const beds = (n: number | null) => (n == null ? '–' : String(n));
  return `${beds(dormBeds)}/${beds(roomBeds)}`;
}

/**
 * A small label under the pin: rating, popularity and beds (Lager/Zimmer). Hidden by CSS until
 * the map is zoomed in far enough (see `.hut-stats-visible`).
 */
function hutStatsHtml(research: HutResearch): string {
  const rating = research.rating == null ? '–' : research.rating.toFixed(1);
  return `
<div class="hut-stats" title="Rating · popularity (1–100) · beds Lager/Zimmer, or in all if not split">
  <span class="hut-stats__item">${STAR_SVG}${rating}</span>
  <span class="hut-stats__item">${FLAME_SVG}${research.popularity}</span>
  <span class="hut-stats__item">${BED_SVG}${bedsLabel(research)}</span>
</div>`;
}
