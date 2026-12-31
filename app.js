import { SafeRouter, MODES, isCanalName } from './router.js';
import { planRoute, CAT_INFO, fmtDist, fmtTime, pointAt, sliceRoute, bearing } from './directions.js';
import { unlockAudio, say, stop as stopVoice, preferVoice, englishVoices, onVoicesChanged, voiceTitle, voiceQuality } from './voice.js';
import { loadStreets } from './streets.js';
import { loadPlaces, findPostcode } from './places.js';

const LONDON_BBOX = [-0.56, 51.26, 0.36, 51.70];
const PHOTON = 'https://photon.komoot.io';
const SOURCE_MAP = 'https://www.google.com/maps/d/viewer?mid=1XlpvN9R-Wg7qZHyezO8y-eVlftr4e0WX';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const IS_ANDROID = /Android/.test(navigator.userAgent);
const STANDALONE = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

// ---------- Preferences (per-device conveniences only) ----------
const store = {
  get(k, d) { try { const v = localStorage.getItem('saferide.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('saferide.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

// Parks in the source map close at night. Rough London dusk/dawn by month.
const DAYLIGHT = [[8, 16], [7.3, 17], [6.3, 18], [6.3, 19.7], [5.3, 20.5], [4.8, 21.2], [5, 21], [5.8, 20.3], [6.6, 19.2], [7.3, 18], [7.1, 16.3], [8, 15.9]];
function parksLikelyClosed(d = new Date()) {
  const [rise, set] = DAYLIGHT[d.getMonth()];
  const h = d.getHours() + d.getMinutes() / 60;
  return h < rise || h > set - 0.5;
}

// Whether SafeRide uses your location and compass (Settings > Location & compass).
// A site can't take back a permission the browser gave it, so "off" means
// SafeRide stops asking for and reading them.
const use = { location: store.get('useLocation', true), compass: store.get('useCompass', true) };
const startPlace = () => (use.location ? { current: true } : null);

const state = {
  from: startPlace(),
  to: null,
  mode: store.get('mode', 'safest'), // until you pick another, which is then kept
  avoidShared: store.get('avoidShared', false),
  avoidCanals: store.get('avoidCanals', false),
  avoidParks: parksLikelyClosed(),
  parksAuto: true,
  route: null,
  here: null,
  gpsHeading: null, // direction of travel from GPS (only meaningful when moving)
  speed: 0,         // m/s, from GPS
  routeSeq: 0,
};

let router = null;
const routerReady = fetch('data/network.json').then((r) => r.json()).then((d) => { router = new SafeRouter(d); });
// Offline support (sw.js). Registered once the data has loaded, so installing it
// re-checks files already in the browser's cache rather than downloading them twice.
routerReady.then(() => navigator.serviceWorker?.register('sw.js')).catch(() => {});

// ---------- Theme ----------
// Light or dark: the choice in Settings > Appearance, or with "System", the
// device's setting (followed live). Both use OpenFreeMap's Liberty base map
// (recoloured for dark, below), with the colours our overlays need to stand
// out on each.
const BASE_MAP = 'https://tiles.openfreemap.org/styles/liberty';
// Satellite view: Esri's World Imagery, on the free tier of an ArcGIS Location
// Platform account (2 million tiles a month; past that the tiles stop, nothing
// is charged). The key is public by design: all it can load is basemaps.
// Without a key there's no Map/Satellite button.
const ESRI_KEY = 'AAPTawbga-r2mo3A21u6WxO6KJQ..PK7FmMKa6DsNvIFNRA38IvpZq1lV00PD0P77PfrJvgLe7qNy-NpLJ6tgEA9axp_R08wJwjmRkwaXbLw4UNWQPdlXYmAlPxRKd-RVgdaYOygAYhIZMN2ir6o-q8mRYSDQq-PXC4Pap7zHAMJZhNd73GzNUNjftmeLkmiMn8-sjBlZx0AQIL9VlWnT07Ceh0XRY5AnWykG9LzAf9JgZ65KgIEnOfKNNgZeKzS0BE-ETXZwEVXoS6xxgErISms.AT1_e8CxYpr5';
const SATELLITE = `https://ibasemaps-api.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}?token=${ESRI_KEY}`;
const ESRI_CREDIT = 'Powered by <a href="https://www.esri.com" target="_blank" rel="noopener">Esri</a> · Esri, Maxar, Earthstar Geographics, and the GIS User Community';
const THEMES = {
  light: {
    casing: '#ffffff', casingOpacity: 0.85, done: '#d5dae3', stepEdge: '#ffffff', stepOpacity: 0.9,
    ltn: '#5c6bc0', planned: '#c77dd6', construction: '#8a6d3b', arrive: '#14213d',
  },
  dark: {
    casing: '#1b2130', casingOpacity: 0.7, done: '#6b7489', stepEdge: '#ffffff', stepOpacity: 0.3,
    ltn: '#9fa8ff', planned: '#e0aaf0', construction: '#d1ae74', arrive: '#3d4a63',
  },
};

// Dark mode's base map: Liberty with its colours swapped for dark ones, so it
// keeps the light map's detail (parks, water, road types, landuse, 3D
// buildings) instead of a single blue-grey. Everything stays low in lightness
// and colour, so the cycle routes on top still stand out.
const DARK_MAP = {
  land: '#1e2531', residential: '#232b38', building: '#2b3342', buildingEdge: '#343d4e',
  water: '#13314f', waterway: '#1f4b78',
  park: '#1b3326', parkEdge: '#24432f', wood: '#1e3a29', grass: '#1f3628', wetland: '#1c3833', pitch: '#22392b', cemetery: '#25362a',
  hospital: '#3a2732', school: '#34311f', sand: '#393526', ice: '#2a3440', aeroway: '#283041', runway: '#363f51',
  pedestrian: '#2a3241', casing: '#151b25', minor: '#3a4457', service: '#323b4c', path: '#46516a', major: '#4f5b71', majorCasing: '#262e3c',
  motorway: '#6d5c3f', motorwayCasing: '#3a3125', rail: '#4c5568', boundary: '#56617a',
  label: '#cdd4e2', labelMinor: '#9ba5b8', roadLabel: '#909bb0', waterLabel: '#72a6dc', transitLabel: '#84b4e8', halo: '#151b25',
};
const D = DARK_MAP;
// [layer id pattern, paint to use]; the first match wins. null hides the layer,
// and a null paint value drops that property (Liberty's light textures).
const DARK_RULES = [
  [/^background$/, { 'background-color': D.land }],
  [/^natural_earth$/, null],
  [/^park$/, { 'fill-color': D.park, 'fill-outline-color': D.parkEdge }],
  [/^park_outline$/, { 'line-color': D.parkEdge }],
  [/^landuse_residential$/, { 'fill-color': D.residential }],
  [/^landcover_wood$/, { 'fill-color': D.wood }],
  [/^landcover_grass$/, { 'fill-color': D.grass }],
  [/^landcover_ice$/, { 'fill-color': D.ice }],
  [/^landcover_sand$/, { 'fill-color': D.sand }],
  [/^landcover_wetland$/, { 'fill-color': D.wetland, 'fill-pattern': null }],
  [/^road_area_pattern$/, { 'fill-color': D.pedestrian, 'fill-pattern': null }],
  [/^landuse_(pitch|track)$/, { 'fill-color': D.pitch }],
  [/^landuse_cemetery$/, { 'fill-color': D.cemetery }],
  [/^landuse_hospital$/, { 'fill-color': D.hospital }],
  [/^landuse_school$/, { 'fill-color': D.school }],
  [/^water$/, { 'fill-color': D.water }],
  [/^waterway_(tunnel|river|other)$/, { 'line-color': D.waterway }],
  [/^aeroway_fill$/, { 'fill-color': D.aeroway }],
  [/^aeroway_(runway|taxiway)$/, { 'line-color': D.runway }],
  [/_rail(_hatching)?$/, { 'line-color': D.rail }],
  [/motorway(_link)?_casing$/, { 'line-color': D.motorwayCasing }],
  [/(link|secondary_tertiary|trunk_primary)_casing$/, { 'line-color': D.majorCasing }],
  [/_casing$/, { 'line-color': D.casing }],
  [/motorway(_link)?$/, { 'line-color': D.motorway }],
  [/(link|secondary_tertiary|trunk_primary)$/, { 'line-color': D.major }],
  [/service_track$/, { 'line-color': D.service }],
  [/(minor|street)$/, { 'line-color': D.minor }],
  [/path_pedestrian$/, { 'line-color': D.path }],
  [/^building$/, { 'fill-color': D.building, 'fill-outline-color': D.buildingEdge }],
  [/^building-3d$/, { 'fill-extrusion-color': D.building }],
  [/^boundary/, { 'line-color': D.boundary }],
  [/^(waterway_line_label|water_name)/, { 'text-color': D.waterLabel }],
  [/^poi_transit$/, { 'text-color': D.transitLabel }],
  [/^(poi_|airport|label_other|label_state|highway-name-path)/, { 'text-color': D.labelMinor }],
  [/^highway-name/, { 'text-color': D.roadLabel }],
  [/^label_/, { 'text-color': D.label }],
];
function darkBaseMap(style) {
  for (const layer of style.layers) {
    // A rule only applies to the kind of layer its paint is for (road names are labels, not lines).
    const prefix = layer.type === 'symbol' ? 'text-' : layer.type + '-';
    const rule = DARK_RULES.find(([re, paint]) => re.test(layer.id) && (paint === null || Object.keys(paint).some((k) => k.startsWith(prefix))));
    if (rule?.[1] === null) { layer.layout = { ...layer.layout, visibility: 'none' }; continue; }
    if (rule) {
      layer.paint = { ...layer.paint, ...rule[1] };
      for (const k in layer.paint) if (layer.paint[k] === null) delete layer.paint[k];
    }
    // Labels get a dark halo instead of a white one; not road numbers, which are
    // dark on a white shield and would smudge.
    if (layer.type === 'symbol' && layer.layout?.['text-field'] && !/shield/.test(layer.id)) {
      layer.paint = { 'text-halo-width': 1.2, ...layer.paint, 'text-halo-color': D.halo };
    }
  }
  return style;
}
// Loads (or reloads) the base map for the current theme; addOverlays then adds ours.
function loadBaseMap() {
  map.setStyle(BASE_MAP, { diff: false, transformStyle: theme === 'dark' ? (_, next) => darkBaseMap(next) : undefined });
}
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
let themePref = store.get('theme', 'system'); // 'system' | 'light' | 'dark'
const resolveTheme = () => (themePref === 'light' || themePref === 'dark' ? themePref : darkQuery.matches ? 'dark' : 'light');
let theme = resolveTheme();
document.documentElement.dataset.theme = theme; // styles.css keys the dark colours off this
const T = () => THEMES[theme];
// Accessibility setting: route colours that avoid red-against-green.
let colorBlind = store.get('colorBlind', false);
const colorKey = () => (colorBlind ? (theme === 'dark' ? 'cbDark' : 'cbLight') : theme);
const applyCatColors = () => { for (const info of Object.values(CAT_INFO)) info.color = info[colorKey()]; };
applyCatColors();
const routeColorExpr = () => ['match', ['get', 'c'], ...Object.entries(CAT_INFO).flatMap(([c, i]) => [c, i.color]), '#888'];

// ---------- Map ----------
// Riding and previewing, the map tilts to show more of the road ahead.
// Otherwise it's flat, seen from straight above, unless Settings > 3D map is
// on: then two fingers tilt it, and the buildings stand up.
let map3d = store.get('map3d', false);
const map = new maplibregl.Map({
  container: 'map',
  center: [-0.118, 51.509],
  zoom: 12,
  minZoom: 9,
  maxBounds: [[-1.3, 51.0], [1.0, 52.0]],
  attributionControl: false,
  pitchWithRotate: false,
});
loadBaseMap();

// Map credits live in Settings > Map credits. OpenStreetMap's licence also asks
// for them on the map when it first opens; that line fades after five seconds,
// or as soon as you move the map, as its guidelines allow. In satellite view
// Esri's credit has to stay on the map, so at that point it shrinks instead:
// to one line (cut short if it doesn't fit) on computers, and to an ⓘ button
// on phones, as Esri's guidelines allow. Tap it to read it all.
const OSM_COPYRIGHT = 'https://www.openstreetmap.org/copyright';
const OSM_CREDIT = `© <a href="${OSM_COPYRIGHT}" target="_blank" rel="noopener">OpenStreetMap</a>`;
const BASE_CREDIT = `${OSM_CREDIT} · <a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> · © <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a>`;
const INFO_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 11v5.5M12 7.5v.01" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>';
const launchCredit = document.body.appendChild(Object.assign(document.createElement('div'), {
  className: 'launch-credit', innerHTML: BASE_CREDIT,
}));
let creditFaded = false, creditOpen = false, creditTimer, creditHtml;
function renderCredit() {
  const satellite = !!(ESRI_KEY && layerPrefs.satellite);
  const html = satellite
    ? `<span>${ESRI_CREDIT} · ${OSM_CREDIT}</span><button class="credit-i" type="button" aria-label="Map credits">${INFO_ICON}</button>`
    : BASE_CREDIT;
  if (html !== creditHtml) launchCredit.innerHTML = creditHtml = html; // keeps the button's focus
  launchCredit.classList.toggle('is-gone', creditFaded && !satellite);
  launchCredit.classList.toggle('is-compact', creditFaded && satellite && !creditOpen);
}
// The whole credit, for a few seconds: on tapping it, or turning satellite on.
function openCredit() {
  creditOpen = true;
  renderCredit();
  clearTimeout(creditTimer);
  creditTimer = setTimeout(() => { creditOpen = false; renderCredit(); }, 6000);
}
launchCredit.addEventListener('click', (e) => {
  if (e.target.closest('a') || !creditFaded) return;
  if (!creditOpen) return openCredit();
  creditOpen = false;
  clearTimeout(creditTimer);
  renderCredit();
});
const fadeLaunchCredit = () => { creditFaded = true; renderCredit(); };
setTimeout(fadeLaunchCredit, 5000);
map.once('click', fadeLaunchCredit);
map.on('movestart', (e) => { if (e.originalEvent) fadeLaunchCredit(); }); // you moved it, not the app

const NET_CATS = ['quiet', 'lane', 'park', 'shared', 'canal', 'popup', 'protected'];
const NET_LAYERS = NET_CATS.map((c) => 'net-' + c);
const OPTIONAL_LAYERS = { satellite: ['satellite'], ltn: ['ltn-fill', 'ltn-line'], planned: ['net-planned'], construction: ['net-construction'] };
const layerPrefs = store.get('layers', { ltn: true, planned: false, construction: false });

const lineWidth = (lo, hi) => ['interpolate', ['linear'], ['zoom'], 10, lo, 13, (lo + hi) / 2, 17, hi];

const overlayData = Promise.all([
  fetch('data/display.json').then((r) => r.json()).then((display) => {
    // Canal towpaths get their own colour, whichever category the source map files them under.
    for (const f of display.features) {
      if (NET_CATS.includes(f.properties.c) && isCanalName(f.properties.n ?? '')) f.properties.c = 'canal';
    }
    return display;
  }),
  fetch('data/ltn.json').then((r) => r.json()),
]);

// What's drawn on the route overlays, kept so a theme switch (which reloads the
// base map and drops our layers) can put it all back.
const overlay = { route: empty(), 'route-flow-src': empty(), 'route-done-src': empty(), 'route-step-src': empty() };
function setOverlay(id, data) {
  overlay[id] = data;
  map.getSource(id)?.setData(data);
}

map.on('load', () => {
  map.resize(); // in case the page was laid out while hidden
  map.on('click', onMapClick);
  for (const id of NET_LAYERS) {
    map.on('mouseenter', id, () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', id, () => { map.getCanvas().style.cursor = ''; });
  }
});

// Runs for the first base map and again after every theme switch.
map.on('style.load', addOverlays);
map.on('style.load', applyMapView);

// Flat, the base map's flat buildings carry on past zoom 14, where its 3D ones
// would take over.
function applyMapView() {
  if (map3d) map.touchPitch.enable(); else map.touchPitch.disable();
  if (map.getLayer('building')) map.setLayerZoomRange('building', 13, map3d ? 14 : 24);
  if (map.getLayer('building-3d')) map.setLayoutProperty('building-3d', 'visibility', map3d ? 'visible' : 'none');
}

async function addOverlays() {
  const [display, ltn] = await overlayData;
  if (map.getSource('net')) return; // this style already has them
  const t = T();
  // Draw above roads, bridges and buildings but under the labels.
  const styleLayers = map.getStyle().layers;
  const before = styleLayers[styleLayers.findLastIndex((l) => l.type !== 'symbol') + 1]?.id;
  map.addSource('ltn', { type: 'geojson', data: ltn });
  map.addSource('net', { type: 'geojson', data: display });
  for (const id of Object.keys(overlay)) map.addSource(id, { type: 'geojson', data: overlay[id], lineMetrics: id === 'route-flow-src' });

  // Satellite imagery covers the base map but stays under our lines and the
  // labels. While it's hidden none of its tiles are loaded.
  if (ESRI_KEY) {
    map.addSource('satellite', { type: 'raster', tiles: [SATELLITE], tileSize: 256, maxzoom: 19 });
    map.addLayer({
      id: 'satellite', type: 'raster', source: 'satellite', layout: { visibility: 'none' },
      paint: { 'raster-brightness-max': theme === 'dark' ? 0.75 : 1 },
    }, before);
  }
  map.addLayer({ id: 'ltn-fill', type: 'fill', source: 'ltn', minzoom: 11, paint: { 'fill-color': t.ltn, 'fill-opacity': 0.08 } }, before);
  map.addLayer({ id: 'ltn-line', type: 'line', source: 'ltn', minzoom: 11, paint: { 'line-color': t.ltn, 'line-opacity': 0.35, 'line-width': 1 } }, before);
  for (const [id, dash] of [['planned', [2, 2]], ['construction', [1, 1.5]]]) {
    map.addLayer({
      id: 'net-' + id, type: 'line', source: 'net', filter: ['==', ['get', 'c'], id],
      layout: { 'line-cap': 'butt' },
      paint: { 'line-color': t[id], 'line-width': lineWidth(1, 4), 'line-dasharray': dash, 'line-opacity': 0.8 },
    }, before);
  }
  const widths = { quiet: [0.8, 2.5], lane: [0.8, 2.5], park: [1.2, 4], shared: [1.2, 4], canal: [1.2, 4], popup: [1.5, 5], protected: [1.8, 6] };
  // An edge in the map's own tone keeps the routes readable over the base map.
  map.addLayer({
    id: 'net-casing', type: 'line', source: 'net', minzoom: 12,
    filter: ['in', ['get', 'c'], ['literal', NET_CATS]],
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': t.casing, 'line-width': lineWidth(2, 9), 'line-opacity': t.casingOpacity },
  }, before);
  for (const c of NET_CATS) {
    map.addLayer({
      id: 'net-' + c, type: 'line', source: 'net', filter: ['==', ['get', 'c'], c],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': CAT_INFO[c].color, 'line-width': lineWidth(...widths[c]), 'line-opacity': 0.9 },
    }, before);
  }

  map.addLayer({
    id: 'route-casing', type: 'line', source: 'route',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': t.casing, 'line-width': lineWidth(7, 14) },
  });
  map.addLayer({
    id: 'route-line', type: 'line', source: 'route',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': routeColorExpr(), 'line-width': lineWidth(4, 9) },
  });
  map.addLayer({
    id: 'route-flow', type: 'line', source: 'route-flow-src',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-width': lineWidth(4, 9), 'line-gradient': flowGradient(Infinity) },
  });
  map.addLayer({
    id: 'route-done', type: 'line', source: 'route-done-src', layout: { 'line-cap': 'round' },
    paint: { 'line-color': t.done, 'line-width': lineWidth(5, 11) },
  });
  // Preview: a soft translucent glow around the stretch of route the current step covers.
  map.addLayer({
    id: 'route-step', type: 'line', source: 'route-step-src',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': t.stepEdge, 'line-width': lineWidth(16, 30), 'line-opacity': t.stepOpacity, 'line-blur': 3 },
  }, 'route-line');

  applyLayerPrefs();
  dimNetwork(!!state.route);
}

// After the route colours change: redraw everything that shows them.
function refreshColours() {
  applyCatColors();
  renderKey();
  if (state.route && !nav.active) renderSummary(state.route);
  if (nav.active) updateNav();
}

// After the Appearance choice or the device setting changes.
function applyTheme() {
  const next = resolveTheme();
  document.documentElement.dataset.theme = next;
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) meta.content = next === 'dark' ? '#1a2030' : '#0B57A4';
  if (next === theme) return;
  theme = next;
  refreshColours();
  loadBaseMap(); // addOverlays then rebuilds our layers
}
darkQuery.addEventListener('change', applyTheme);

function setColorBlind(on) {
  colorBlind = on;
  store.set('colorBlind', on);
  refreshColours();
  // Same base map, so just repaint our lines.
  for (const c of NET_CATS) if (map.getLayer('net-' + c)) map.setPaintProperty('net-' + c, 'line-color', CAT_INFO[c].color);
  if (map.getLayer('route-line')) map.setPaintProperty('route-line', 'line-color', routeColorExpr());
}

function empty() { return { type: 'FeatureCollection', features: [] }; }

function applyLayerPrefs() {
  for (const [k, ids] of Object.entries(OPTIONAL_LAYERS)) {
    for (const id of ids) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', layerPrefs[k] ? 'visible' : 'none');
  }
  document.querySelectorAll('#keyPanel input[data-layer]').forEach((el) => { el.checked = !!layerPrefs[el.dataset.layer]; });
  renderSatBtn();
  renderCredit();
}

// When Esri stops serving imagery (the key has expired, or the month's free
// tiles are used up) its tiles come back as an error message, not a picture.
// One check per go, so a dropped tile doesn't cost more tiles.
let satelliteChecked = false;
map.on('error', async (e) => {
  if (e.sourceId !== 'satellite' || satelliteChecked) return;
  satelliteChecked = true;
  const res = await fetch(SATELLITE.replace('{z}/{y}/{x}', '10/340/511')).catch(() => null); // central London
  if (!res?.headers.get('content-type')?.includes('json')) return; // offline, or one bad tile
  layerPrefs.satellite = false;
  store.set('layers', layerPrefs);
  applyLayerPrefs();
  toast("Satellite view isn't available right now");
});

function dimNetwork(dim) {
  for (const id of NET_LAYERS) if (map.getLayer(id)) map.setPaintProperty(id, 'line-opacity', dim ? 0.35 : 0.9);
  if (map.getLayer('net-casing')) map.setPaintProperty('net-casing', 'line-opacity', dim ? 0.3 : T().casingOpacity);
}

// ---------- Markers ----------
const startEl = Object.assign(document.createElement('div'), { className: 'pin-start' });
const endEl = document.createElement('div');
endEl.className = 'pin-end';
endEl.innerHTML = '<svg viewBox="0 0 28 36" width="28" height="36"><path d="M14 35s12-11.5 12-21A12 12 0 0 0 2 14c0 9.5 12 21 12 21Z" fill="#e0525a" stroke="#fff" stroke-width="2"/><circle cx="14" cy="14" r="4.5" fill="#fff"/></svg>';
const startMarker = new maplibregl.Marker({ element: startEl, draggable: true });
const endMarker = new maplibregl.Marker({ element: endEl, draggable: true, anchor: 'bottom' });
startMarker.on('dragend', () => setPlace('from', pinPlace(startMarker.getLngLat())));
endMarker.on('dragend', () => setPlace('to', pinPlace(endMarker.getLngLat())));

// Your position: a blue dot (with a beam the way you're facing) while browsing, and a big
// sat-nav style arrow on a see-through blue disc while navigating. The arrow
// lies flat on the road and tilts with the map; it's drawn large because the
// tilt foreshortens it.
const locEl = document.createElement('div');
locEl.className = 'loc-dot';
locEl.innerHTML = `<div class="cone" hidden></div>
  <svg class="nav-arrow" viewBox="0 0 88 88" width="104" height="104" aria-hidden="true">
    <circle cx="44" cy="44" r="42" fill="#1a73e8" fill-opacity=".65"/>
    <path d="M44 9 L66.5 67.75 L44 55.25 L21.5 67.75 Z" fill="#ffffff"/>
  </svg>`;
const locMarker = new maplibregl.Marker({ element: locEl, rotationAlignment: 'map', pitchAlignment: 'map' });

function pinPlace(ll) {
  const place = { lonlat: [ll.lng, ll.lat], label: 'Dropped pin' };
  reverseGeocode(place);
  return place;
}

// ---------- Places & search ----------
const inputs = { from: $('#fromInput'), to: $('#toInput') };
let activeField = null;
let suggestions = [];
let selIdx = -1;

function renderField(which) {
  const p = state[which], el = inputs[which];
  if (document.activeElement === el) return;
  el.value = p ? (p.current ? 'Your location' : p.label) : '';
  el.classList.toggle('is-current', !!p?.current);
  el.closest('.field').classList.toggle('is-current', !!p?.current);
}

function setPlace(which, place) {
  state[which] = place;
  renderField(which);
  const marker = which === 'from' ? startMarker : endMarker;
  if (place && !place.current) marker.setLngLat(place.lonlat).addTo(map);
  else marker.remove();
  requestRoute();
}

const within = (promise, ms) => Promise.race([promise, new Promise((_, fail) => setTimeout(fail, ms, new Error('Timed out')))]);

// A dropped pin's name: a place right there, else the street it's on, else
// the park or neighbourhood it's in, worked out on the phone; or from Photon,
// if those haven't downloaded.
async function reverseGeocode(place) {
  let label = '';
  try {
    const [places, streets] = await within(Promise.all([loadPlaces(), loadStreets()]), 4000);
    label = places.nearest(place.lonlat, 30)?.main || streets.nameAt(...place.lonlat)
      || places.nearest(place.lonlat, 600, ['park', 'area'])?.main;
  } catch { /* not downloaded yet */ }
  if (!label) {
    try {
      const r = await fetch(`${PHOTON}/reverse?lon=${place.lonlat[0]}&lat=${place.lonlat[1]}&lang=en`);
      const f = (await r.json()).features?.[0];
      if (f) label = describe(f.properties).main;
    } catch { /* keep "Dropped pin" */ }
  }
  if (!label) return;
  place.label = label;
  for (const w of ['from', 'to']) if (state[w] === place) renderField(w);
}

function describe(p) {
  const street = [p.housenumber, p.street].filter(Boolean).join(' ');
  const main = p.name || street || p.district || p.city || 'Unnamed place';
  const sub = [p.name ? street : null, p.district || p.locality, p.postcode].filter(Boolean).join(', ');
  return { main, sub };
}

// Search runs on the phone, over London's places from OpenStreetMap
// (places.js), with postcodes looked up on postcodes.io. Photon, komoot's
// public search server, is asked first about house numbers (it knows them;
// the phone only knows the street), and otherwise only when the place list
// hasn't downloaded or has nothing.
async function geocode(q) {
  const c = map.getCenter();
  const postcode = await findPostcode(q).catch(() => null);
  if (postcode) return [postcode];
  const street = q.trim().replace(/^\d+[a-z]?,?\s+/i, '');
  const address = street !== q.trim();
  let local = null;
  try {
    local = (await within(loadPlaces(), 3000)).search(street, [c.lng, c.lat]);
  } catch { /* not downloaded yet */ }
  if (local?.length && !address) return local;
  try {
    const found = await photon(q, c);
    return found.length || !local ? found : local;
  } catch (err) {
    if (local) return local;
    throw err;
  }
}

async function photon(q, c) {
  const url = `${PHOTON}/api/?q=${encodeURIComponent(q)}&limit=6&lang=en&lat=${c.lat}&lon=${c.lng}&bbox=${LONDON_BBOX.join(',')}`;
  const res = await fetch(url);
  const data = await res.json();
  // The same place often comes back several times (building, museum, entrance…).
  const seen = new Set();
  return data.features
    .map((f) => ({ lonlat: f.geometry.coordinates, ...describe(f.properties), kind: placeKind(f.properties) }))
    .filter((p) => !seen.has(p.main + '|' + p.sub) && seen.add(p.main + '|' + p.sub));
}

// What sort of place a search result is (from its OpenStreetMap tags), for its icon.
function placeKind(p) {
  const k = p.osm_key, v = p.osm_value ?? '';
  if (k === 'railway' || /^(station|subway_entrance|halt|tram_stop)$/.test(v)) return 'train';
  if (/^(bus_stop|bus_station)$/.test(v)) return 'bus';
  if (/bicycle/.test(v)) return 'bike';
  if (v === 'cafe') return 'cafe';
  if (/^(restaurant|fast_food|food_court|ice_cream)$/.test(v)) return 'food';
  if (/^(pub|bar|biergarten|nightclub)$/.test(v)) return 'drink';
  if (/^(museum|gallery|attraction|artwork|viewpoint|zoo|theme_park|theatre|cinema|arts_centre)$/.test(v)) return 'museum';
  if (/^(park|garden|nature_reserve|common|playground|recreation_ground|wood|forest|grass)$/.test(v)) return 'park';
  if (k === 'shop' || /^(marketplace|mall|supermarket)$/.test(v)) return 'shop';
  if (/^(school|college|university|kindergarten|library)$/.test(v)) return 'school';
  if (/^(hospital|clinic|doctors|pharmacy|dentist)$/.test(v)) return 'health';
  if (k === 'highway' || p.type === 'street') return 'road';
  if (k === 'place' || /^(district|city|locality|county|state)$/.test(p.type)) return 'area';
  if (p.type === 'house' || k === 'building') return 'home';
  return 'pin';
}

// Line icons for each kind of place (24-unit grid, drawn in the text colour).
const KIND_PATHS = {
  train: '<rect x="6" y="3" width="12" height="14" rx="3"/><path d="M6 10h12M9.5 13.5h.01M14.5 13.5h.01M9 17l-2 4M15 17l2 4"/>',
  bus: '<rect x="5" y="3" width="14" height="15" rx="2.5"/><path d="M5 11h14M8.5 14.5h.01M15.5 14.5h.01M8 18v2.5M16 18v2.5"/>',
  bike: '<circle cx="6" cy="16" r="3.5"/><circle cx="18" cy="16" r="3.5"/><path d="M6 16l3.5-7h6L18 16M9.5 9 12 16h.5l3-7M14 6h3"/>',
  cafe: '<path d="M4 9h12v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5V9ZM16 11h1.5a2.5 2.5 0 0 1 0 5H16M8 3.5v2.5M12 3.5v2.5"/>',
  food: '<path d="M7 3v7a2 2 0 0 0 4 0V3M9 12v9M16.5 3C14.5 5 14 9 16.5 12V21"/>',
  drink: '<path d="M7 3h10l-1.6 16.5a1.5 1.5 0 0 1-1.5 1.5H10.1a1.5 1.5 0 0 1-1.5-1.5L7 3ZM7.5 8h9"/>',
  museum: '<path d="M3 9.5 12 4l9 5.5M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 21h18"/>',
  park: '<path d="M12 21.5V16M12 2.5 6.5 10H9l-4 6h14l-4-6h2.5L12 2.5Z"/>',
  shop: '<path d="M5 8h14l-1.2 13H6.2L5 8ZM9 8V6.5a3 3 0 0 1 6 0V8"/>',
  school: '<path d="M2 9.5 12 5l10 4.5-10 4.5L2 9.5ZM6 11.5v4.5c3.5 2.5 8.5 2.5 12 0v-4.5"/>',
  health: '<rect x="3.5" y="3.5" width="17" height="17" rx="4"/><path d="M12 8v8M8 12h8"/>',
  road: '<path d="M8.5 3 5 21M15.5 3 19 21M12 4v2.5M12 10.5v3M12 17.5V20"/>',
  area: '<path d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2ZM9 4v14M15 6v14"/>',
  home: '<path d="M3.5 11 12 4l8.5 7M5.5 9.5V20h13V9.5M10 20v-5.5h4V20"/>',
  pin: '<path d="M12 21s7-6.5 7-12a7 7 0 0 0-14 0c0 5.5 7 12 7 12Z"/><circle cx="12" cy="9" r="2.5"/>',
  recent: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
};
const kindIcon = (kind) => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${KIND_PATHS[kind] ?? KIND_PATHS.pin}</svg>`;

const LOC_SVG = '<svg viewBox="0 0 24 24" width="20" height="20"><circle cx="12" cy="12" r="4.5" fill="currentColor"/><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.9"/></svg>';
const CURRENT = { current: true, main: 'Your location' };

const isPhone = () => window.matchMedia('(max-width: 760px)').matches;
const searching = () => document.body.classList.contains('searching');

// On phones, searching takes over the screen: one field, a back button and a
// full-height results list. It's a history entry, so the system Back gesture closes it.
let searchEntry = false; // whether this page pushed a history entry for the open search
if (history.state?.search) history.replaceState(null, ''); // left over from a reload mid-search

function openSearch(which) {
  if (!isPhone()) return;
  $('#planner').dataset.active = which;
  if (searching()) return;
  document.body.classList.add('searching');
  history.pushState({ search: true }, '');
  searchEntry = true;
}

function closeSearch() {
  if (!searching()) return;
  document.body.classList.remove('searching');
  $('#suggest').hidden = true;
  inputs[activeField]?.blur();
  renderField('from');
  renderField('to');
  if (searchEntry) { searchEntry = false; history.back(); }
}
window.addEventListener('popstate', () => { searchEntry = false; closeSearch(); });
$('#searchBack').addEventListener('click', () => closeSearch());

// Before anything is typed: your location (for the start) and recent places.
function startingList(which) {
  const recent = store.get('recent', []);
  const list = which === 'from' ? [CURRENT] : [];
  if (recent.length) list.push({ head: true, main: 'Recent' }, ...recent.map((r) => ({ ...r, recent: true })));
  else if (searching()) list.push({ empty: true, main: 'Search for a place, street or postcode in London' });
  return list;
}

function remember(s) {
  const recent = store.get('recent', []).filter((r) => r.main !== s.main || r.sub !== s.sub);
  store.set('recent', [{ lonlat: s.lonlat, main: s.main, sub: s.sub || '' }, ...recent].slice(0, 6));
}

function showSuggestions(list) {
  suggestions = list;
  selIdx = -1;
  const ul = $('#suggest');
  if (!list.length) { ul.hidden = true; return; }
  ul.innerHTML = list.map((s, i) => s.head
    ? `<li class="s-head">${esc(s.main)}</li>`
    : s.skeleton
      ? '<li class="s-skel" aria-hidden="true"><span class="s-icon"></span><span class="s-lines"><i></i><i></i></span></li>'
    : s.empty
      ? `<li class="s-empty">${esc(s.main)}</li>`
      : `<li role="option" data-i="${i}" aria-selected="false"><span class="s-icon${s.current ? ' is-loc' : ''}">${s.current ? LOC_SVG : kindIcon(s.recent ? 'recent' : s.kind)}</span><span><div class="s-main">${esc(s.main)}</div>${s.sub ? `<div class="s-sub">${esc(s.sub)}</div>` : ''}</span></li>`).join('');
  ul.hidden = false;
}

function pick(i) {
  const s = suggestions[i];
  if (!s || s.empty || s.head || s.skeleton) return;
  const which = activeField;
  const place = s.current ? { current: true } : { lonlat: s.lonlat, label: s.main };
  if (!s.current) remember(s);
  if (which === 'from' && !state.to) {
    // Start chosen but nowhere to go yet: carry straight on to the destination.
    inputs.from.blur();
    setPlace('from', place);
    $('#planner').dataset.active = 'to'; // a hidden field can't take focus
    inputs.to.focus();
    return;
  }
  $('#suggest').hidden = true;
  closeSearch();
  inputs[which].blur();
  setPlace(which, place);
  if (!s.current) map.easeTo({ center: s.lonlat, zoom: Math.max(map.getZoom(), 13) });
}

// While a search is on its way: a spinner in the field, and placeholder rows in
// the list, or, if it's showing results already, those faded until new ones come.
function setSearchLoading(which, on) {
  inputs[which].closest('.field').classList.toggle('is-loading', on);
  const ul = $('#suggest');
  ul.classList.toggle('is-loading', on);
  ul.setAttribute('aria-busy', String(on));
  if (on && !suggestions.some((s) => s.kind || s.skeleton)) {
    showSuggestions([...(which === 'from' ? [CURRENT] : []), ...Array(3).fill({ skeleton: true })]);
  }
}

let searchTimer, searchSeq = 0;
for (const which of ['from', 'to']) {
  const el = inputs[which];
  el.addEventListener('focus', () => {
    activeField = which;
    openSearch(which);
    loadPlaces().catch(() => {}); // ready for the first letter typed
    loadStreets().catch(() => {}); // and the street map, by the time there's a route to plan
    if (state[which]?.current) { el.value = ''; el.classList.remove('is-current'); }
    el.select();
    showSuggestions(startingList(which));
  });
  el.addEventListener('blur', () => setTimeout(() => {
    // Full-screen search stays open when the keyboard is dismissed (to scroll
    // the results); it closes on a pick or Back.
    if (searching() || document.activeElement === el) return;
    $('#suggest').hidden = true;
    renderField(which);
  }, 150));
  el.addEventListener('input', () => {
    clearTimeout(searchTimer);
    const q = el.value.trim();
    if (q.length < 2) {
      searchSeq++; // drop any search still on its way
      setSearchLoading(which, false);
      showSuggestions(startingList(which));
      return;
    }
    setSearchLoading(which, true);
    searchTimer = setTimeout(async () => {
      const seq = ++searchSeq;
      try {
        const res = await geocode(q);
        if (seq !== searchSeq || activeField !== which || (document.activeElement !== el && !searching())) return;
        const extra = which === 'from' ? [CURRENT] : [];
        showSuggestions(res.length ? [...extra, ...res] : [...extra, { empty: true, main: 'No places found in London' }]);
      } catch {
        if (seq === searchSeq) showSuggestions([{ empty: true, main: 'Search is unavailable right now' }]);
      } finally {
        if (seq === searchSeq) setSearchLoading(which, false);
      }
    }, 220);
  });
  el.addEventListener('keydown', (e) => {
    const items = [...document.querySelectorAll('#suggest li[data-i]')];
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!items.length) return;
      selIdx = (selIdx + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items.forEach((li, k) => li.setAttribute('aria-selected', String(k === selIdx)));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const li = items[Math.max(0, selIdx)];
      if (li) pick(+li.dataset.i);
    } else if (e.key === 'Escape') {
      if (searching()) closeSearch(); else el.blur();
    }
  });
  // A clear button, shown while searching with text in the field (styles.css),
  // and the spinner beside it. Added here so a briefly cached older page still gets them.
  el.insertAdjacentHTML('afterend', `<span class="f-spin" aria-hidden="true"></span><button class="f-clear" type="button" tabindex="-1" aria-label="Clear">
    <svg viewBox="0 0 24 24" width="20" height="20"><circle cx="12" cy="12" r="10" fill="currentColor"/><path d="M8.6 8.6l6.8 6.8m0-6.8-6.8 6.8" stroke-width="2.2" stroke-linecap="round"/></svg>
  </button>`);
  const clear = el.parentElement.querySelector('.f-clear');
  clear.addEventListener('mousedown', (e) => e.preventDefault()); // keep focus, and the keyboard up
  clear.addEventListener('click', () => {
    el.value = '';
    el.classList.remove('is-current');
    el.focus();
    el.dispatchEvent(new Event('input'));
  });
}
$('#suggest').addEventListener('mousedown', (e) => {
  const li = e.target.closest('li[data-i]');
  if (li) { e.preventDefault(); pick(+li.dataset.i); }
});

$('#swapBtn').addEventListener('click', () => {
  const { from, to } = state;
  state.from = to; state.to = from;
  for (const [w, m] of [['from', startMarker], ['to', endMarker]]) {
    renderField(w);
    if (state[w] && !state[w].current) m.setLngLat(state[w].lonlat).addTo(map); else m.remove();
  }
  requestRoute();
});

// ---------- Preferences UI ----------
function renderPrefs() {
  document.querySelectorAll('.modes button[data-mode]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === state.mode)));
  $('#avoidParks').checked = state.avoidParks;
  $('#avoidShared').checked = state.avoidShared;
  $('#avoidCanals').checked = state.avoidCanals;
  $('#prefHint').textContent = state.parksAuto && state.avoidParks
    ? 'Parks close around dusk, so park routes are avoided right now.'
    : '';
}
document.querySelectorAll('.modes button[data-mode]').forEach((b) => b.addEventListener('click', () => {
  state.mode = b.dataset.mode; store.set('mode', state.mode); renderPrefs(); requestRoute();
}));
$('#avoidParks').addEventListener('change', (e) => { state.avoidParks = e.target.checked; state.parksAuto = false; renderPrefs(); replanAvoiding('avoidParks'); });
$('#avoidShared').addEventListener('change', (e) => { state.avoidShared = e.target.checked; store.set('avoidShared', state.avoidShared); renderPrefs(); replanAvoiding('avoidShared'); });
$('#avoidCanals').addEventListener('change', (e) => { state.avoidCanals = e.target.checked; store.set('avoidCanals', state.avoidCanals); renderPrefs(); replanAvoiding('avoidCanals'); });

// After an avoid option is switched on, say so if the new route still can't avoid it.
const AVOID_NOTES = {
  avoidParks: ['park', 'parks', 'is in a park'],
  avoidShared: ['shared', 'shared paths', 'is shared with people walking'],
  avoidCanals: ['canal', 'canals', 'is on a towpath'],
};
async function replanAvoiding(key) {
  const route = await requestRoute();
  const [cat, what, where] = AVOID_NOTES[key];
  const left = route?.byCat[cat] ?? 0;
  if (state[key] && left > 50) toast(`Couldn’t avoid ${what}: ${fmtDist(left)} of this route ${where}`);
}

// ---------- Key panel ----------
const KEY_ITEMS = [
  ['protected', 6], ['popup', 5], ['shared', 4], ['canal', 4], ['park', 4], ['quiet', 2.5], ['lane', 2.5],
];
function renderKey() {
  $('#keyList').innerHTML = KEY_ITEMS.map(([c, w]) =>
    `<li><span class="key-line" style="height:${w}px;background:${CAT_INFO[c].color}"></span>${esc(CAT_INFO[c].label)}</li>`).join('') +
    `<li><span class="key-line" style="height:5px;background:${CAT_INFO.road.color}"></span>Your route on roads</li>`;
}
renderKey();

// Where the routes come from: an info button of its own, below Settings.
// Built here so a briefly cached older page still gets it (and loses the
// copy it has in the map key).
document.querySelectorAll('#keyPanel .source-card').forEach((el) => el.remove());
[...document.querySelectorAll('#keyPanel h3')].find((h) => h.textContent === 'Route data')?.remove();
$('#settingsBtn').insertAdjacentHTML('afterend', `<button id="infoBtn" class="fab" type="button" aria-label="Where the routes come from" aria-expanded="false">${INFO_ICON.replace(/16/g, '22')}</button>`);
$('#settingsPanel').insertAdjacentHTML('afterend', `
  <div id="infoPanel" class="card key-panel" hidden>
    <h2>Route data</h2>
    <section class="source-card" aria-label="About SafeCycleLDN">
      <div class="source-name">SafeCycleLDN</div>
      <div class="source-by">by Aydin Crouch (with additions by Jon Stone and Stephen Biggins)</div>
      <p>The cycle tracks, lanes, shared paths and park routes in this app come from the SafeCycleLDN map of safe cycle routes across London.</p>
      <p>If it helps you get about, you can support the map.</p>
      <a class="btn btn-coffee" href="https://buymeacoffee.com/SafeCycleLDN" target="_blank" rel="noopener">
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M5 8h11v6a5 5 0 0 1-5 5h-1a5 5 0 0 1-5-5V8Zm11 2h1.5a2.5 2.5 0 0 1 0 5H16M8 3.5c0 1 .8 1.2.8 2.2M11 3.5c0 1 .8 1.2.8 2.2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
        Buy SafeCycleLDN a coffee
      </a>
      <div class="source-links">
        <a href="https://safecycleldn.com" target="_blank" rel="noopener">safecycleldn.com</a>
        <a href="https://twitter.com/safecycleldn" target="_blank" rel="noopener">Twitter</a>
      </div>
    </section>
    <section class="source-card" aria-label="About London Cycle Routes">
      <div class="source-name">London Cycle Routes</div>
      <div class="source-by">by Jon Stone</div>
      <p>The quiet streets come from Jon's map of quiet ways across London, each one ridden and filmed. It builds on an original map by John Levermore.</p>
      <div class="source-links">
        <a href="https://www.youtube.com/@Londoncycleroutes" target="_blank" rel="noopener">YouTube</a>
        <a href="https://www.google.com/maps/d/viewer?mid=1h9Hxm57fPvZmcuSXajM_Wu0G0s6f_bs" target="_blank" rel="noopener">Route map</a>
      </div>
    </section>
  </div>`);

// The map key, settings and route data panels share a spot; opening one
// closes the others. On phones they rise from the bottom over a dimmed
// overlay, and close with their × button, a tap on the overlay, a swipe
// down, or Escape.
const PANELS = [['#keyBtn', '#keyPanel'], ['#settingsBtn', '#settingsPanel'], ['#infoBtn', '#infoPanel']];
const scrim = Object.assign(document.createElement('div'), { className: 'scrim', hidden: true });
document.body.append(scrim);

function togglePanel(which) {
  let anyOpen = false;
  for (const [btn, panel] of PANELS) {
    const open = panel === which && $(panel).hidden;
    $(panel).hidden = !open;
    $(panel).style.transform = '';
    $(panel).classList.remove('on-page'); // always opens on its main page
    for (const page of $(panel).querySelectorAll('.panel-page')) page.hidden = true;
    $(btn).setAttribute('aria-expanded', String(open));
    $(btn).classList.toggle('is-active', open);
    anyOpen ||= open;
  }
  scrim.hidden = !anyOpen;
}
const closePanels = () => togglePanel(null);
scrim.addEventListener('click', closePanels);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !scrim.hidden) {
    e.preventDefault(); // just the panel: a preview stays open
    closePanels();
  }
});

// Close button and grab handle, added here so a briefly cached older page still gets them.
for (const [, id] of PANELS) {
  const panel = $(id);
  panel.insertAdjacentHTML('afterbegin', `<div class="panel-grab" aria-hidden="true"></div>
    <button class="icon-btn panel-close" type="button" aria-label="Close">
      <svg viewBox="0 0 24 24" width="20" height="20"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>
    </button>`);
  panel.querySelector('.panel-close').addEventListener('click', closePanels);
  swipeDownToClose(panel);
}

// Phones: drag a panel down by its handle or title to dismiss it.
function swipeDownToClose(panel) {
  let drag = null;
  const move = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag.dy = Math.max(0, e.clientY - drag.y0);
    panel.style.transform = `translateY(${drag.dy}px)`;
  };
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const { dy, t0 } = drag;
    drag = null;
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
    panel.classList.remove('dragging');
    const flick = dy / Math.max(1, e.timeStamp - t0) > 0.5;
    if (dy > 90 || (flick && dy > 30)) closePanels();
    else panel.style.transform = '';
  };
  panel.addEventListener('pointerdown', (e) => {
    if (!isPhone() || !e.target.closest('.panel-grab, h2')) return;
    drag = { id: e.pointerId, y0: e.clientY, t0: e.timeStamp, dy: 0 };
    panel.classList.add('dragging');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  });
}
$('#keyBtn').addEventListener('click', () => togglePanel('#keyPanel'));
$('#settingsBtn').addEventListener('click', () => togglePanel('#settingsPanel'));
$('#infoBtn').addEventListener('click', () => togglePanel('#infoPanel'));
$('#colorBlindToggle').checked = colorBlind;
$('#colorBlindToggle').addEventListener('change', (e) => setColorBlind(e.target.checked));

// Settings > Appearance: System / Light / Dark. Built here (like the other
// additions) so a briefly cached older page still gets it.
$('#settingsPanel h2').insertAdjacentHTML('afterend', `
  <h3>Appearance</h3>
  <div class="modes theme-modes" role="radiogroup" aria-label="Appearance">
    <button type="button" role="radio" data-theme-pref="system">System</button>
    <button type="button" role="radio" data-theme-pref="light">Light</button>
    <button type="button" role="radio" data-theme-pref="dark">Dark</button>
  </div>`);
function renderThemePref() {
  for (const b of document.querySelectorAll('[data-theme-pref]')) b.setAttribute('aria-checked', String(b.dataset.themePref === themePref));
}
for (const b of document.querySelectorAll('[data-theme-pref]')) {
  b.addEventListener('click', () => {
    themePref = b.dataset.themePref;
    store.set('theme', themePref);
    renderThemePref();
    applyTheme();
  });
}
renderThemePref();

// Settings > Map: 3D on or off (off to begin with).
$('#settingsPanel .theme-modes').insertAdjacentHTML('afterend', `
  <h3>Map</h3>
  <label class="switch"><input type="checkbox" id="map3dToggle"><span>3D map</span></label>
  <p class="credit">Shows buildings in 3D, and lets you tilt the map with two fingers.</p>`);
$('#map3dToggle').checked = map3d;
$('#map3dToggle').addEventListener('change', (e) => {
  map3d = e.target.checked;
  store.set('map3d', map3d);
  applyMapView();
  if (!map3d && !nav.active && !preview.active && map.getPitch()) map.easeTo({ pitch: 0, duration: 500 });
});

// Settings > Privacy and Send feedback, as menu rows. Privacy opens as a page
// of its own inside the panel, and so does Send feedback, which emails the app's
// maker through Web3Forms (free, 250 messages a month). Its key is public by
// design: all it can do is email that one address. Without a key, problems are
// reported as public GitHub issues instead.
const FEEDBACK_KEY = '64b490ed-c466-4400-83af-648228296a05';
const FEEDBACK_API = 'https://api.web3forms.com/submit';
const ISSUES = 'https://github.com/jackdonegan01/saferide-london/issues/new';
function issueUrl(title, body) {
  return `${ISSUES}?${new URLSearchParams({ title, body: `${body}\n\n**Device:** ${navigator.userAgent}` })}`;
}
const MENU_ICON = (d) => `<svg class="menu-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="${d}" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
// Add to Home Screen: each step a row with its number, what to tap, a line
// more, and the button to look for (or, last, SafeRide's own icon).
const HOWTO_ICON = (svg) => `<span class="howto-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22">${svg}</svg></span>`;
const HOWTO_APP = '<span class="howto-icon is-app" aria-hidden="true"><img src="icons/apple-touch-icon.png" alt="" width="40" height="40"></span>';
const HOWTO_STEP = (n, what, more, icon) => `<li class="howto-step"><span class="howto-n" aria-hidden="true">${n}</span><span><b>${what}</b><small>${more}</small></span>${icon}</li>`;
const DOTS = (vertical) => [6, 12, 18].map((v) => `<circle cx="${vertical ? 12 : v}" cy="${vertical ? v : 12}" r="1.9" fill="currentColor"/>`).join('');
const ADD_ICON = '<rect x="4" y="4" width="16" height="16" rx="4" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 8.5v7M8.5 12h7" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>';
const INSTALL_ICON = '<rect x="6.5" y="2.5" width="11" height="19" rx="2.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 7.5v6M9.5 11 12 13.5l2.5-2.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>';
$('#settingsPanel').insertAdjacentHTML('beforeend', `
  <div class="menu">${STANDALONE ? '' : `
    <button class="menu-row" type="button" data-page="homePage"><span>Add to Home Screen<small>Opens full screen, like an app</small></span>${MENU_ICON('M9 5l7 7-7 7')}</button>`}
    <button class="menu-row" type="button" data-page="voicePage"><span>Voice<small id="voiceSummary"></small></span>${MENU_ICON('M9 5l7 7-7 7')}</button>
    <button class="menu-row" type="button" data-page="permPage"><span>Location & compass<small id="permSummary"></small></span>${MENU_ICON('M9 5l7 7-7 7')}</button>
    <button class="menu-row" type="button" data-page="privacyPage"><span>Privacy</span>${MENU_ICON('M9 5l7 7-7 7')}</button>
    <button class="menu-row" type="button" data-page="creditsPage"><span>Map credits</span>${MENU_ICON('M9 5l7 7-7 7')}</button>${FEEDBACK_KEY ? `
    <button class="menu-row" type="button" data-page="feedbackPage"><span>Send feedback<small>Ideas, problems, or a route that went somewhere odd</small></span>${MENU_ICON('M9 5l7 7-7 7')}</button>` : `
    <a class="menu-row" id="reportGeneral" target="_blank" rel="noopener"
      href="${esc(issueUrl('', '**What happened?**\n\n\n**Where?** (a street, junction or route name)\n'))}">
      <span>Report a problem<small>On GitHub: needs a free account, and reports are public</small></span>${MENU_ICON('M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5')}
    </a>`}
  </div>
  <div class="panel-page" id="feedbackPage" hidden>
    <button class="page-back" type="button">${MENU_ICON('M15 5l-7 7 7 7')}Settings</button>
    <h2>Send feedback</h2>
    <p class="page-intro">An idea, something that didn't work, or a route that went somewhere odd: it goes straight to the person who made the app.</p>
    <form class="feedback" id="feedbackForm" novalidate>
      <label class="fb-label" for="fbMessage">Message</label>
      <textarea id="fbMessage" rows="5"></textarea>
      <label class="fb-label" for="fbEmail">Your email <small>if you'd like a reply</small></label>
      <input id="fbEmail" type="email" autocomplete="email" autocapitalize="off" spellcheck="false">
      <label class="fb-route" id="fbRouteRow" hidden>
        <span>Include the route on screen<small id="fbRouteName"></small></span>
        <input class="toggle" type="checkbox" role="switch" id="fbRoute">
      </label>
      <p class="fb-note">Your browser and screen size are sent too, to help track down problems.</p>
      <p class="fb-error" id="fbError" role="alert" hidden></p>
      <button class="btn btn-primary fb-send" id="fbSend" type="submit">Send</button>
    </form>
  </div>
  <div class="panel-page" id="homePage" hidden>
    <button class="page-back" type="button">${MENU_ICON('M15 5l-7 7 7 7')}Settings</button>
    <h2>Add to Home Screen</h2>
    <p class="page-intro">Open SafeRide from its own icon, full screen like an app, with no address bar over the map.</p>${IS_IOS || IS_ANDROID ? '' : `
    <p class="howto-tip">On a computer? Open <b>${esc(location.host + location.pathname)}</b> on your phone and follow these steps there.</p>`}
    <button class="btn btn-primary panel-cta" id="installBtn" type="button" hidden>${IS_ANDROID ? 'Add SafeRide to your Home Screen' : 'Install SafeRide'}</button>
    <div class="modes os-modes" role="radiogroup" aria-label="Phone">
      <button type="button" role="radio" data-os="ios">iPhone</button>
      <button type="button" role="radio" data-os="android">Android</button>
    </div>
    <div data-os="ios">
      <ol class="howto" role="list">
        ${HOWTO_STEP(1, 'Tap ⋯, then Share', 'Next to the address bar in Safari. On older iPhones, tap the Share button at the bottom.', HOWTO_ICON(DOTS(false)))}
        ${HOWTO_STEP(2, 'Tap Add to Home Screen', 'Scroll down the list. Not there? Tap Edit Actions at the bottom to add it.', HOWTO_ICON(ADD_ICON))}
        ${HOWTO_STEP(3, 'Tap Add', 'If you see Open as Web App, leave it on.', HOWTO_APP)}
      </ol>
      <h3>Other browsers</h3>
      <p class="howto-tip"><b>Chrome:</b> tap Share in the address bar, then Add to Home Screen.</p>
      <h3>Good to know</h3>
      <p class="howto-tip">On the Home Screen, SafeRide keeps its own settings, apart from the browser's, so choose your voice and the rest again there.</p>
    </div>
    <div data-os="android" hidden>
      <ol class="howto" role="list">
        ${HOWTO_STEP(1, 'Tap ⋮', 'At the top right of Chrome.', HOWTO_ICON(DOTS(true)))}
        ${HOWTO_STEP(2, 'Tap Add to Home screen', 'It may say Install app instead.', HOWTO_ICON(INSTALL_ICON))}
        ${HOWTO_STEP(3, 'Tap Install', 'Or Add, on some phones.', HOWTO_APP)}
      </ol>
      <h3>Other browsers</h3>
      <p class="howto-tip"><b>Samsung Internet:</b> tap the menu (☰) at the bottom right, then Add page to, then Home screen.</p>
    </div>
  </div>
  <div class="panel-page" id="voicePage" hidden>
    <button class="page-back" type="button">${MENU_ICON('M15 5l-7 7 7 7')}Settings</button>
    <h2>Voice</h2>
    <label class="switch voice-on"><input type="checkbox" id="voiceOn"><span>Read out directions while you ride</span></label>
    <p class="page-intro">You can also turn this on and off with the speaker button during a ride. Tap a voice to hear it and use it.</p>
    <button class="btn btn-ghost panel-btn" id="voiceSample" type="button">${MENU_ICON('M8 5v14l11-7z')}Play a sample</button>
    <div class="menu" id="voiceList" role="radiogroup" aria-label="Voice"></div>
    <p class="credit" id="voiceTip"></p>
  </div>
  <div class="panel-page" id="permPage" hidden>
    <button class="page-back" type="button">${MENU_ICON('M15 5l-7 7 7 7')}Settings</button>
    <h2>Location & compass</h2>
    <div class="perm">
      <label class="perm-head"><b>Location</b><input class="toggle" type="checkbox" role="switch" id="locOn"></label>
      <p>Starts routes from where you are, and follows you while you ride.</p>
      <p class="perm-note" id="locNote" hidden></p>
      <div class="perm-steps" id="locSteps" hidden></div>
    </div>
    <div class="perm" id="compassPerm" hidden>
      <label class="perm-head"><b>Compass</b><input class="toggle" type="checkbox" role="switch" id="compassOn"></label>
      <p>Turns the map to the way you're facing while you're stopped. Once you're moving, the arrow follows your direction of travel without it.</p>
      <div class="perm-steps" id="compassSteps" hidden></div>
    </div>
  </div>
  <div class="panel-page" id="privacyPage" hidden>
    <button class="page-back" type="button">${MENU_ICON('M15 5l-7 7 7 7')}Settings</button>
    <h2>Privacy</h2>
    <div class="privacy">
      <p>No account, ads or tracking. Your settings and recent searches stay on this device, and directions are spoken by your phone.</p>
      <p>To find places and plan routes, the app uses free public services. They may keep logs of requests, including your IP address:</p>
      <ul>
        <li><b>Search</b> happens on your phone. Postcodes you type go to postcodes.io. House numbers, and anything searched before the place list has downloaded, go to Photon (komoot), as does a point you drop on the map in that case.</li>
        <li><b>Routes</b> are planned on your phone. Only if that can't be done (say the street map hasn't downloaded yet) do your start, destination and the points between go to the OSRM routing server (FOSSGIS), or BRouter as a backup.</li>
        <li><b>Map:</b> the area you're looking at loads from OpenFreeMap${ESRI_KEY ? ' (and from Esri, in satellite view)' : ''}, and the elevation chart from AWS terrain tiles (or Open-Meteo).</li>
        <li><b>The app itself</b> loads from GitHub Pages, and its map software from unpkg.</li>${FEEDBACK_KEY ? `
        <li><b>Feedback</b> you send goes by email through Web3Forms, with your browser type and, if you choose, the route on screen.</li>` : ''}
      </ul>
      <p>Your location only leaves the phone as the start of a route that one of those routing servers has to plan, including when a route is replanned because you've gone off it.</p>
      <button class="btn btn-ghost panel-btn" id="clearRecent" type="button">Clear recent searches</button>
    </div>
  </div>
  <div class="panel-page" id="creditsPage" hidden>
    <button class="page-back" type="button">${MENU_ICON('M15 5l-7 7 7 7')}Settings</button>
    <h2>Map credits</h2>
    <div class="privacy">
      <p>Map data © <a href="${OSM_COPYRIGHT}" target="_blank" rel="noopener">OpenStreetMap contributors</a>, available under the Open Database Licence.</p>
      <ul>
        <li><b>Base map:</b> <a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a>, © <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a>.</li>${ESRI_KEY ? `
        <li><b>Satellite view:</b> ${ESRI_CREDIT}.</li>` : ''}
        <li><b>Cycle routes:</b> the <a href="${SOURCE_MAP}" target="_blank" rel="noopener">SafeCycleLDN</a> map.</li>
        <li><b>Directions:</b> planned on your phone over OpenStreetMap's streets; when that can't be done, <a href="https://project-osrm.org" target="_blank" rel="noopener">OSRM</a> on the FOSSGIS server, or <a href="https://brouter.de" target="_blank" rel="noopener">BRouter</a>.</li>
        <li><b>Search:</b> places from OpenStreetMap, searched on your phone; postcodes from <a href="https://postcodes.io" target="_blank" rel="noopener">postcodes.io</a> (Office for National Statistics data); house numbers from <a href="https://photon.komoot.io" target="_blank" rel="noopener">Photon</a> by komoot.</li>
        <li><b>Elevation:</b> Terrain Tiles (Mapzen) on AWS, and <a href="https://open-meteo.com" target="_blank" rel="noopener">Open-Meteo</a>.</li>
        <li><b>Map display:</b> <a href="https://maplibre.org" target="_blank" rel="noopener">MapLibre</a>.</li>
      </ul>
    </div>
  </div>`);
// Show one of Settings' pages by id, or null for the main list.
function showSettingsPage(id) {
  const panel = $('#settingsPanel');
  const from = panel.querySelector('.panel-page:not([hidden])')?.id;
  panel.classList.toggle('on-page', !!id);
  for (const page of panel.querySelectorAll('.panel-page')) page.hidden = page.id !== id;
  panel.scrollTop = 0;
  if (id === 'voicePage') renderVoices(); // voices can change while the app is open
  if (id === 'feedbackPage') renderFeedbackRoute();
  (id ? $(`#${id} .page-back`) : panel.querySelector(`[data-page="${from}"]`))?.focus();
}
function openSettingsPage(id) {
  if ($('#settingsPanel').hidden) togglePanel('#settingsPanel');
  showSettingsPage(id);
}
for (const row of document.querySelectorAll('#settingsPanel [data-page]')) row.addEventListener('click', () => showSettingsPage(row.dataset.page));
for (const back of document.querySelectorAll('#settingsPanel .page-back')) back.addEventListener('click', () => showSettingsPage(null));

// Settings > Add to Home Screen: the steps for iPhones or Android phones,
// whichever this is first. Where the browser can install it itself (Chrome
// on Android), there's a button for that, offered here rather than as a
// bar over the map.
let guideFor = IS_ANDROID ? 'android' : 'ios';
function renderGuide() {
  for (const el of document.querySelectorAll('#homePage [data-os]')) {
    if (el.matches('button')) el.setAttribute('aria-checked', String(el.dataset.os === guideFor));
    else el.hidden = el.dataset.os !== guideFor;
  }
}
for (const b of document.querySelectorAll('#homePage button[data-os]')) {
  b.addEventListener('click', () => { guideFor = b.dataset.os; renderGuide(); });
}
renderGuide();
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  $('#installBtn').hidden = false;
});
$('#installBtn').addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice.catch(() => {});
  installPrompt = null; // it can only be asked once
  $('#installBtn').hidden = true;
});
window.addEventListener('appinstalled', () => {
  $('#settingsPanel [data-page="homePage"]')?.remove();
  if (!$('#homePage').hidden) closePanels();
  toast('SafeRide is on your Home Screen');
});

