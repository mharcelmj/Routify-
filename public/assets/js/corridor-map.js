/**
 * Mati–Davao corridor map (Leaflet + OpenStreetMap / CARTO tiles).
 *
 * Positions come ONLY from timekeeper check-ins: a bus marker sits at the last
 * terminal where an arrival or departure was recorded. After a departure, a dashed
 * line toward the next terminal indicates "en route" — the bus is never drawn at
 * an invented point between terminals. When GPS is integrated later, `setBuses`
 * can accept explicit lat/lng per row (see `row.gps`) without changing callers.
 */

import { apiRequest, escapeHtml, formatTime } from './api.js';
import { lastReport, moveTone, nextCheckpoint, snapshotOf } from './tracking-model.js';

/*
 * Approximate town-centre coordinates of the official checkpoint terminals, used for
 * display only. The database does not store coordinates; a terminal whose code is not
 * listed here is still shown in lists and timelines, just not drawn on the map.
 */
export const TERMINAL_COORDS = {
    MATI:       { lat: 6.9551, lng: 126.2167, label: 'right' },
    MANIKLING:  { lat: 6.8402, lng: 126.0877, label: 'bottom' },
    LUPON:      { lat: 6.8981, lng: 126.0128, label: 'left' },
    BANAYBANAY: { lat: 6.9866, lng: 125.9917, label: 'left' },
    PANTUKAN:   { lat: 7.1270, lng: 125.8984, label: 'right' },
    MABINI:     { lat: 7.2948, lng: 125.8569, label: 'right' },
    MACO:       { lat: 7.3620, lng: 125.8573, label: 'right' },
    TAGUM:      { lat: 7.4478, lng: 125.8078, label: 'top' },
    CARMEN:     { lat: 7.3605, lng: 125.7062, label: 'left' },
    PANABO:     { lat: 7.3077, lng: 125.6842, label: 'left' },
    DAVAO:      { lat: 7.0731, lng: 125.6128, label: 'left' },
};