// Settings > Send feedback. The route on screen goes with it only if switched
// on: it's off from Settings, and on from the route's "Report a problem".
function renderFeedbackRoute(withRoute = false) {
  const hasRoute = document.body.classList.contains('has-route');
  $('#fbRouteRow').hidden = !hasRoute;
  $('#fbRoute').checked = hasRoute && withRoute;
  if (hasRoute) {
    const r = routeInWords();
    $('#fbRouteName').textContent = `${r.from} → ${r.to}`;
  }
  $('#fbError').hidden = true;
}
function openFeedback(withRoute) {
  openSettingsPage('feedbackPage');
  renderFeedbackRoute(withRoute);
}
$('#feedbackForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fail = (msg, field) => {
    $('#fbError').textContent = msg;
    $('#fbError').hidden = false;
    field?.focus();
  };
  const message = $('#fbMessage').value.trim();
  const email = $('#fbEmail').value.trim();
  if (!message) return fail('Write a message first.', $('#fbMessage'));
  if (email && !$('#fbEmail').checkValidity()) return fail("That email address doesn't look right.", $('#fbEmail'));
  const r = !$('#fbRouteRow').hidden && $('#fbRoute').checked ? routeInWords() : null;
  const send = $('#fbSend');
  send.disabled = true;
  send.textContent = 'Sending…';
  $('#fbError').hidden = true;
  try {
    const res = await fetch(FEEDBACK_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        access_key: FEEDBACK_KEY,
        subject: `SafeRide feedback${r ? `: ${r.from} to ${r.to}` : ''}`,
        from_name: 'SafeRide London',
        ...(email && { email }), // the reply-to address
        Message: message,
        ...(r && { Route: `${r.from} → ${r.to} · ${r.how}`, 'Route link': location.href }),
        Browser: navigator.userAgent,
        Screen: `${innerWidth} × ${innerHeight}, ${theme} mode`,
      }),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok || !out.success) throw new Error(out.message || `HTTP ${res.status}`);
    $('#feedbackForm').reset();
    closePanels();
    toast('Thanks! Your feedback has been sent.');
  } catch {
    fail(navigator.onLine
      ? "Couldn't send that just now. Please try again in a minute."
      : "You're offline. Your message will stay here until you have signal.");
  } finally {
    send.disabled = false;
    send.textContent = 'Send';
  }
});

// Settings > Voice: hear the device's English voices and pick one for directions.
const VOICE_SAMPLE = 'In 100 metres, turn right onto CS3';
const REGIONS = new Intl.DisplayNames(['en-GB'], { type: 'region' });
const CHECK = MENU_ICON('M5 12.5l4.5 4.5L19 7');
preferVoice(store.get('voiceName', null));

function voiceDetail(v) {
  const region = v.lang.split(/[-_]/)[1]?.toUpperCase();
  const where = region === 'GB' ? 'UK' : region === 'US' ? 'US' : region ? REGIONS.of(region) : '';
  return [`English${where ? ` (${where})` : ''}`, voiceQuality(v)].filter(Boolean).join(' · ');
}

function renderVoices() {
  const list = englishVoices();
  const saved = store.get('voiceName', null);
  const chosen = list.some((v) => v.name === saved) ? saved : null; // a voice since removed falls back to automatic
  const chosenVoice = list.find((v) => v.name === chosen);
  const on = store.get('voice', false);
  $('#voiceOn').checked = on;
  $('#voiceSummary').textContent = !window.speechSynthesis ? 'Not available' : !on ? 'Off'
    : chosenVoice ? voiceTitle(chosenVoice) : `Automatic${list[0] ? ` (${voiceTitle(list[0])})` : ''}`;
  if (!window.speechSynthesis) {
    $('#voiceList').innerHTML = '<p class="menu-empty">This browser can’t speak directions.</p>';
    $('#voiceSample').hidden = true;
    $('#voiceOn').disabled = true;
    return;
  }
  const rows = [
    { name: '', title: 'Automatic', sub: list[0] ? `The best British voice here: ${voiceTitle(list[0])}` : 'The best British voice on this device' },
    ...list.map((v) => ({ name: v.name, title: voiceTitle(v), sub: voiceDetail(v) })),
  ];
  $('#voiceList').innerHTML = list.length
    ? rows.map((r) => {
      const on = r.name === (chosen ?? '');
      return `<button class="menu-row" type="button" role="radio" aria-checked="${on}" data-voice="${esc(r.name)}"><span>${esc(r.title)}<small>${esc(r.sub)}</small></span>${on ? CHECK : ''}</button>`;
    }).join('')
    : '<p class="menu-empty">Loading the voices on this device…</p>';
  $('#voiceTip').innerHTML = IS_IOS
    ? 'Directions play over your music without pausing it, and are muted when your iPhone is on silent. iPhones only let websites and web apps use the voices the phone comes with, so <b>Enhanced</b> or <b>Premium</b> voices you download in Settings don’t show up here.'
    : IS_ANDROID
      ? 'For more voices, open your phone’s <b>Settings</b>, search for <b>Text-to-speech</b>, and install more voice data from your speech engine’s settings.'
      : 'These are the voices installed on this device.';
}
$('#voiceList').addEventListener('click', (e) => {
  const row = e.target.closest('[data-voice]');
  if (!row) return;
  const name = row.dataset.voice || null;
  store.set('voiceName', name);
  preferVoice(name);
  renderVoices();
  $(`#voiceList [data-voice="${CSS.escape(name ?? '')}"]`)?.focus();
  playSample();
});
$('#voiceSample').addEventListener('click', playSample);
$('#voiceOn').addEventListener('change', (e) => setVoiceOn(e.target.checked));
function playSample() {
  unlockAudio();
  say(VOICE_SAMPLE);
}
onVoicesChanged(renderVoices);
renderVoices();
$('#clearRecent').addEventListener('click', (e) => {
  store.set('recent', []);
  e.currentTarget.textContent = 'Recent searches cleared';
  e.currentTarget.disabled = true;
});
document.querySelectorAll('#keyPanel input[data-layer]').forEach((el) => el.addEventListener('change', () => {
  layerPrefs[el.dataset.layer] = el.checked; store.set('layers', layerPrefs); applyLayerPrefs();
}));