const OSM_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors';
const OSM_TILES = { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', options: { attribution: OSM_ATTR, maxZoom: 19 } };

let configPromise = null;
/** Map settings from GET /api/v1/public/config (MAPTILER_API_KEY on the server). */
function loadMapConfig() {
    if (!configPromise) {
        configPromise = apiRequest('/public/config')
            .then((res) => res?.data || {})
            .catch(() => ({}));
    }
    return configPromise;
}

function mapTilerTiles(key, style) {
    const safeStyle = /^[a-z0-9-]+$/i.test(style || '') ? style : 'streets-v2';
    return {
        url: `https://api.maptiler.com/maps/${safeStyle}/256/{z}/{x}/{y}.png?key=${encodeURIComponent(key)}`,
        options: {
            attribution: `<a href="https://www.maptiler.com/copyright/" target="_blank" rel="noopener">&copy; MapTiler</a> ${OSM_ATTR}`,
            maxZoom: 19,
            crossOrigin: true,
        },
    };
}

/**
 * Adds the background tiles: MapTiler when a key is configured, otherwise
 * OpenStreetMap. If MapTiler rejects the key (wrong key, domain not allowed,
 * quota used up) before any tile loads, it switches to OpenStreetMap.
 */
function addBaseTiles(L, map) {
    loadMapConfig().then((cfg) => {
        const key = String(cfg.maptiler_api_key || '').trim();
        if (!key) {
            L.tileLayer(OSM_TILES.url, OSM_TILES.options).addTo(map);
            return;
        }
        const mt = mapTilerTiles(key, cfg.maptiler_map_style);
        const layer = L.tileLayer(mt.url, mt.options).addTo(map);
        let loaded = 0;
        let failed = 0;
        layer.on('tileload', () => { loaded += 1; });
        layer.on('tileerror', () => {
            failed += 1;
            if (loaded === 0 && failed >= 4 && map.hasLayer(layer)) {
                map.removeLayer(layer);
                L.tileLayer(OSM_TILES.url, OSM_TILES.options).addTo(map);
                console.warn('MapTiler tiles failed to load; using OpenStreetMap tiles. Check MAPTILER_API_KEY and its allowed origins.');
            }
        });
    });
}

const NAVY = '#1f3a5f';
const BRAND = '#f07320';
const GREEN = '#22a55a';

export function coordsFor(code) {
    return TERMINAL_COORDS[String(code || '').toUpperCase()] || null;
}

/**
 * @param {HTMLElement} el
 * @param {Object} opts
 * @param {(tripId: string) => void} [opts.onSelectBus]
 * @param {(code: string) => void} [opts.onSelectStop]
 */
export function createCorridorMap(el, { onSelectBus = null, onSelectStop = null, groupAtTerminals = false } = {}) {
    if (!window.L) {
        el.innerHTML = '<div class="rt-map-fallback"><div><i class="bi bi-map fs-3 d-block mb-2"></i>The map could not be loaded. Bus positions are still listed beside it.</div></div>';
        const noop = () => {};
        return { setStops: noop, setBuses: noop, highlightStops: noop, selectBus: noop, fitTo: noop, invalidate: noop, available: false };
    }

    const L = window.L;
    const map = L.map(el, {
        zoomControl: false,
        attributionControl: true,
        scrollWheelZoom: true,
        minZoom: 8,
        maxZoom: 16,
        zoomSnap: 0.25,
    });
    L.control.zoom({ position: 'topright' }).addTo(map);
    addBaseTiles(L, map);
    map.attributionControl.setPrefix(false);

    const corridorLayer = L.layerGroup().addTo(map);
    const highlightLayer = L.layerGroup().addTo(map);
    const enRouteLayer = L.layerGroup().addTo(map);
    const stopLayer = L.layerGroup().addTo(map);
    const busLayer = L.layerGroup().addTo(map);

    let stops = [];               // [{code, name, location, sequence_order}]
    let highlight = null;         // {fromCode, toCode}
    let busRows = [];
    let selectedId = null;
    const busMarkers = new Map();

    function stopLatLngs(list) {
        return list.map((s) => coordsFor(s.code)).filter(Boolean).map((c) => [c.lat, c.lng]);
    }

    function drawStops() {
        corridorLayer.clearLayers();
        stopLayer.clearLayers();
        highlightLayer.clearLayers();
        const pts = stopLatLngs(stops);
        if (pts.length > 1) {
            L.polyline(pts, { color: '#ffffff', weight: 9, opacity: 0.9, lineJoin: 'round' }).addTo(corridorLayer);
            L.polyline(pts, { color: NAVY, weight: 5, opacity: 0.9, lineJoin: 'round' }).addTo(corridorLayer);
        }

        let hiFrom = -1;
        let hiTo = -1;
        if (highlight) {
            hiFrom = stops.findIndex((s) => s.code === highlight.fromCode);
            hiTo = stops.findIndex((s) => s.code === highlight.toCode);
            if (hiFrom > -1 && hiTo > -1) {
                const [a, b] = hiFrom < hiTo ? [hiFrom, hiTo] : [hiTo, hiFrom];
                const seg = stopLatLngs(stops.slice(a, b + 1));
                if (seg.length > 1) L.polyline(seg, { color: BRAND, weight: 6, opacity: 1, lineJoin: 'round' }).addTo(highlightLayer);
            }
        }

        stops.forEach((s, i) => {
            const c = coordsFor(s.code);
            if (!c) return;
            const isEnd = i === 0 || i === stops.length - 1;
            const isBoard = highlight && s.code === highlight.fromCode;
            const isAlight = highlight && s.code === highlight.toCode;
            const cls = ['rt-stop', isEnd ? 'is-end' : '', isBoard ? 'is-board' : '', isAlight ? 'is-alight' : ''].join(' ');
            const size = isEnd ? 18 : 14;
            const marker = L.marker([c.lat, c.lng], {
                icon: L.divIcon({ className: '', html: `<div class="${cls}"></div>`, iconSize: [size, size], iconAnchor: [size / 2, size / 2] }),
                keyboard: true,
                title: s.name,
                zIndexOffset: isBoard || isAlight ? 400 : 200,
            }).addTo(stopLayer);
            marker.bindTooltip(escapeHtml(s.name), {
                permanent: true,
                direction: c.label || 'right',
                offset: offsetFor(c.label || 'right'),
                className: 'rt-stop-label',
            });
            if (onSelectStop) marker.on('click', () => onSelectStop(s.code));
        });
    }

    function offsetFor(dir) {
        return { right: [10, 0], left: [-10, 0], top: [0, -10], bottom: [0, 10] }[dir] || [10, 0];
    }

    function codeForSeq(row, seq) {
        const e = snapshotOf(row).find((x) => x.sequence_order === seq);
        return e?.terminal_code || null;
    }

    /** Terminal code where the bus is shown, and the next terminal when it has left. */
    function placementFor(row) {
        if (row.gps && Number.isFinite(row.gps.lat) && Number.isFinite(row.gps.lng)) {
            return { gps: row.gps };
        }
        const r = lastReport(row);
        const snap = snapshotOf(row);
        if (r.phase === 'cancelled') return null;
        if (r.phase === 'not_departed') return { code: snap[0]?.terminal_code || null, nextCode: null };
        if (r.phase === 'finished') return { code: snap[snap.length - 1]?.terminal_code || codeForSeq(row, r.seq), nextCode: null };
        const code = codeForSeq(row, r.seq);
        const next = r.phase === 'left_terminal' ? nextCheckpoint(row) : null;
        return { code, nextCode: next?.terminal_code || null, nextName: next?.terminal_name || null };
    }

    function drawBuses() {
        busLayer.clearLayers();
        enRouteLayer.clearLayers();
        busMarkers.clear();
        const stacks = new Map();
        // Buses waiting at their first terminal or finished at the last one: one count per
        // terminal (public map) instead of a column of labels.
        const groups = new Map();

        busRows.forEach((row) => {
            const p = placementFor(row);
            if (!p) return;
            if (groupAtTerminals && !p.gps && row.trip_id !== selectedId) {
                const phase = lastReport(row).phase;
                if (phase === 'not_departed' || phase === 'finished') {
                    const key = `${p.code}|${phase}`;
                    if (!groups.has(key)) groups.set(key, { code: p.code, phase, rows: [] });
                    groups.get(key).rows.push(row);
                    return;
                }
            }
            let latlng = null;
            if (p.gps) latlng = [p.gps.lat, p.gps.lng];
            else {
                const c = coordsFor(p.code);
                if (!c) return;
                latlng = [c.lat, c.lng];
            }
            const key = latlng.join(',');
            const idx = stacks.get(key) || 0;
            stacks.set(key, idx + 1);

            if (p.nextCode) {
                const a = coordsFor(p.code);
                const b = coordsFor(p.nextCode);
                if (a && b) {
                    L.polyline([[a.lat, a.lng], [b.lat, b.lng]], {
                        color: row.trip_status === 'delayed' ? '#e08a0b' : GREEN,
                        weight: 5,
                        opacity: 0.95,
                        dashArray: '2 9',
                        lineCap: 'round',
                    }).addTo(enRouteLayer);
                }
            }

            const tone = moveTone(row);
            const selected = row.trip_id === selectedId;
            const label = `Bus ${row.bus_number}`;
            const html = `
                <div class="rt-bus is-${tone}${selected ? ' is-selected' : ''}" style="transform: translate(12px, calc(-50% + ${idx * 28}px))" role="button" aria-label="${escapeHtml(label)}">
                    <span class="rt-bus-ico"><i class="bi bi-bus-front-fill"></i></span>${escapeHtml(row.bus_number)}${p.nextName ? `<span class="rt-bus-next">→ ${escapeHtml(p.nextName)}</span>` : ''}
                </div>`;
            const marker = L.marker(latlng, {
                icon: L.divIcon({ className: 'rt-bus-holder', html, iconSize: [0, 0], iconAnchor: [0, 0] }),
                zIndexOffset: selected ? 1000 : 600 + (tone === 'delayed' ? 50 : 0),
                keyboard: true,
                title: label,
            }).addTo(busLayer);
            const r = lastReport(row);
            marker.bindTooltip(
                `<strong>${escapeHtml(label)}</strong>${row.plate_number ? ` · ${escapeHtml(row.plate_number)}` : ''}<br>${escapeHtml(row.route_name || '')}<br>${
                    r.eventTime ? `${r.eventType === 'departure' ? 'Departed' : 'Arrived at'} ${escapeHtml(r.terminalName)} · ${escapeHtml(formatTime(r.eventTime))}` : 'Not yet departed'
                }`,
                { direction: 'top', offset: [40, -14], opacity: 1 },
            );
            if (onSelectBus) marker.on('click', () => onSelectBus(row.trip_id));
            busMarkers.set(row.trip_id, { marker, latlng });
        });

        groups.forEach((g) => {
            const c = coordsFor(g.code);
            if (!c) return;
            const latlng = [c.lat, c.lng];
            const key = latlng.join(',');
            const idx = stacks.get(key) || 0;
            stacks.set(key, idx + 1);
            const n = g.rows.length;
            const text = g.phase === 'finished' ? `${n} arrived` : `${n} waiting`;
            const html = `
                <div class="rt-bus is-group${g.phase === 'finished' ? ' is-completed' : ''}" style="transform: translate(12px, calc(-50% + ${idx * 28}px))" role="img" aria-label="${escapeHtml(text)}">
                    <span class="rt-bus-ico"><i class="bi bi-bus-front-fill"></i></span>${escapeHtml(text)}
                </div>`;
            const marker = L.marker(latlng, {
                icon: L.divIcon({ className: 'rt-bus-holder', html, iconSize: [0, 0], iconAnchor: [0, 0] }),
                zIndexOffset: 500,
                keyboard: false,
            }).addTo(busLayer);
            const list = g.rows
                .slice()
                .sort((a, b) => String(a.scheduled_departure).localeCompare(String(b.scheduled_departure)))
                .map((r) => g.phase === 'finished'
                    ? `Bus ${escapeHtml(r.bus_number)}`
                    : `Bus ${escapeHtml(r.bus_number)} · leaves ${escapeHtml(formatTime(r.scheduled_departure))}`)
                .join('<br>');
            marker.bindTooltip(`<strong>${escapeHtml(text)}</strong><br>${list}`, { direction: 'top', offset: [40, -14], opacity: 1 });
        });
    }

    function fitTo(codes = null, padding = [40, 40]) {
        const list = codes ? stops.filter((s) => codes.includes(s.code)) : stops;
        const pts = stopLatLngs(list.length ? list : stops);
        if (pts.length === 0) {
            map.setView([7.15, 125.9], 9);
            return;
        }
        if (pts.length === 1) {
            map.setView(pts[0], 12);
            return;
        }
        map.fitBounds(L.latLngBounds(pts), { padding, maxZoom: 12 });
    }

    // Default view of the corridor until stops are supplied.
    map.setView([7.15, 125.9], 9);

    // Leaflet needs a size recalculation when its container becomes visible/resized.
    if ('ResizeObserver' in window) {
        new ResizeObserver(() => map.invalidateSize()).observe(el);
    }

    return {
        available: true,
        map,
        /** @param {Array<{code:string,name:string}>} list ordered Mati→Davao or Davao→Mati */
        setStops(list, { fit = true } = {}) {
            stops = (list || []).map((s) => ({ code: String(s.code || s.terminal_code).toUpperCase(), name: s.name || s.terminal_name, sequence_order: s.sequence_order }));
            drawStops();
            if (fit) fitTo();
        },
        highlightStops(fromCode, toCode, { fit = false } = {}) {
            highlight = fromCode && toCode ? { fromCode: fromCode.toUpperCase(), toCode: toCode.toUpperCase() } : null;
            drawStops();
            if (fit && highlight) {
                const a = stops.findIndex((s) => s.code === highlight.fromCode);
                const b = stops.findIndex((s) => s.code === highlight.toCode);
                if (a > -1 && b > -1) fitTo(stops.slice(Math.min(a, b), Math.max(a, b) + 1).map((s) => s.code), [60, 60]);
            }
        },
        setBuses(rows, { selected = selectedId } = {}) {
            busRows = rows || [];
            selectedId = selected;
            drawBuses();
        },
        selectBus(tripId, { pan = true } = {}) {
            selectedId = tripId;
            drawBuses();
            const m = busMarkers.get(tripId);
            if (m && pan) map.flyTo(m.latlng, Math.max(map.getZoom(), 10), { duration: 0.5 });
        },
        fitTo,
        invalidate() { map.invalidateSize(); },
    };
}

/** Legend markup shared by public tracker and admin live operations. */
export function legendHtml({ showSelected = true, compact = false } = {}) {
    if (compact) {
        return `
        <div class="rt-legend" data-legend>
            <button type="button" aria-expanded="true" data-legend-toggle>Legend <i class="bi bi-chevron-down"></i></button>
            <div class="rt-legend-body">
                <div class="rt-legend-row"><span class="sw"><span class="sw-line is-brand"></span></span>Your trip</div>
                <div class="rt-legend-row"><span class="sw"><span class="sw-bus"></span></span>Waiting at a terminal</div>
                <div class="rt-legend-row"><span class="sw"><span class="sw-bus is-moving"></span></span>On the road</div>
                <div class="rt-legend-row"><span class="sw"><span class="sw-bus is-delayed"></span></span>Delayed</div>
                <div class="rt-legend-note">Buses show at the last terminal they were logged at.</div>
            </div>
        </div>`;
    }
    return `
        <div class="rt-legend" data-legend>
            <button type="button" aria-expanded="true" data-legend-toggle>Legend <i class="bi bi-chevron-down"></i></button>
            <div class="rt-legend-body">
                <div class="rt-legend-row"><span class="sw"><span class="sw-stop is-end"></span></span>Terminal (route end)</div>
                <div class="rt-legend-row"><span class="sw"><span class="sw-stop"></span></span>Checkpoint terminal</div>
                <div class="rt-legend-row"><span class="sw"><span class="sw-line"></span></span>Mati–Davao corridor</div>
                ${showSelected ? '<div class="rt-legend-row"><span class="sw"><span class="sw-line is-brand"></span></span>Your selected trip</div>' : ''}
                <div class="rt-legend-row"><span class="sw"><span class="sw-bus"></span></span>Scheduled, not yet departed</div>
                <div class="rt-legend-row"><span class="sw"><span class="sw-bus is-moving"></span></span>On the road</div>
                <div class="rt-legend-row"><span class="sw"><span class="sw-bus is-delayed"></span></span>Delayed</div>
                <div class="rt-legend-row"><span class="sw"><span class="sw-line is-dash"></span></span>En route to next checkpoint</div>
                <div class="rt-legend-note">Buses appear at their last reported terminal. Positions between terminals are not GPS-tracked. Terminal locations are approximate.</div>
            </div>
        </div>`;
}

export function bindLegend(root, { collapsed = false } = {}) {
    const legend = root.querySelector('[data-legend]');
    const btn = legend?.querySelector('[data-legend-toggle]');
    if (!legend || !btn) return;
    if (collapsed || window.matchMedia('(max-width: 767.98px)').matches) {
        legend.classList.add('is-collapsed');
        btn.setAttribute('aria-expanded', 'false');
    }
    btn.addEventListener('click', () => {
        const collapsed = legend.classList.toggle('is-collapsed');
        btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    });
}