// Map or satellite: a button of its own above the map key's, showing the view
// it switches to. Built here so a briefly cached older page still gets it.
const SAT_ICON = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><g stroke="currentColor" stroke-linejoin="round"><g transform="rotate(-45 12 12)"><rect x="9" y="9" width="6" height="6" rx="1" fill="none" stroke-width="2"/><path d="M7.5 12H9M15 12h1.5" stroke-width="2"/><rect x="1.5" y="9.5" width="6" height="5" rx=".6" fill="currentColor"/><rect x="16.5" y="9.5" width="6" height="5" rx=".6" fill="currentColor"/></g><path d="M13.5 21.5a8 8 0 0 0 8-8" fill="none" stroke-width="2" stroke-linecap="round"/></g></svg>';
const MAP_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M9 4 3 6.5V20l6-2.5 6 2.5 6-2.5V4l-6 2.5L9 4Zm0 0v13.5m6-11V20" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>';
$('#satSwitch')?.remove(); // an older page has it in the map key
if (ESRI_KEY) {
  $('#keyBtn').insertAdjacentHTML('beforebegin', '<button id="satBtn" class="fab" type="button"></button>');
  $('#satBtn').addEventListener('click', () => {
    layerPrefs.satellite = !layerPrefs.satellite;
    store.set('layers', layerPrefs);
    applyLayerPrefs();
    if (layerPrefs.satellite) {
      satelliteChecked = false;
      openCredit();
    }
  });
  renderSatBtn();
}
function renderSatBtn() {
  const btn = $('#satBtn');
  if (!btn) return;
  const on = !!layerPrefs.satellite;
  btn.innerHTML = on ? MAP_ICON : SAT_ICON;
  btn.setAttribute('aria-label', on ? 'Show the map' : 'Show satellite view');
  btn.title = on ? 'Map' : 'Satellite';
}

// ---------- Map click: info + set start/end ----------
const popup = new maplibregl.Popup({ closeButton: false, maxWidth: '280px', offset: 8 });
function onMapClick(e) {
  if (document.body.classList.contains('navigating') || preview.active) return;
  // While the elevation chart is pointing at a spot, a tap just clears that.
  if (elevDotEl.isConnected) { hideElevationReadout(); return; }
  const { x, y } = e.point;
  const feats = map.queryRenderedFeatures([[x - 6, y - 6], [x + 6, y + 6]], { layers: [...NET_LAYERS, 'net-planned', 'net-construction'].filter((id) => map.getLayer(id)) });
  const f = feats[feats.length - 1];
  let html = '';
  if (f) {
    const c = f.properties.c;
    const label = CAT_INFO[c]?.label || (c === 'planned' ? 'Planned / in consultation' : 'Under construction');
    const color = CAT_INFO[c]?.color || (c === 'planned' ? '#c77dd6' : '#8a6d3b');
    html += `<div class="pop-title">${esc(f.properties.n || label)}</div>`;
    html += `<div class="pop-cat"><span class="swatch" style="background:${color}"></span>${esc(label)}</div>`;
    if (f.properties.d) html += `<div class="pop-desc">${esc(f.properties.d)}</div>`;
  }
  html += '<div class="pop-actions"><button data-act="from">Start here</button><button data-act="to">Go here</button></div>';
  popup.setLngLat(e.lngLat).setHTML(html).addTo(map);
  popup.getElement().querySelectorAll('button[data-act]').forEach((b) => b.addEventListener('click', () => {
    popup.remove();
    const place = { lonlat: [e.lngLat.lng, e.lngLat.lat], label: f?.properties.n || 'Dropped pin' };
    if (!f?.properties.n) reverseGeocode(place);
    setPlace(b.dataset.act, place);
  }));
}

// ---------- Location ----------
let watchId = null;
let locateWaiters = [];

function startWatching() {
  if (watchId !== null || !navigator.geolocation || !use.location) return;
  watchId = navigator.geolocation.watchPosition((pos) => {
    setLocPerm('granted');
    const { longitude, latitude, heading, speed, accuracy } = pos.coords;
    onPosition([longitude, latitude], heading, accuracy, speed);
    locateWaiters.forEach((w) => w.resolve(state.here)); locateWaiters = [];
  }, (err) => {
    locateWaiters.forEach((w) => w.reject(err)); locateWaiters = [];
    if (err.code === err.PERMISSION_DENIED) { navigator.geolocation.clearWatch(watchId); watchId = null; setLocPerm('denied'); }
  }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 });
}

function locate() {
  if (!use.location) return Promise.reject(Object.assign(new Error('Location is off'), { code: 'off' }));
  if (state.here) return Promise.resolve(state.here);
  if (!navigator.geolocation) return Promise.reject(new Error('unsupported'));
  return new Promise((resolve, reject) => { locateWaiters.push({ resolve, reject }); startWatching(); });
}

/** Stop following your location, and take the dot off the map. */
function stopWatching() {
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
  locateWaiters.forEach((w) => w.reject(Object.assign(new Error('Location is off'), { code: 'off' }))); locateWaiters = [];
  state.here = null;
  locMarker.remove();
}

function showHere() {
  if (!state.here) return;
  locMarker.setLngLat(state.here);
  if (!locEl.isConnected) locMarker.addTo(map);
  const navigating = nav.active && !!state.route;
  locEl.classList.toggle('is-nav', navigating);
  locMarker.setRotation(navigating ? navHeading() : 0);
  if (navigating) return;
  const h = currentHeading();
  const cone = locEl.querySelector('.cone');
  cone.hidden = h === null;
  if (h !== null) cone.style.transform = `rotate(${h}deg)`;
}

// ---------- Compass ----------
// When you're stopped or slow, the phone's compass says which way you're
// facing. Riding, the GPS direction of travel is steadier (a compass gets
// thrown off by the bike's metal and by bumps), so it takes over.
const SPEED_FOR_GPS_HEADING = 2; // m/s, about 7 km/h
const compass = { heading: null, listening: false, lastCamera: 0 };
const angleDiff = (a, b) => ((a - b + 540) % 360) - 180;

function currentHeading() {
  if (state.speed >= SPEED_FOR_GPS_HEADING && state.gpsHeading !== null) return state.gpsHeading;
  return compass.heading ?? state.gpsHeading;
}

// iPhones need permission, asked from a tap (Start or the locate button);
// elsewhere the compass can start straight away.
const ORIENTATION = 'ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation';
function startCompass({ quiet = false } = {}) {
  const DOE = window.DeviceOrientationEvent;
  if (compass.listening || !DOE || !use.compass) return;
  const listen = () => {
    if (compass.listening || !use.compass) return;
    compass.listening = true;
    window.addEventListener(ORIENTATION, onOrientation);
  };
  if (typeof DOE.requestPermission === 'function') {
    DOE.requestPermission().then((r) => {
      perm.compass = r;
      store.set('compass', r);
      if (r === 'granted') listen();
      else if (!quiet && !compass.warned) {
        compass.warned = true;
        toast('Compass is off, so the map only turns with you once you’re moving', { label: 'Fix', run: () => openSettingsPage('permPage') });
      }
      renderPerms();
    }).catch(() => {});
  } else {
    listen();
  }
}
if (typeof window.DeviceOrientationEvent?.requestPermission !== 'function') startCompass();

function stopCompass() {
  window.removeEventListener(ORIENTATION, onOrientation);
  compass.listening = false;
  compass.heading = null;
  showHere();
}

function onOrientation(e) {
  let raw = null;
  if (typeof e.webkitCompassHeading === 'number' && e.webkitCompassHeading >= 0) raw = e.webkitCompassHeading; // iPhone
  else if ((e.absolute || e.type === 'deviceorientationabsolute') && e.alpha !== null) raw = 360 - e.alpha; // Android
  if (raw === null) return;
  // Readings are relative to the top of the phone; allow for landscape.
  const h = (raw + (screen.orientation?.angle ?? 0) + 360) % 360;
  const prev = compass.heading;
  // Smooth out jitter, stepping the short way round the circle.
  compass.heading = prev === null ? h : (prev + angleDiff(h, prev) * 0.25 + 360) % 360;
  if (prev !== null && Math.abs(angleDiff(compass.heading, prev)) < 0.5) return;
  if (!state.here) return;
  showHere();
  // Turn the map with you while navigating: gently, at most 5 times a second.
  if (nav.active && nav.follow && state.route && state.speed < SPEED_FOR_GPS_HEADING) {
    const now = performance.now();
    if (now - compass.lastCamera > 200 && Math.abs(angleDiff(navHeading(), map.getBearing())) > 3) {
      compass.lastCamera = now;
      followCamera(250);
    }
  }
}

$('#locateBtn').addEventListener('click', async () => {
  if (use.location) startCompass();
  if (nav.active) { nav.follow = true; $('#recenterBtn').hidden = true; followCamera(); return; }
  try {
    const here = await locate();
    map.flyTo({ center: here, zoom: Math.max(map.getZoom(), 15) });
  } catch (err) {
    if (err?.code === 'off') toast('Location is off', { label: 'Turn on', run: () => { setLocationOn(true); $('#locateBtn').click(); } });
    else if (err?.code === 1) toast('Location is blocked for this site', { label: 'Fix', run: () => openSettingsPage('permPage') });
    else toast('Couldn’t get your location. Try again in a moment.');
  }
});

// ---------- Permissions: Settings > Location & compass ----------
// Once someone says no, a site can't show the prompt again itself: location
// can be asked again only while the browser still says "prompt", and iPhones
// remember a compass "Don't Allow". So this page has a switch for each (off:
// SafeRide stops using it), asks again when it can, and otherwise explains how
// to allow it in the browser or phone settings.
const perm = { location: navigator.geolocation ? 'unknown' : 'none', compass: store.get('compass', 'unknown') };
const compassNeedsAsk = () => typeof window.DeviceOrientationEvent?.requestPermission === 'function';

function setLocPerm(st) {
  if (perm.location === st) return;
  const was = perm.location;
  perm.location = st;
  renderPerms();
  // Unblocked while a route from "Your location" was waiting: plan it now.
  if (st === 'granted' && was === 'denied' && state.to && state.from?.current && !state.route && !nav.active) requestRoute();
}

function locationSteps() {
  const again = '<li>Come back and switch <b>Location</b> on again, or reload the page.</li>';
  if (IS_IOS) return `<p>Your iPhone is blocking location for this site. To allow it:</p><ol>
    ${STANDALONE ? '' : '<li>In Safari, tap the page menu beside the web address (<b>aA</b> or <b>⋯</b>), then <b>Website Settings</b>, and set <b>Location</b> to <b>Allow</b>.</li>'}
    <li>In the Settings app, open <b>Privacy & Security → Location Services</b>. Check it's on, and set <b>Safari Websites</b> to <b>While Using the App</b>.</li>${again}</ol>`;
  if (IS_ANDROID) return `<p>Your phone is blocking location for this site. To allow it:</p><ol>
    <li>${STANDALONE
      ? 'Press and hold the SafeRide icon, tap <b>App info</b>, then <b>Permissions → Location → Allow</b>.'
      : 'Tap the icon to the left of the web address, then <b>Permissions</b> (or <b>Site settings</b>) <b>→ Location → Allow</b>.'}</li>
    <li>Check location is switched on in your phone's quick settings.</li>${again}</ol>`;
  return `<p>Your browser is blocking location for this site. To allow it:</p><ol>
    <li>Click the icon to the left of the web address and set <b>Location</b> to <b>Allow</b>.</li>${again}</ol>`;
}

function compassSteps() {
  return `<p>Your iPhone remembers a “Don't Allow” for the compass. To be asked again:</p><ol>
    <li>Close ${STANDALONE ? 'SafeRide' : 'Safari'} completely: swipe up from the bottom of the screen and hold, then swipe it away.</li>
    <li>Open SafeRide again and switch <b>Compass</b> on.</li>
    <li>Still not asked? In the Settings app, open <b>Apps → Safari → Advanced → Website Data</b>, delete <b>${esc(location.hostname)}</b>, then try again. This also clears your recent searches.</li></ol>`;
}

let locAsking = false;

function renderPerms() {
  const loc = perm.location;
  const locOn = use.location && (loc === 'granted' || locAsking);
  $('#locOn').checked = locOn;
  $('#locOn').disabled = loc === 'none';
  $('#locSteps').hidden = !use.location || loc !== 'denied';
  if (!$('#locSteps').hidden) $('#locSteps').innerHTML = locationSteps();
  // Off here, but the browser still allows it: say where to take that back too.
  $('#locNote').hidden = use.location || loc !== 'granted';
  const where = IS_IOS || IS_ANDROID ? 'phone' : 'browser';
  $('#locNote').textContent = `SafeRide won’t use your location, though your ${where} still allows it. To take back that permission too, change it in your ${where}’s settings.`;

  const cmp = compass.listening ? 'granted' : perm.compass;
  $('#compassPerm').hidden = !compassNeedsAsk() && !IS_ANDROID;
  $('#compassOn').checked = use.compass && (compass.listening || cmp === 'granted');
  $('#compassSteps').hidden = !use.compass || cmp !== 'denied';
  if (!$('#compassSteps').hidden) $('#compassSteps').innerHTML = compassSteps();

  const word = (on, st) => (st === 'none' ? 'not available' : on ? 'on' : st === 'denied' ? 'blocked' : 'off');
  $('#permSummary').textContent = `Location ${word(locOn, use.location ? loc : 'off')}`
    + ($('#compassPerm').hidden ? '' : ` · Compass ${word(use.compass && compass.listening, use.compass ? cmp : 'off')}`);
}

/** Switch SafeRide's use of your location on (asking the browser if need be) or off. */
async function setLocationOn(on) {
  use.location = on;
  store.set('useLocation', on);
  if (!on) {
    if (nav.active) endNav();
    stopWatching();
    renderPerms();
    return;
  }
  if (!state.from) { state.from = { current: true }; renderField('from'); }
  locAsking = true;
  renderPerms();
  try {
    await locate();
    return true;
  } catch (err) {
    if (err?.code !== 1 && err?.code !== 'off') toast('Couldn’t get a location fix. Try again in a moment.');
  } finally {
    locAsking = false;
    renderPerms();
  }
}

function setCompassOn(on) {
  use.compass = on;
  store.set('useCompass', on);
  if (on) startCompass({ quiet: true }); else stopCompass();
  renderPerms();
}

$('#locOn').addEventListener('change', async (e) => {
  if (await setLocationOn(e.target.checked)) toast('Location is on');
});
$('#compassOn').addEventListener('change', (e) => setCompassOn(e.target.checked));

if (navigator.permissions?.query) {
  navigator.permissions.query({ name: 'geolocation' }).then((p) => {
    const sync = () => { setLocPerm(p.state); if (p.state === 'granted') startWatching(); };
    p.addEventListener('change', sync); // e.g. switched back on in the browser's settings
    sync();
  }).catch(() => {});
}
renderPerms();

// ---------- Routing ----------
function inLondon([lon, lat]) {
  return lon > LONDON_BBOX[0] - 0.1 && lon < LONDON_BBOX[2] + 0.1 && lat > LONDON_BBOX[1] - 0.05 && lat < LONDON_BBOX[3] + 0.05;
}

// Each mode's weighting is a rule of thumb, and now and then a safer mode's
// finds a way that's quicker as well. Then that one is used: Quickest is never
// slower than Balanced or Safest, nor Balanced slower than Safest.
async function planMode(from, to, mode) {
  const avoid = { avoidParks: state.avoidParks, avoidShared: state.avoidShared, avoidCanals: state.avoidCanals };
  const modes = Object.keys(MODES); // safest first
  const tries = modes.slice(0, modes.indexOf(mode) + 1);
  const routes = await Promise.all(tries.map((m) => planRoute(router, from, to, { ...MODES[m], ...avoid })));
  return routes.reduce((best, r) => (r && (!best || r.seconds < best.seconds) ? r : best), null);
}

async function requestRoute({ keepView = false } = {}) {
  const seq = ++state.routeSeq;
  if (!state.from || !state.to) { clearRoute(); return; }
  showSheet(`<div class="sum-msg"><span class="spinner"></span>Finding the safest way…</div>`);
  let from = state.from.current ? null : state.from.lonlat;
  const to = state.to.current ? state.here : state.to.lonlat;
  try {
    if (!from) from = await locate();
  } catch (err) {
    if (seq !== state.routeSeq) return;
    showSheet(`<div class="sum-msg">${err?.code === 'off'
      ? 'Location is off, so routes can’t start from where you are. Type a start point instead, or turn it on.'
      : 'Your location isn’t available. Type a start point instead, or allow location access.'}
      <button class="link-btn" type="button" data-open-page="permPage">Location settings</button></div>`);
    return;
  }
  if (!to) return;
  if (!inLondon(from) || !inLondon(to)) {
    showSheet('<div class="sum-msg">Both ends need to be in Greater London — that’s where the route data covers.</div>');
    return;
  }
  await routerReady;
  const route = await planMode(from, to, state.mode);
  if (seq !== state.routeSeq) return;
  if (!route) {
    showSheet('<div class="sum-msg">No route found between those points.</div>');
    return;
  }
  state.route = route;
  if (!nav.active) writeUrl();
  drawRoute(route);
  renderSummary(route);
  if (!keepView) fitRoute(route);
  return route;
}

function clearRoute() {
  state.route = null;
  setOverlay('route', empty());
  setOverlay('route-flow-src', empty());
  dimNetwork(false);
  $('#sheet').hidden = true;
  document.body.classList.remove('has-route');
}

// Leave the route and go back to just the map: destination cleared, start back
// to your location, ready for the next search.
function closeRoute() {
  if (nav.active) return;
  if (preview.active) exitPreview({ refit: false });
  state.from = startPlace();
  startMarker.remove();
  renderField('from');
  setPlace('to', null); // clears the route too
  writeUrl();
}

function drawRoute(route) {
  setOverlay('route', {
    type: 'FeatureCollection',
    features: route.runs.map((r) => ({ type: 'Feature', properties: { c: r.cat }, geometry: { type: 'LineString', coordinates: r.coords } })),
  });
  setOverlay('route-flow-src', { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: route.coords } });
  setOverlay('route-done-src', empty());
  dimNetwork(true);
  runFlow();
}

// Which way the route goes: while you're looking at it (not riding or
// previewing it), a streak of light runs along it from start to finish every
// few seconds. Not if your device is set to reduce motion.
const FLOW = { tail: 0.25, run: 3200, rest: 900, alpha: 0.85 }; // tail: a share of the route; times in ms
const lessMotion = matchMedia('(prefers-reduced-motion: reduce)');
let flowFrame = 0, flowFrom = 0;

/** Start the streak from the beginning of the route. */
function runFlow() {
  if (lessMotion.matches) return;
  flowFrom = performance.now();
  flowFrame ||= requestAnimationFrame(flowStep);
}

function flowStep(now) {
  const on = !!state.route && !nav.active && !preview.active;
  // Held back while the elevation chart is pointing at a spot on the route,
  // then run again from the start.
  const held = elevDotEl.isConnected;
  if (held) flowFrom = now;
  const t = ((now - flowFrom) % (FLOW.run + FLOW.rest)) / FLOW.run; // past 1: resting between runs
  const head = on && !held && t < 1 ? (1 - Math.cos(Math.PI * t)) / 2 * (1 + FLOW.tail) : Infinity;
  if (map.getLayer('route-flow')) map.setPaintProperty('route-flow', 'line-gradient', flowGradient(head));
  flowFrame = on ? requestAnimationFrame(flowStep) : 0;
}

/** The streak with its head `head` of the way along the route (0 to 1 + tail); Infinity hides it. */
function flowGradient(head) {
  const alpha = (u) => (u > head || u < head - FLOW.tail ? 0 : FLOW.alpha * (1 - (head - u) / FLOW.tail));
  const at = [...new Set([0, head - FLOW.tail, head, head + 0.005, 1].map((u) => Math.min(1, Math.max(0, u))))].sort((a, b) => a - b);
  return ['interpolate', ['linear'], ['line-progress'], ...at.flatMap((u) => [u, `rgba(255, 255, 255, ${alpha(u).toFixed(3)})`])];
}

function fitRoute(route) {
  const b = new maplibregl.LngLatBounds(route.coords[0], route.coords[0]);
  for (const c of route.coords) b.extend(c);
  const wide = window.innerWidth > 760;
  const pad = wide
    ? { top: 60, bottom: 60, left: 420, right: 80 }
    : { top: $('#planner').offsetHeight + 30, bottom: Math.min(window.innerHeight * 0.52, $('#sheet').offsetHeight) + 30, left: 30, right: 60 };
  // Navigation and preview camera moves leave padding on the map, which
  // fitBounds would add to this padding and then refuse to fit on a phone.
  map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
  // Also levels and north-aligns the map, in one move, after navigation or a preview.
  map.fitBounds(b, { padding: pad, maxZoom: 16, duration: 700, bearing: 0, pitch: 0 });
}

function showSheet(html) {
  const sheet = $('#sheet');
  sheet.hidden = false;
  $('#summary').innerHTML = html;
  $('#steps').innerHTML = '';
  $('#sheetActions').hidden = true;
  $('#reportRoute').hidden = true;
  setSnap(null); // a message: just fit it
}
// Start and Preview, pinned to the bottom of the sheet (Start only on touch
// screens: styles.css). Built here rather than in index.html, so a briefly
// cached older page still works with this script.
$('#summary').insertAdjacentHTML('afterend', `
  <div id="sheetActions" class="actions-bar" hidden>
    <button class="btn btn-primary" id="goBtn" type="button"></button>
    <button class="btn btn-ghost" id="previewBtn" type="button">Preview</button>
  </div>`);
$('#goBtn').addEventListener('click', () => startNav());
$('#summary').addEventListener('click', (e) => {
  const b = e.target.closest('[data-open-page]');
  if (b) openSettingsPage(b.dataset.openPage);
});
// Close (×), top right of the sheet. Also built here for the same reason.
$('#sheetHandle').insertAdjacentHTML('afterend', `
  <button id="routeClose" class="icon-btn route-close" type="button" aria-label="Close route">
    <svg viewBox="0 0 24 24" width="18" height="18"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>
  </button>`);
$('#routeClose').addEventListener('click', closeRoute);
// "Report a problem with this route", after the step list: Send feedback with
// the route switched on, or without a feedback key, a GitHub issue.
$('#steps').insertAdjacentHTML('afterend', `<p id="reportRoute" class="report-route" hidden>${FEEDBACK_KEY
  ? '<button type="button">Report a problem with this route</button>'
  : `<a target="_blank" rel="noopener" href="${ISSUES}">Report a problem with this route</a>`}</p>`);
// The issue link is filled in on tap, so it has the latest place names (dropped pins get theirs late).
if (FEEDBACK_KEY) $('#reportRoute button').addEventListener('click', () => openFeedback(true));
else $('#reportRoute a').addEventListener('click', (e) => { e.currentTarget.href = routeIssueUrl(); });
$('#previewBtn').addEventListener('click', () => startPreview(0));

const ARROW = (angle, size = 20) => {
  if (Math.abs(angle) >= 170) {
    return `<svg viewBox="0 0 24 24" width="${size}" height="${size}"><path d="M9 20V9a4 4 0 0 1 8 0v4m0 0-3-3m3 3 3-3" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }
  const a = Math.max(-135, Math.min(135, angle));
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" style="transform:rotate(${a}deg)"><path d="M12 20V5m0 0-6 6m6-6 6 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
};
const FLAG = (size = 20) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}"><path d="M5 21V4m0 0h11l-2 4 2 4H5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const stepColor = (cat) => (cat === 'arrive' ? T().arrive : CAT_INFO[cat].color);

// The directions banner, as in a sat-nav: the turn's arrow (and how far to it),
// the street name big, and the words before it small ("Turn left onto").
// Names start with a capital or a number, so "on the road" stays whole. A turn
// that comes soon after this one shows below it, as "Then" and its arrow.
const THEN_WITHIN = 100; // metres after this turn
function showStep(step, following) {
  const text = step.text.split(', then ')[0];
  const m = /^(.*? (?:onto|on)|Join) ([A-Z0-9].*)$/.exec(text)
    || /^(At the roundabout), (take exit \d+)$/.exec(text);
  $('#navIcon').innerHTML = step.cat === 'arrive' ? FLAG(44) : ARROW(step.angle, 44);
  $('#navLead').textContent = m ? m[1] : '';
  $('#navInstr').textContent = m ? m[2].charAt(0).toUpperCase() + m[2].slice(1) : text;
  const then = step.then ? ARROW(step.thenAngle ?? 0, 24)
    : following && following.at - step.at < THEN_WITHIN ? (following.cat === 'arrive' ? FLAG(24) : ARROW(following.angle, 24))
    : '';
  $('#navThen').innerHTML = then && `Then ${then}`;
  $('#navThen').hidden = !then;
}

function renderSummary(route) {
  const eta = new Date(Date.now() + route.seconds * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const order = ['protected', 'popup', 'park', 'shared', 'canal', 'quiet', 'lane', 'road'];
  const cats = order.filter((c) => route.byCat[c] > 1);
  const bar = cats.map((c) => `<span style="width:${(route.byCat[c] / route.length) * 100}%;background:${CAT_INFO[c].color}"></span>`).join('');
  const mix = cats.map((c) => `<li><span class="swatch" style="background:${CAT_INFO[c].color}"></span>${CAT_INFO[c].short} ${fmtDist(route.byCat[c])}</li>`).join('');
  $('#summary').innerHTML = `
    <div class="sum">
      <div class="sum-head"><span class="sum-time">${fmtTime(route.seconds)}</span><span class="sum-meta">${fmtDist(route.length)} · arrive ${eta}</span></div>
      <div class="mixbar" aria-hidden="true">${bar}</div>
      <p class="sum-safety"><b>${Math.round(route.onRouteShare * 100)}%</b> on mapped cycle routes · <b>${Math.round(route.safeShare * 100)}%</b> protected or traffic-free</p>
      <ul class="mix">${mix}</ul>
      <div class="elev" id="elev">
        <div class="elev-head"><span>Elevation</span><span id="elevStats" class="elev-stats">Loading…</span></div>
        <div class="elev-body"><div class="elev-plot" id="elevPlot"></div><div class="elev-scale" id="elevScale"></div></div>
      </div>
    </div>`;
  $('#goBtn').innerHTML = `${ARROW(0, 18)} Start`;
  $('#sheetActions').hidden = false;
  $('#steps').innerHTML = route.steps.map((s, i) => `
    <li data-i="${i}">
      <span class="st-icon" style="background:${stepColor(s.cat)}">${s.cat === 'arrive' ? FLAG(18) : ARROW(s.angle, 18)}</span>
      <span><div class="st-text">${esc(s.text)}</div>${s.sub ? `<div class="st-sub">${esc(s.sub)}</div>` : ''}</span>
      <span class="st-dist">${s.length ? fmtDist(s.length) : ''}</span>
    </li>`).join('');
  $('#reportRoute').hidden = false;
  document.body.classList.add('has-route');
  setSnap('summary');
  loadElevation(route);
}

// The route on screen in words: its ends, and how it was asked for.
function routeInWords() {
  const name = (w) => (state[w].current ? 'My location' : state[w].label);
  const avoid = [state.avoidParks && 'parks', state.avoidShared && 'shared paths', state.avoidCanals && 'canals'].filter(Boolean);
  return {
    from: name('from'),
    to: name('to'),
    how: `${state.mode[0].toUpperCase() + state.mode.slice(1)}${avoid.length ? ` · avoiding ${avoid.join(', ')}` : ''}`,
  };
}
// A prefilled issue for the route on screen: its ends, settings and link.
function routeIssueUrl() {
  const r = routeInWords();
  const body = [
    "**What's wrong with this route?** (which step, and what you'd expect instead)", '', '',
    `**Route:** ${r.from} → ${r.to} · ${r.how}`,
    `**Link:** ${location.href}`,
    '_Issues are public, and the link shows where the route starts and ends. Delete it if you\'d rather not share that._',
  ].join('\n');
  return issueUrl(`Route problem: ${r.from} to ${r.to}`, body);
}

// ---------- Elevation profile ----------
// Heights come from the free public terrain tiles on AWS (images whose pixel
// colours encode height; no key or daily limit), with Open-Meteo's elevation
// API as a backup.
const TERRAIN_TILES = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
const TERRAIN_ZOOM = 13; // ~20 m per pixel in London; a few tiles cover a ride
const ELEVATION_API = 'https://api.open-meteo.com/v1/elevation';
const terrainTiles = new Map(); // "z/x/y" -> Promise<pixel data | null>
const elevDotEl = Object.assign(document.createElement('div'), { className: 'elev-dot' });
const elevDot = new maplibregl.Marker({ element: elevDotEl });
let hideElevationReadout = () => {}; // the chart's crosshair, height and dot on the map

function terrainTile(key) {
  if (!terrainTiles.has(key)) {
    terrainTiles.set(key, new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        const canvas = Object.assign(document.createElement('canvas'), { width: 256, height: 256 });
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        resolve(ctx.getImageData(0, 0, 256, 256).data);
      };
      img.onerror = () => { terrainTiles.delete(key); resolve(null); };
      img.src = `${TERRAIN_TILES}/${key}.png`;
    }));
  }
  return terrainTiles.get(key);
}

async function heightsFromTiles(pts) {
  const n = 2 ** TERRAIN_ZOOM;
  return Promise.all(pts.map(async ([lon, lat]) => {
    const x = ((lon + 180) / 360) * n;
    const r = (lat * Math.PI) / 180;
    const y = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n;
    const data = await terrainTile(`${TERRAIN_ZOOM}/${Math.floor(x)}/${Math.floor(y)}`);
    if (!data) throw new Error('terrain tile unavailable');
    const i = (Math.floor((y % 1) * 256) * 256 + Math.floor((x % 1) * 256)) * 4;
    return data[i] * 256 + data[i + 1] + data[i + 2] / 256 - 32768; // "terrarium" encoding, metres
  }));
}

async function heightsFromApi(pts) {
  const res = await fetch(`${ELEVATION_API}?latitude=${pts.map((p) => p[1].toFixed(5)).join(',')}&longitude=${pts.map((p) => p[0].toFixed(5)).join(',')}`);
  if (!res.ok) throw new Error(`elevation ${res.status}`);
  return (await res.json()).elevation;
}

async function loadElevation(route) {
  elevDot.remove();
  // Up to 100 evenly spaced samples (the backup API's per-request limit), ~1 per 60 m.
  const n = Math.max(20, Math.min(100, Math.round(route.length / 60)));
  const ds = Array.from({ length: n }, (_, i) => (route.length * i) / (n - 1));
  const pts = ds.map((d) => pointAt(route, d));
  try {
    let elevation;
    try {
      elevation = await heightsFromTiles(pts);
    } catch (err) {
      console.warn(err);
      elevation = await heightsFromApi(pts);
    }
    if (state.route === route && elevation?.length === n) drawElevation(ds, elevation, pts, route.length);
  } catch (err) {
    console.warn(err);
    if (state.route === route) {
      $('#elev')?.remove();
      if (sheetSnap === 'summary') setSnap('summary'); // the summary got shorter
    }
  }
}

function drawElevation(ds, raw, pts, total) {
  // The terrain model is ~90 m resolution, so smooth out single-sample noise.
  const ys = raw.map((_, i) => (raw[Math.max(0, i - 1)] + raw[i] + raw[Math.min(raw.length - 1, i + 1)]) / 3);
  let up = 0, down = 0;
  for (let i = 1; i < ys.length; i++) {
    const d = ys[i] - ys[i - 1];
    if (d > 0) up += d; else down -= d;
  }
  const lo = Math.min(...ys), hi = Math.max(...ys);
  // At least 30 m of vertical range, so a flat ride looks flat.
  const yMin = Math.floor(lo - 2), yMax = Math.max(Math.ceil(hi + 2), yMin + 30);
  const W = 300, H = 56;
  const X = (d) => (d / total) * W, Y = (e) => H - ((e - yMin) / (yMax - yMin)) * H;
  const line = ys.map((e, i) => `${i ? 'L' : 'M'}${X(ds[i]).toFixed(1)},${Y(e).toFixed(1)}`).join('');

  $('#elevStats').textContent = `↑ ${Math.round(up)} m climb · ↓ ${Math.round(down)} m`;
  $('#elevScale').innerHTML = `<span>${Math.round(hi)} m</span><span>${Math.round(lo)} m</span>`;
  const plot = $('#elevPlot');
  plot.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img"
      aria-label="Elevation profile: ${Math.round(lo)} to ${Math.round(hi)} metres, ${Math.round(up)} metres of climbing">
      <line x1="0" x2="${W}" y1="${H}" y2="${H}" class="elev-base" vector-effect="non-scaling-stroke"/>
      <path d="${line}L${W},${H}L0,${H}Z" class="elev-area"/>
      <path d="${line}" class="elev-line" vector-effect="non-scaling-stroke"/>
      <line class="elev-cross" x1="0" x2="0" y1="0" y2="${H}" vector-effect="non-scaling-stroke" visibility="hidden"/>
    </svg>
    <div class="elev-tip" hidden><b></b><span></span></div>`;

  const cross = plot.querySelector('.elev-cross');
  const tip = plot.querySelector('.elev-tip');
  const show = (e) => {
    const box = plot.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (e.clientX - box.left) / box.width));
    const i = Math.round(f * (ds.length - 1));
    const x = X(ds[i]);
    cross.setAttribute('x1', x); cross.setAttribute('x2', x);
    cross.setAttribute('visibility', 'visible');
    tip.hidden = false;
    tip.querySelector('b').textContent = `${Math.round(ys[i])} m`;
    tip.querySelector('span').textContent = ` at ${fmtDist(ds[i])}`;
    const left = (x / W) * box.width;
    tip.style.left = `${Math.max(0, Math.min(box.width - tip.offsetWidth, left - tip.offsetWidth / 2))}px`;
    elevDot.setLngLat(pts[i]).addTo(map);
  };
  const hide = () => { cross.setAttribute('visibility', 'hidden'); tip.hidden = true; elevDot.remove(); };
  hideElevationReadout = hide;
  plot.addEventListener('pointermove', show);
  plot.addEventListener('pointerdown', show);
  // On touch the readout stays put after lifting a finger, until the next touch
  // on the chart, or a tap on the map.
  plot.addEventListener('pointerleave', (e) => { if (e.pointerType !== 'touch') hide(); });
  plot.addEventListener('pointercancel', hide);
}

$('#steps').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-i]');
  if (li && state.route) startPreview(+li.dataset.i);
});

// ---------- Step-by-step preview ----------
// Walks through the directions one step at a time: the banner shows the
// instruction, the map flies to that turn facing the way you'll ride, and the
// stretch up to the next step is outlined.
const preview = { active: false, i: 0 };
const pvDotEl = Object.assign(document.createElement('div'), { className: 'elev-dot' });
const pvDot = new maplibregl.Marker({ element: pvDotEl });

function startPreview(i) {
  if (!state.route) return;
  preview.active = true;
  document.body.classList.add('previewing');
  $('#navTop').hidden = false;
  $('#previewBar').hidden = false;
  popup.remove();
  elevDot.remove();
  showPreviewStep(i);
}

function showPreviewStep(i) {
  const route = state.route, steps = route.steps;
  preview.i = Math.max(0, Math.min(steps.length - 1, i));
  const s = steps[preview.i];
  const last = preview.i === steps.length - 1;

  showStep(s, steps[preview.i + 1]);
  $('#navSub').textContent = s.sub; // previewing, what each stretch is
  $('#pvCount').textContent = `Step ${preview.i + 1} of ${steps.length}`;
  $('#pvThen').textContent = last
    ? `${fmtDist(route.length)} in total`
    : `${s.at < 5 ? 'Start' : `${fmtDist(s.at)} in`} · then ${fmtDist(s.length)}`;
  $('#pvPrev').disabled = preview.i === 0;
  $('#pvNext').textContent = last ? 'Done' : 'Next';

  const end = last ? s.at : s.at + s.length;
  setOverlay('route-step-src', last ? empty()
    : { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: sliceRoute(route, s.at, end) } });
  const p = pointAt(route, s.at);
  pvDot.setLngLat(p).addTo(map);
  // Face the way you'll be riding after the turn (or arriving, at the end).
  const hdg = last ? bearing(pointAt(route, s.at - 30), p) : bearing(p, pointAt(route, s.at + 30));
  map.flyTo({
    center: p, bearing: hdg, pitch: 45, zoom: 17, duration: 2000,
    padding: { top: 150, bottom: 170, left: 0, right: 0 },
  });
}

function exitPreview({ refit = true } = {}) {
  if (!preview.active) return;
  preview.active = false;
  document.body.classList.remove('previewing');
  $('#navTop').hidden = true;
  $('#previewBar').hidden = true;
  setOverlay('route-step-src', empty());
  pvDot.remove();
  if (refit && state.route) fitRoute(state.route);
  if (state.route) runFlow();
}

$('#pvPrev').addEventListener('click', () => showPreviewStep(preview.i - 1));
$('#pvNext').addEventListener('click', () => {
  if (preview.i >= state.route.steps.length - 1) exitPreview();
  else showPreviewStep(preview.i + 1);
});
$('#pvClose').addEventListener('click', () => exitPreview());
$('#pvStart').addEventListener('click', () => startNav());
document.addEventListener('keydown', (e) => {
  if (!preview.active || e.defaultPrevented || !scrim.hidden) return; // not while the map key or Settings is open
  if (e.key === 'ArrowRight') showPreviewStep(preview.i + 1);
  else if (e.key === 'ArrowLeft') showPreviewStep(preview.i - 1);
  else if (e.key === 'Escape') exitPreview();
});
// ---------- Bottom sheet (phones) ----------
// Drag it (handle or summary) between three heights: peek (time and
// distance), summary, and full (with the step list). It follows the finger,
// settles on the nearest height, and a flick carries on to the next one.
const sheetEl = $('#sheet');
let sheetSnap = null;
let sheetDrag = null;

function snapHeights() {
  const pad = parseFloat(getComputedStyle(sheetEl).paddingBottom) || 0;
  const head = sheetEl.querySelector('.sum-head');
  const sum = $('#summary');
  // Start and Preview stick to the bottom of the sheet, so every height includes them.
  const actions = $('#sheetActions').offsetHeight;
  const peek = head.offsetTop + head.offsetHeight + 4 + actions + pad;
  const summary = sum.offsetTop + sum.offsetHeight + actions + pad;
  const full = Math.max(summary, Math.min(window.innerHeight * 0.88, sheetEl.scrollHeight));
  return { peek, summary, full };
}

/** Move the sheet to `peek`, `summary` or `full`; null lets it fit its content. */
function setSnap(name) {
  if (!name || !isPhone() || !sheetEl.querySelector('.sum-head')) {
    sheetSnap = null;
    delete sheetEl.dataset.snap;
    sheetEl.style.height = '';
    return;
  }
  sheetSnap = name;
  sheetEl.dataset.snap = name;
  if (name !== 'full') sheetEl.scrollTop = 0;
  sheetEl.style.height = `${snapHeights()[name]}px`;
}

sheetEl.addEventListener('pointerdown', (e) => {
  if (!sheetSnap || e.button > 0) return;
  // Buttons, the elevation chart and (when open) the step list keep their own gestures.
  if (e.target.closest('button:not(.handle), a, input, .elev-plot')) return;
  if (sheetSnap === 'full' && e.target.closest('.steps')) return;
  sheetDrag = { id: e.pointerId, y0: e.clientY, h0: sheetEl.offsetHeight, moved: false, onHandle: !!e.target.closest('.handle'), trail: [] };
  // Follow the pointer wherever it goes until it's released.
  window.addEventListener('pointermove', moveSheetDrag);
  window.addEventListener('pointerup', endSheetDrag);
  window.addEventListener('pointercancel', endSheetDrag);
});
function moveSheetDrag(e) {
  const d = sheetDrag;
  if (!d || e.pointerId !== d.id) return;
  const dy = e.clientY - d.y0;
  if (!d.moved) {
    if (Math.abs(dy) < 6) return; // still a tap
    d.moved = true;
    d.heights = snapHeights();
    sheetEl.classList.add('dragging');
  }
  const h = Math.max(d.heights.peek, Math.min(d.heights.full, d.h0 - dy));
  sheetEl.style.height = `${h}px`;
  d.trail.push({ y: e.clientY, t: e.timeStamp });
  if (d.trail.length > 6) d.trail.shift();
}
function endSheetDrag(e) {
  const d = sheetDrag;
  if (!d || e.pointerId !== d.id) return;
  sheetDrag = null;
  window.removeEventListener('pointermove', moveSheetDrag);
  window.removeEventListener('pointerup', endSheetDrag);
  window.removeEventListener('pointercancel', endSheetDrag);
  if (!d.moved) {
    // A tap on the handle: open fully, or back to the summary.
    if (d.onHandle) setSnap(sheetSnap === 'full' ? 'summary' : sheetSnap === 'peek' ? 'summary' : 'full');
    return;
  }
  sheetEl.classList.remove('dragging');
  // Where the flick would carry it, from the speed of the last few moves.
  const a = d.trail[0], b = d.trail[d.trail.length - 1];
  const speed = a && b && b.t > a.t ? (b.y - a.y) / (b.t - a.t) : 0; // px/ms, + is downward
  const aim = sheetEl.offsetHeight - speed * 250;
  const [name] = Object.entries(d.heights).sort((p, q) => Math.abs(p[1] - aim) - Math.abs(q[1] - aim))[0];
  setSnap(name);
}
window.addEventListener('resize', () => setSnap(sheetSnap));
// Phones: keep the map buttons sitting just above the bottom sheet. They stack
// up the right-hand side; where that would run into the planner they line up
// in a row instead, and pulled up high the sheet leaves no room for them at all.
const fabsObserver = new ResizeObserver(() => {
  const phone = window.innerWidth <= 760;
  const h = $('#sheet').hidden || !phone ? 0 : $('#sheet').offsetHeight;
  document.body.style.setProperty('--sheet-h', h + 'px');
  const room = phone ? window.innerHeight - h - $('#planner').getBoundingClientRect().bottom : Infinity;
  const n = [...$('.fabs').children].filter((b) => !b.hidden && getComputedStyle(b).display !== 'none').length;
  document.body.classList.toggle('fabs-row', room < n * 54 + 14);
  document.body.classList.toggle('sheet-tall', room < 68);
});
fabsObserver.observe($('#sheet'));
fabsObserver.observe($('#planner'));
// Previewing and riding: the map credit sits above their bottom bar.
const barObserver = new ResizeObserver(() => {
  document.body.style.setProperty('--bar-h', Math.max($('#previewBar').offsetHeight, $('#navBottom').offsetHeight) + 'px');
});
barObserver.observe($('#previewBar'));
barObserver.observe($('#navBottom'));

// ---------- Navigation ----------
const nav = {
  active: false, along: 0, off: 0, follow: true, voice: store.get('voice', false),
  spoken: new Set(), wake: null, rerouting: false, lastReroute: 0,
};

function startNav() {
  if (!state.route) return;
  if (!use.location) {
    toast('Navigation needs your location', { label: 'Turn on', run: () => { setLocationOn(true); startNav(); } });
    return;
  }
  startCompass(); // from the Start tap, so iPhones can ask for compass access
  if (preview.active) exitPreview({ refit: false });
  Object.assign(nav, { active: true, along: 0, off: 0, follow: true, spoken: new Set() });
  if (nav.voice) unlockAudio(); // from the Start tap, so announcements can play later
  document.body.classList.add('navigating');
  $('#navTop').hidden = false;
  $('#navBottom').hidden = false;
  popup.remove();
  elevDot.remove();
  startMarker.remove(); // you've left it; the arrow shows where you are
  renderVoice();
  keepAwake();
  startWatching();
  if (state.here) onPosition(state.here, null, 10, state.speed);
  updateNav();
  speak(state.route.steps[0].text); // "Head south-west on …"
}

function endNav() {
  nav.active = false;
  nav.wake?.release?.(); nav.wake = null;
  stopVoice();
  document.body.classList.remove('navigating');
  $('#navTop').hidden = true;
  $('#navBottom').hidden = true;
  $('#recenterBtn').hidden = true;
  showHere(); // back to the plain dot
  if (state.from && !state.from.current) startMarker.setLngLat(state.from.lonlat).addTo(map);
  if (state.route) { drawRoute(state.route); fitRoute(state.route); }
  else map.easeTo({ pitch: 0, bearing: 0, duration: 500 });
}

// Keep the screen on while navigating. The phone drops this whenever the page
// is hidden (another app, the lock screen), so ask again on the way back.
function keepAwake() {
  navigator.wakeLock?.request('screen').then((w) => { nav.wake = w; }).catch(() => {});
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && nav.active) keepAwake();
});
$('#endBtn').addEventListener('click', endNav);

function renderVoice() {
  $('#voiceBtn').innerHTML = nav.voice
    ? '<svg viewBox="0 0 24 24" width="24" height="24"><path d="M4 9v6h4l5 4V5L8 9H4Zm12.5 3a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4Z" fill="currentColor"/></svg>'
    : '<svg viewBox="0 0 24 24" width="24" height="24"><path d="M4 9v6h4l5 4V5L8 9H4Z" fill="currentColor"/><path d="m16 9 5 6m0-6-5 6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
  $('#voiceBtn').setAttribute('aria-pressed', String(nav.voice));
}
$('#voiceBtn').addEventListener('click', () => setVoiceOn(!nav.voice));
// Spoken directions are off until turned on, here or in Settings > Voice.
function setVoiceOn(on) {
  nav.voice = on;
  store.set('voice', on);
  renderVoice();
  renderVoices();
  if (!on) stopVoice();
  else if (nav.active) unlockAudio(); // a tap mid-ride; otherwise Start does it
}

map.on('dragstart', () => {
  if (nav.active) { nav.follow = false; $('#recenterBtn').hidden = false; }
});
$('#recenterBtn').addEventListener('click', () => { nav.follow = true; $('#recenterBtn').hidden = true; followCamera(); });

function onPosition(lonlat, heading, accuracy, speed) {
  state.here = lonlat;
  state.speed = Number.isFinite(speed) ? speed : 0;
  // GPS only knows your direction once you're moving.
  if (Number.isFinite(heading) && state.speed > 0.8) state.gpsHeading = heading;
  if (!nav.active || !state.route) { showHere(); return; }

  const snap = snapToRoute(state.route, lonlat, nav.along);
  const trusted = (accuracy ?? 0) < 60;
  if (snap.dist > 40 && trusted) {
    nav.off++;
    if (nav.off >= 3) reroute(lonlat);
  } else {
    nav.off = 0;
    nav.along = snap.along;
  }
  showHere(); // after updating progress, so the arrow and camera agree
  updateNav();
  if (nav.follow) followCamera();
}

function snapToRoute(route, p, prevAlong) {
  const { coords, along } = route;
  const kx = 111320 * Math.cos(p[1] * Math.PI / 180), ky = 110540;
  let best = { dist: Infinity, along: prevAlong, score: Infinity };
  for (let i = 0; i < coords.length - 1; i++) {
    const ax = (coords[i][0] - p[0]) * kx, ay = (coords[i][1] - p[1]) * ky;
    const bx = (coords[i + 1][0] - p[0]) * kx, by = (coords[i + 1][1] - p[1]) * ky;
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    const t = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    const a = along[i] + t * (along[i + 1] - along[i]);
    // Prefer moving forward where the route passes the same spot twice.
    const score = d + (a < prevAlong - 30 ? 25 : 0);
    if (score < best.score) best = { dist: d, along: a, score };
  }
  return best;
}

async function reroute(lonlat) {
  if (nav.rerouting || Date.now() - nav.lastReroute < 15000) return;
  nav.rerouting = true;
  nav.lastReroute = Date.now();
  $('#navSub').textContent = 'Off route — finding a new way…';
  speak('Rerouting');
  const keepFrom = state.from;
  state.from = { lonlat, label: 'Your location' };
  try {
    const route = await requestRoute({ keepView: true });
    if (route) Object.assign(nav, { along: 0, off: 0, spoken: new Set() });
  } finally {
    state.from = keepFrom;
    renderField('from');
    nav.rerouting = false;
    if (nav.active) updateNav(); // show the new directions without waiting for the next GPS fix
  }
}

// Which way you're heading: GPS when riding, the compass when stopped or slow,
// and failing both, the direction the route runs at your point on it.
function navHeading() {
  return currentHeading() ?? bearing(pointAt(state.route, nav.along), pointAt(state.route, nav.along + 20));
}

function followCamera(duration = 900) {
  if (!state.here || !state.route) return;
  // Like a car sat-nav: your arrow sits ~72% of the way down the screen, so
  // most of the view is the road ahead. Padding moves the map's centre there.
  const H = map.getContainer().clientHeight;
  const bottom = $('#navBottom').offsetHeight + 10;
  const top = Math.max(0, Math.min(Math.round(H * 0.44) + bottom, H - bottom - 40));
  map.easeTo({
    center: state.here, bearing: navHeading(), pitch: 55, zoom: 17,
    duration, easing: (t) => t,
    padding: { top, bottom, left: 0, right: 0 },
  });
}

function updateNav() {
  const route = state.route;
  if (!route) return;
  const a = nav.along;
  const next = route.steps.find((s) => s.at > a + 5) || route.steps[route.steps.length - 1];
  const toNext = Math.max(0, next.at - a);
  const remaining = Math.max(0, route.length - a);

  showStep(next, route.steps[route.steps.indexOf(next) + 1]);
  $('#navDist').textContent = fmtDist(toNext);
  if (!nav.rerouting) $('#navSub').textContent = ''; // just for "Off route…"


  const secs = route.seconds * (remaining / route.length || 0);
  const eta = new Date(Date.now() + secs * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  $('#navTime').innerHTML = fmtTime(secs).replace(/\d+/g, '<b>$&</b>'); // "<b>42</b> min"
  $('#navMeta').textContent = `${fmtDist(remaining)} · ${eta}`;

  // Grey out the part already ridden.
  const done = [];
  for (let i = 0; i < route.along.length && route.along[i] < a; i++) done.push(route.coords[i]);
  done.push(pointAt(route, a));
  setOverlay('route-done-src', done.length > 1
    ? { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: done } }
    : empty());

  const idx = route.steps.indexOf(next);
  if (nav.linesFor !== route) {
    nav.lines = voiceLines(route);
    nav.linesFor = route;
  }
  if (next.cat === 'arrive' && remaining < 25) {
    if (!nav.spoken.has('arrive')) { nav.spoken.add('arrive'); speak('You have arrived'); }
    $('#navDist').textContent = 'Arrived';
    return;
  }
  const line = nav.lines[idx];
  if (line.far && toNext <= line.farAt + 10 && toNext > 40 && !nav.spoken.has(idx + 'far')) {
    nav.spoken.add(idx + 'far');
    speak(line.far);
  } else if (toNext <= 35 && next.cat !== 'arrive' && !nav.spoken.has(idx + 'now')) {
    nav.spoken.add(idx + 'far'); nav.spoken.add(idx + 'now');
    speak(line.now);
  }
}

// What's said for each step: a heads-up at a fixed distance (150, 100 or 50 m,
// whichever fits before the turn), then the instruction itself as you reach it.
function voiceLines(route) {
  return route.steps.map((s, i) => {
    const gap = s.at - (i ? route.steps[i - 1].at : 0);
    const farAt = Math.min(150, Math.floor((gap - 15) / 50) * 50);
    const lower = s.text.charAt(0).toLowerCase() + s.text.slice(1);
    return {
      farAt,
      far: i > 0 && farAt >= 50 ? `In ${farAt} metres, ${lower}` : null,
      now: s.text,
    };
  });
}

function speak(text) {
  if (nav.voice) say(text);
}

// ---------- Shareable links: ?from=lon,lat&fromName=…&to=lon,lat&toName=… ----------
function readUrl() {
  const q = new URLSearchParams(location.search);
  for (const w of ['from', 'to']) {
    const ll = (q.get(w) || '').split(',').map(Number);
    if (ll.length === 2 && ll.every(Number.isFinite)) {
      state[w] = { lonlat: ll, label: q.get(w + 'Name') || 'Dropped pin' };
      (w === 'from' ? startMarker : endMarker).setLngLat(ll).addTo(map);
    }
  }
}

function writeUrl() {
  const q = new URLSearchParams();
  for (const w of ['from', 'to']) {
    const p = state[w];
    if (!p || p.current) continue;
    q.set(w, p.lonlat.map((v) => v.toFixed(5)).join(','));
    q.set(w + 'Name', p.label);
  }
  history.replaceState(history.state, '', q.toString() ? '?' + q : location.pathname);
}

// ---------- Misc ----------
// iPhones offer to "Undo Typing" whenever the phone is shaken after anything
// has been typed on the page, long after the search is done: on a bike, at
// every bump. The page's typing history goes when a document loads, even in
// a hidden frame, so one is loaded (and thrown away) whenever a text box is
// left. Clearing or removing the box itself doesn't do it.
function forgetTyping() {
  const frame = Object.assign(document.createElement('iframe'), { src: 'about:blank', hidden: true, tabIndex: -1 });
  frame.addEventListener('load', () => frame.remove(), { once: true });
  document.body.append(frame);
}
document.addEventListener('focusout', (e) => {
  if (e.target.matches('input:not([type="checkbox"], [type="radio"]), textarea')) forgetTyping();
});

// Pinching the panels doesn't zoom the page (styles.css), and iPhones then take
// the pinch's second finger for a tap on whatever it first touched. A click
// that comes from a two-finger touch is dropped.
let pinching = false, pinchEndedAt = 0;
document.addEventListener('touchstart', (e) => {
  pinching = e.touches.length > 1;
  if (!pinching) pinchEndedAt = 0; // a new tap
}, { capture: true, passive: true });
const endPinch = (e) => { if (pinching && !e.touches.length) { pinching = false; pinchEndedAt = Date.now(); } };
document.addEventListener('touchend', endPinch, { capture: true, passive: true });
document.addEventListener('touchcancel', endPinch, { capture: true, passive: true });
document.addEventListener('click', (e) => {
  if (pinching || Date.now() - pinchEndedAt < 500) { e.preventDefault(); e.stopPropagation(); }
}, true);

// A short message above the bottom sheet, with an optional action button
// ({ label, run }). Tap it to dismiss.
let toastTimer;
const toastEl = $('#toast');
toastEl.hidden = false; // shown and hidden by .is-shown, so it can animate
toastEl.addEventListener('click', (e) => {
  if (e.target.closest('.toast-action')) toastEl.action?.();
  hideToast();
});
function toast(msg, action = null) {
  toastEl.innerHTML = `<span>${esc(msg)}</span>${action ? `<button class="toast-action" type="button">${esc(action.label)}</button>` : ''}`;
  toastEl.action = action?.run;
  toastEl.classList.remove('is-shown');
  void toastEl.offsetWidth; // restart the entrance if one is already showing
  toastEl.classList.add('is-shown');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, action ? 7000 : 4500);
}
function hideToast() {
  clearTimeout(toastTimer);
  toastEl.classList.remove('is-shown');
}

readUrl();
applyLayerPrefs();
renderField('from');
renderField('to');
renderPrefs();
if (state.to) requestRoute();
else if (window.innerWidth > 760) inputs.to.focus({ preventScroll: true });
