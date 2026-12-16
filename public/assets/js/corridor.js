/**
 * Routify corridor module
 * - Geography of the Mati–Davao corridor (map positions of checkpoint terminals)
 * - Honest bus positioning: buses are placed at their LAST REPORTED CHECKPOINT only.
 *   The system is checkpoint-based (timekeeper arrival/departure logs), not GPS.
 *   Nothing here interpolates or animates a bus between checkpoints.
 * - Passenger journey derivation (boarding → destination) from public_tracking_feed rows
 * - Shared journey timeline renderer
 * - Shared Leaflet map component used by the public site and admin Live Operations
 */

import { escapeHtml, formatTime, formatRelative, parseTimestamp } from './api.js';

/* --------------------------------------------------------------------------
 * 1. Geography
 * Approximate town-centre / terminal-area coordinates for the 11 official
 * checkpoints, keyed by terminal code. These are map display positions only;
 * they are NOT used as tracking data. To use surveyed terminal coordinates,
 * update this table (or move it to a terminals.latitude/longitude column later).
 * ------------------------------------------------------------------------ */
export const TERMINAL_GEO = {
    MATI:       { lat: 6.9551, lng: 126.2166, label: 'right' },
    MANIKLING:  { lat: 6.8870, lng: 126.1080, label: 'below' },
    LUPON:      { lat: 6.8978, lng: 126.0122, label: 'below' },
    BANAYBANAY: { lat: 6.9636, lng: 125.9850, label: 'left' },
    PANTUKAN:   { lat: 7.1270, lng: 125.8986, label: 'right' },
    MABINI:     { lat: 7.3000, lng: 125.8560, label: 'right' },
    MACO:       { lat: 7.3617, lng: 125.8553, label: 'right' },
    TAGUM:      { lat: 7.4478, lng: 125.8078, label: 'right' },
    CARMEN:     { lat: 7.3600, lng: 125.7066, label: 'left' },
    PANABO:     { lat: 7.3080, lng: 125.6840, label: 'left' },
    DAVAO:      { lat: 7.0560, lng: 125.5950, label: 'left' },
};

export function geoFor(code) {
    return TERMINAL_GEO[String(code || '').toUpperCase()] || null;
}

/* --------------------------------------------------------------------------
 * 2. Trip position & status helpers (shared, data-driven)
 * ------------------------------------------------------------------------ */

const FINISHED = ['completed', 'cancelled'];

export function stopsOf(row) {
    return Array.isArray(row?.eta_snapshot) ? row.eta_snapshot : [];
}

/**
 * Where is this bus, according to the records we actually have?
 * Returns { kind: 'not_started'|'at'|'departed'|'finished', stop, nextStop, time }
 */
export function lastKnownPosition(row) {
    const stops = stopsOf(row);
    if (stops.length === 0) return { kind: 'unknown', stop: null, nextStop: null, time: null };
    const origin = stops[0];

    if (row.trip_status === 'completed') {
        const last = stops[stops.length - 1];
        return { kind: 'finished', stop: last, nextStop: null, time: last.actual_arrival || row.latest_event_time };
    }

    const seq = Number(row.latest_sequence_order || 0);
    if (!seq) return { kind: 'not_started', stop: origin, nextStop: stops[1] || null, time: null };

    const idx = stops.findIndex((s) => Number(s.sequence_order) === seq);
    const stop = idx >= 0 ? stops[idx] : origin;
    const nextStop = idx >= 0 ? stops[idx + 1] || null : null;
    if (row.latest_event_type === 'departure') {
        return { kind: 'departed', stop, nextStop, time: row.latest_event_time };
    }
    return { kind: 'at', stop, nextStop, time: row.latest_event_time };
}

/** Short, honest sentence about the last record we have for this bus. */
export function describeLastReport(row) {
    const pos = lastKnownPosition(row);
    if (row.trip_status === 'cancelled') return 'Trip cancelled';
    switch (pos.kind) {
        case 'finished': return `Arrived at ${pos.stop.terminal_name} · ${formatTime(pos.time)}`;
        case 'departed': return `Departed ${pos.stop.terminal_name} · ${formatTime(pos.time)}`;
        case 'at': return `Arrived at ${pos.stop.terminal_name} · ${formatTime(pos.time)}`;
        case 'not_started': return `Not yet departed ${pos.stop.terminal_name}`;
        default: return 'No checkpoint reports yet';
    }
}

/** Visual class for map chips & glyphs: scheduled | active | delayed | done | cancelled */
export function liveTone(row) {
    if (row.trip_status === 'cancelled') return 'cancelled';
    if (row.trip_status === 'completed') return 'done';
    if (row.trip_status === 'delayed') return 'delayed';
    if (row.trip_status === 'scheduled' && !row.latest_sequence_order) return 'scheduled';
    return 'active';
}

/** Next upcoming stop with an ETA, if the ETA chain is configured. */
export function nextStopEta(row) {
    const pos = lastKnownPosition(row);
    if (pos.kind === 'finished') return null;
    const stops = stopsOf(row);
    const afterSeq = pos.kind === 'not_started' ? 0 : Number(pos.stop?.sequence_order || 0);
    const next = stops.find((s) => Number(s.sequence_order) > afterSeq && !s.actual_arrival && !s.actual_departure);
    return next ? { stop: next, eta: next.estimated_arrival || null } : null;
}

/* --------------------------------------------------------------------------
 * 3. Passenger journey (boarding → destination) derived from real records
 * ------------------------------------------------------------------------ */

export const PASSENGER_STATUS = {
    scheduled: { label: 'Scheduled', cls: 'status-scheduled', icon: 'bi-clock' },
    boarding: { label: 'Boarding', cls: 'status-boarding', icon: 'bi-person-walking', live: true },
    departed: { label: 'Departed', cls: 'status-departed', icon: 'bi-arrow-up-right', live: true },
    delayed: { label: 'Delayed', cls: 'status-delayed', icon: 'bi-exclamation-triangle-fill' },
    arrived: { label: 'Arrived', cls: 'status-completed', icon: 'bi-check2-circle' },
    cancelled: { label: 'Cancelled', cls: 'status-cancelled', icon: 'bi-x-circle-fill' },
};

export function passengerBadge(key) {
    const m = PASSENGER_STATUS[key] || PASSENGER_STATUS.scheduled;
    return `<span class="status-badge ${m.cls}${m.live ? ' is-live' : ''}">${m.live ? '' : `<i class="bi ${m.icon}"></i>`}${escapeHtml(m.label)}</span>`;
}

/**
 * @returns {null|{
 *   board, dest, passed:boolean, statusKey, delayed:boolean,
 *   departAt:{time,kind}, arriveAt:{time,kind}, stops
 * }} null if this trip does not serve board→dest in order.
 */
export function deriveJourney(row, boardCode, destCode) {
    const stops = stopsOf(row);
    const bIdx = stops.findIndex((s) => s.terminal_code === boardCode);
    const dIdx = stops.findIndex((s) => s.terminal_code === destCode);
    if (bIdx < 0 || dIdx < 0 || dIdx <= bIdx) return null;

    const board = stops[bIdx];
    const dest = stops[dIdx];
    const latestSeq = Number(row.latest_sequence_order || 0);
    const isOrigin = bIdx === 0;

    const leftBoard = Boolean(board.actual_departure) || latestSeq > Number(board.sequence_order);
    const atBoard = !leftBoard && Boolean(board.actual_arrival) && latestSeq === Number(board.sequence_order);
    const delayed = row.trip_status === 'delayed';

    let statusKey;
    let passed = false;
    if (row.trip_status === 'cancelled') statusKey = 'cancelled';
    else if (row.trip_status === 'completed') { statusKey = 'arrived'; passed = true; }
    else if (leftBoard) { statusKey = dest.actual_arrival ? 'arrived' : 'departed'; passed = true; }
    else if (atBoard) statusKey = 'boarding';
    else if (delayed) statusKey = 'delayed';
    else if (latestSeq > 0) statusKey = 'departed';
    else statusKey = 'scheduled';

    // Departure from the passenger's boarding terminal
    let departAt;
    if (board.actual_departure) departAt = { time: board.actual_departure, kind: 'actual' };
    else if (isOrigin) departAt = { time: row.scheduled_departure, kind: 'scheduled' };
    else if (board.actual_arrival) departAt = { time: board.actual_arrival, kind: 'arrived' };
    else if (board.estimated_arrival) departAt = { time: board.estimated_arrival, kind: 'estimated' };
    else departAt = { time: null, kind: 'unknown' };

    // Arrival at the passenger's destination
    let arriveAt;
    if (dest.actual_arrival) arriveAt = { time: dest.actual_arrival, kind: 'actual' };
    else if (dest.estimated_arrival) arriveAt = { time: dest.estimated_arrival, kind: 'estimated' };
    else if (dIdx === stops.length - 1 && row.expected_arrival) arriveAt = { time: row.expected_arrival, kind: 'scheduled' };
    else arriveAt = { time: null, kind: 'unknown' };

    // Honesty guard: no checkpoint record yet although the scheduled departure has passed.
    // Downstream estimates are anchored to the schedule, so they are only "planned" times.
    const overdueDeparture = latestSeq === 0 && !['cancelled', 'completed'].includes(row.trip_status)
        && isPast(row.scheduled_departure, 10);
    if (overdueDeparture) {
        if (departAt.kind === 'estimated') departAt = { time: departAt.time, kind: 'planned' };
        if (arriveAt.kind === 'estimated') arriveAt = { time: arriveAt.time, kind: 'planned' };
    }
    if (departAt.kind === 'estimated' && isPast(departAt.time, 10)) departAt = { ...departAt, overdue: true };
    if (arriveAt.kind === 'estimated' && isPast(arriveAt.time, 10)) arriveAt = { ...arriveAt, overdue: true };

    return { board, dest, bIdx, dIdx, passed, statusKey, delayed, departAt, arriveAt, stops, overdueDeparture };
}

/** True if the timestamp is more than `graceMin` minutes in the past. */
export function isPast(iso, graceMin = 0) {
    const t = parseTimestamp(iso);
    return Boolean(t) && Date.now() - t.getTime() > graceMin * 60000;
}

export function timeKindLabel(kind, place) {
    switch (kind) {
        case 'actual': return `Departed ${place}`;
        case 'scheduled': return `Scheduled from ${place}`;
        case 'arrived': return `At ${place} now`;
        case 'estimated': return `Est. at ${place}`;
        default: return `${place} · time not available`;
    }
}

export function durationLabel(fromIso, toIso) {
    const a = parseTimestamp(fromIso);
    const b = parseTimestamp(toIso);
    if (!a || !b || b <= a) return '';
    const m = Math.round((b - a) / 60000);
    return m < 60 ? `${m} min` : `${Math.floor(m / 60)} hr${m % 60 ? ` ${m % 60} min` : ''}`;
}

/* --------------------------------------------------------------------------
 * 4. Journey timeline (vertical) — shared renderer
 * stops: eta_snapshot shaped [{terminal_code, terminal_name, sequence_order, status,
 *        actual_arrival, actual_departure, estimated_arrival}]
 * ------------------------------------------------------------------------ */
export function renderJourneyTimeline(stops, { boardCode = null, destCode = null, tripStatus = null, latestSeq = 0, latestEvent = null, scheduledDeparture = null } = {}) {
    if (!stops || stops.length === 0) {
        return '<p class="text-muted small mb-0">The checkpoint timeline is not available for this trip yet.</p>';
    }
    const bIdx = boardCode ? stops.findIndex((s) => s.terminal_code === boardCode) : -1;
    const dIdx = destCode ? stops.findIndex((s) => s.terminal_code === destCode) : -1;
    const seq = Number(latestSeq || 0);
    const cancelled = tripStatus === 'cancelled';
    // Not started although due: estimates are schedule-based, so call them "planned"
    const planned = seq === 0 && scheduledDeparture && isPast(scheduledDeparture, 10);

    return `<ol class="rt-journey">${stops.map((s, i) => {
        const sSeq = Number(s.sequence_order);
        const hasRecord = Boolean(s.actual_arrival || s.actual_departure);
        const isCurrent = !cancelled && seq === sSeq && tripStatus !== 'completed';
        const isSkipped = s.status === 'skipped' || (!hasRecord && seq > sSeq);
        const classes = ['rt-stop'];
        if (i === 0 || i === stops.length - 1) classes.push('is-endpoint');
        if (isCurrent) classes.push('is-current');
        else if (hasRecord) classes.push('is-done');
        if (isSkipped) classes.push('is-skipped');
        // connector colouring (to the next stop): solid once the bus has moved beyond this stop
        if (!cancelled && (seq > sSeq || tripStatus === 'completed')) classes.push('line-done');
        else if (isCurrent && latestEvent === 'departure') classes.push('line-enroute');
        if (bIdx >= 0 && dIdx >= 0 && (i < bIdx || i > dIdx)) classes.push('is-outside');
        let tag = '';
        if (i === bIdx) { classes.push('is-highlight'); tag = 'Board'; }
        if (i === dIdx) { classes.push('is-highlight'); tag = 'Alight'; }

        const meta = [];
        if (s.actual_arrival) meta.push(`<span><i class="bi bi-box-arrow-in-right me-1"></i>Arrived ${escapeHtml(formatTime(s.actual_arrival))}</span>`);
        if (s.actual_departure) meta.push(`<span><i class="bi bi-box-arrow-right me-1"></i>Departed ${escapeHtml(formatTime(s.actual_departure))}</span>`);
        if (isSkipped) meta.push('<span class="is-warning"><i class="bi bi-dash-circle me-1"></i>No checkpoint record</span>');
        if (isCurrent && latestEvent === 'departure' && stops[i + 1]) meta.push(`<span>En route to ${escapeHtml(stops[i + 1].terminal_name)}</span>`);

        let time = '';
        if (s.actual_departure) time = `<div class="rt-stop-time">${escapeHtml(formatTime(s.actual_departure))}<small>departed</small></div>`;
        else if (s.actual_arrival) time = `<div class="rt-stop-time">${escapeHtml(formatTime(s.actual_arrival))}<small>arrived</small></div>`;
        else if (!cancelled && !isSkipped && s.estimated_arrival) time = `<div class="rt-stop-time is-eta">${escapeHtml(formatTime(s.estimated_arrival))}<small>${i === 0 ? 'scheduled' : planned ? 'planned' : 'estimated'}</small></div>`;
        else if (!cancelled && !isSkipped && tripStatus !== 'completed') time = '<div class="rt-stop-time"><small>ETA n/a</small></div>';

        return `<li class="${classes.join(' ')}">
            <span class="rt-stop-dot"></span>
            <div class="rt-min-0">
                <div class="rt-stop-name" data-tag="${tag}">${escapeHtml(s.terminal_name)}</div>
                ${meta.length ? `<div class="rt-stop-meta">${meta.join('')}</div>` : ''}
            </div>
            ${time}
        </li>`;
    }).join('')}</ol>`;
}

/** Compact segmented progress bar for list cards. */
export function renderProgressBar(row, { boardCode = null, destCode = null } = {}) {
    const stops = stopsOf(row);
    if (!stops.length) return '';
    const seq = Number(row.latest_sequence_order || 0);
    const done = row.trip_status === 'completed';
    const bIdx = boardCode ? stops.findIndex((s) => s.terminal_code === boardCode) : -1;
    const dIdx = destCode ? stops.findIndex((s) => s.terminal_code === destCode) : -1;
    return `<div class="rt-progress" aria-hidden="true">${stops.map((s, i) => {
        const sSeq = Number(s.sequence_order);
        const cls = [];
        if (bIdx >= 0 && i >= bIdx && i <= dIdx) cls.push('is-range');
        if (done || (s.actual_arrival || s.actual_departure) && sSeq < seq) cls.push('is-done');
        else if (sSeq === seq) cls.push('is-current');
        else if (s.status === 'skipped' || (sSeq < seq)) cls.push('is-skipped');
        return `<span class="${cls.join(' ')}"></span>`;
    }).join('')}</div>`;
}

/* --------------------------------------------------------------------------
 * 5. Corridor map (Leaflet). Requires window.L (Leaflet loaded via <script>).
 * ------------------------------------------------------------------------ */

const TILE_URL = 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png';
const TILE_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions" target="_blank" rel="noopener">CARTO</a>';

export function createCorridorMap(container, {
    onBusClick = null,
    onTerminalClick = null,
    showLegend = true,
    legendCollapsed = false,
    interactiveScroll = false,
    legendPosition = 'bottom-left',
    fitPadding = () => ({ topLeft: [36, 36], bottomRight: [96, 36] }),
} = {}) {
    const wrap = container;
    wrap.classList.add('rt-map-wrap');
    wrap.innerHTML = '<div class="rt-map" role="region" aria-label="Mati–Davao corridor map"></div>';
    const mapEl = wrap.querySelector('.rt-map');

    const api = {
        setCorridor() {}, setTrips() {}, select() {}, highlightRange() {}, invalidate() {}, focusTrip() {}, available: false,
    };

    if (typeof window.L === 'undefined') {
        wrap.insertAdjacentHTML('beforeend', '<div class="rt-map-fallback"><div><i class="bi bi-map fs-3 d-block mb-2"></i>The map could not be loaded.<br>Bus statuses below still update live.</div></div>');
        return api;
    }

    const L = window.L;
    const map = L.map(mapEl, {
        zoomControl: true,
        scrollWheelZoom: interactiveScroll,
        attributionControl: true,
        zoomSnap: 0.25,
        minZoom: 7,
        maxZoom: 15,
    });
    map.zoomControl.setPosition('topright');
    L.tileLayer(TILE_URL, { attribution: TILE_ATTRIBUTION, subdomains: 'abcd', maxZoom: 19, detectRetina: true }).addTo(map);
    // Enable wheel zoom only after the user interacts with the map (prevents scroll hijack)
    map.on('click focus', () => map.scrollWheelZoom.enable());
    mapEl.addEventListener('mouseleave', () => { if (!interactiveScroll) map.scrollWheelZoom.disable(); });

    const layers = {
        corridor: L.layerGroup().addTo(map),
        range: L.layerGroup().addTo(map),
        enroute: L.layerGroup().addTo(map),
        terminals: L.layerGroup().addTo(map),
        buses: L.layerGroup().addTo(map),
    };

    let corridorStops = []; // [{code,name,sequence_order}]
    let trips = [];
    let selectedTripId = null;
    let rangeCodes = null;
    let fitted = false;

    const all = Object.values(TERMINAL_GEO);
    const bounds = L.latLngBounds(all.map((g) => [g.lat, g.lng]));
    map.fitBounds(bounds, { padding: [28, 28] });

    function fit() {
        map.invalidateSize();
        const pts = corridorStops.map((s) => geoFor(s.code)).filter(Boolean);
        const b = pts.length ? L.latLngBounds(pts.map((g) => [g.lat, g.lng])) : bounds;
        const pad = fitPadding();
        // extra right padding leaves room for bus chips, which render to the right of a terminal
        map.fitBounds(b, { paddingTopLeft: pad.topLeft, paddingBottomRight: pad.bottomRight });
    }

    function drawCorridor() {
        layers.corridor.clearLayers();
        layers.terminals.clearLayers();
        const pts = corridorStops.map((s) => ({ s, g: geoFor(s.code) })).filter((x) => x.g);
        if (pts.length >= 2) {
            const latlngs = pts.map((p) => [p.g.lat, p.g.lng]);
            L.polyline(latlngs, { color: '#ffffff', weight: 9, opacity: 0.95, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(layers.corridor);
            L.polyline(latlngs, { color: '#2b5c8f', weight: 5, opacity: 0.9, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(layers.corridor);
        }
        pts.forEach(({ s, g }, i) => {
            const endpoint = i === 0 || i === pts.length - 1;
            const highlight = rangeCodes && (s.code === rangeCodes[0] || s.code === rangeCodes[1]);
            const size = endpoint ? 20 : 14;
            const icon = L.divIcon({
                className: 'rt-term-icon',
                html: `<div class="rt-term${endpoint ? ' is-endpoint' : ''}${highlight ? ' is-highlight' : ''}${s.is_active === false ? ' is-inactive' : ''}"></div><span class="rt-term-label${g.label === 'left' ? ' is-left' : g.label === 'right' ? ' is-right' : ''}">${escapeHtml(s.name)}</span>`,
                iconSize: [size, size],
                iconAnchor: [size / 2, size / 2],
            });
            const m = L.marker([g.lat, g.lng], { icon, keyboard: true, title: s.name, zIndexOffset: 100 }).addTo(layers.terminals);
            m.on('click', () => {
                m.bindPopup(terminalPopup(s), { closeButton: true, offset: [0, -4] }).openPopup();
                if (onTerminalClick) onTerminalClick(s.code);
            });
        });
    }

    function terminalPopup(s) {
        const here = trips.filter((t) => {
            const pos = lastKnownPosition(t);
            return pos.stop && pos.stop.terminal_code === s.code && !FINISHED.includes(t.trip_status);
        });
        const list = here.length
            ? `<ul class="rt-popup-list">${here.map((t) => `<li><button type="button" data-popup-trip="${escapeHtml(t.trip_id)}">
                    <span class="rt-bus-glyph-sm"><i class="bi bi-bus-front"></i></span>
                    <strong>Bus ${escapeHtml(t.bus_number)}</strong>
                    <span class="text-muted ms-auto">${escapeHtml(positionShort(t))}</span></button></li>`).join('')}</ul>`
            : '<div class="text-muted small">No buses are currently reported at this checkpoint.</div>';
        const el = document.createElement('div');
        el.className = 'rt-popup';
        el.innerHTML = `<div class="rt-popup-title">${escapeHtml(s.name)}</div>
            <div class="rt-popup-sub">Checkpoint ${escapeHtml(s.sequence_order ?? '')}${s.location ? ` · ${escapeHtml(s.location)}` : ''}</div>${list}`;
        el.addEventListener('click', (e) => {
            const b = e.target.closest('[data-popup-trip]');
            if (b && onBusClick) { map.closePopup(); onBusClick(b.dataset.popupTrip); }
        });
        return el;
    }

    function positionShort(t) {
        const pos = lastKnownPosition(t);
        if (pos.kind === 'departed') return `left ${formatTime(pos.time)}`;
        if (pos.kind === 'at') return `since ${formatTime(pos.time)}`;
        if (pos.kind === 'not_started') return `dep. ${formatTime(t.scheduled_departure)}`;
        return '';
    }

    function drawRange() {
        layers.range.clearLayers();
        if (!rangeCodes) return;
        const codes = corridorStops.map((s) => s.code);
        let a = codes.indexOf(rangeCodes[0]);
        let b = codes.indexOf(rangeCodes[1]);
        if (a < 0 || b < 0) return;
        if (a > b) [a, b] = [b, a];
        const latlngs = corridorStops.slice(a, b + 1).map((s) => geoFor(s.code)).filter(Boolean).map((g) => [g.lat, g.lng]);
        if (latlngs.length >= 2) {
            L.polyline(latlngs, { color: '#f37421', weight: 6, opacity: 0.95, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(layers.range);
        }
    }

    function drawBuses() {
        layers.buses.clearLayers();
        layers.enroute.clearLayers();
        const groups = new Map();
        for (const t of trips) {
            if (FINISHED.includes(t.trip_status)) continue;
            const pos = lastKnownPosition(t);
            if (!pos.stop) continue;
            const g = geoFor(pos.stop.terminal_code);
            if (!g) continue;
            const key = pos.stop.terminal_code;
            if (!groups.has(key)) groups.set(key, { g, items: [] });
            groups.get(key).items.push({ t, pos });

            // Segment ahead of a bus that has departed a checkpoint: "en route" (position within it unknown)
            if (pos.kind === 'departed' && pos.nextStop) {
                const ng = geoFor(pos.nextStop.terminal_code);
                if (ng) {
                    const sel = t.trip_id === selectedTripId;
                    L.polyline([[g.lat, g.lng], [ng.lat, ng.lng]], {
                        color: sel ? '#f37421' : '#16a34a', weight: sel ? 5 : 4, opacity: 0.9, dashArray: '2 9', lineCap: 'round', interactive: false,
                    }).addTo(layers.enroute);
                }
            }
        }

        for (const [code, { g, items }] of groups) {
            items.sort((a, b) => (a.t.trip_id === selectedTripId ? -1 : b.t.trip_id === selectedTripId ? 1 : 0));
            const shown = items.slice(0, 3);
            const extra = items.length - shown.length;
            const html = `<div class="rt-bus-stack">${shown.map(({ t, pos }) => {
                const tone = liveTone(t);
                const arrow = pos.kind === 'departed' && pos.nextStop ? `<span class="rt-bus-dir"><i class="bi bi-arrow-right-short"></i>${escapeHtml(pos.nextStop.terminal_name)}</span>` : '';
                return `<span class="rt-bus-chip is-${tone}${t.trip_id === selectedTripId ? ' is-selected' : ''}" data-trip-id="${escapeHtml(t.trip_id)}" title="Bus ${escapeHtml(t.bus_number)} — ${escapeHtml(describeLastReport(t))}">
                    <span class="rt-bus-glyph"><i class="bi bi-bus-front-fill"></i></span>${escapeHtml(t.bus_number)}${arrow}</span>`;
            }).join('')}${extra > 0 ? `<span class="rt-bus-more" data-more="${escapeHtml(code)}">+${extra} more</span>` : ''}</div>`;
            const icon = L.divIcon({ className: 'rt-bus-icon', html, iconSize: [0, 0], iconAnchor: [0, 0] });
            const hasSel = items.some((x) => x.t.trip_id === selectedTripId);
            const m = L.marker([g.lat, g.lng], { icon, zIndexOffset: hasSel ? 2000 : 1000, keyboard: false }).addTo(layers.buses);
            m.on('click', (e) => {
                const target = e.originalEvent?.target;
                const chip = target?.closest?.('[data-trip-id]');
                if (chip && onBusClick) { onBusClick(chip.dataset.tripId); return; }
                const stop = corridorStops.find((s) => s.code === code) || { code, name: code };
                m.bindPopup(terminalPopup(stop), { offset: [0, -4] }).openPopup();
            });
        }
    }

    function addLegend() {
        if (!showLegend) return;
        const ov = document.createElement('div');
        ov.className = `rt-map-overlay is-${legendPosition}`;
        ov.innerHTML = `
            <div class="rt-map-legend${legendCollapsed ? ' is-collapsed' : ''}">
                <div class="rt-map-legend-title" role="button" tabindex="0" aria-expanded="${!legendCollapsed}">Legend <i class="bi bi-chevron-${legendCollapsed ? 'up' : 'down'}"></i></div>
                <ul>
                    <li><span class="lg-term is-endpoint"></span>Terminal (route end)</li>
                    <li><span class="lg-term"></span>Checkpoint terminal</li>
                    <li><span class="lg-line"></span>Mati–Davao corridor</li>
                    <li><span class="lg-line" style="background:#f37421"></span>Your selected trip</li>
                    <li><span class="lg-glyph" style="background:#8da7c4"><i class="bi bi-bus-front-fill"></i></span>Scheduled, not yet departed</li>
                    <li><span class="lg-glyph" style="background:#16a34a"><i class="bi bi-bus-front-fill"></i></span>On the road</li>
                    <li><span class="lg-glyph" style="background:#d97706"><i class="bi bi-bus-front-fill"></i></span>Delayed</li>
                    <li><span class="lg-line is-enroute"></span>En route to next checkpoint</li>
                </ul>
                <div class="rt-map-legend-note">Buses appear at their last reported checkpoint. Positions between checkpoints are not GPS-tracked.</div>
            </div>`;
        wrap.appendChild(ov);
        const lg = ov.querySelector('.rt-map-legend');
        const title = ov.querySelector('.rt-map-legend-title');
        const toggle = () => {
            lg.classList.toggle('is-collapsed');
            const collapsed = lg.classList.contains('is-collapsed');
            title.setAttribute('aria-expanded', String(!collapsed));
            title.querySelector('i').className = `bi bi-chevron-${collapsed ? 'up' : 'down'}`;
        };
        title.addEventListener('click', toggle);
        title.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
        L.DomEvent.disableClickPropagation(ov);
        L.DomEvent.disableScrollPropagation(ov);
    }
    addLegend();

    // Re-measure whenever the container changes size (responsive layouts, drawers, tabs)
    if (typeof ResizeObserver !== 'undefined') {
        let t = null;
        new ResizeObserver(() => { clearTimeout(t); t = setTimeout(() => map.invalidateSize(), 120); }).observe(wrap);
    }

    api.available = true;
    api.setCorridor = (stops) => {
        corridorStops = (stops || []).map((s) => ({ code: s.code || s.terminal_code, name: s.name || s.terminal_name, sequence_order: s.sequence_order, location: s.location, is_active: s.is_active }));
        drawCorridor();
        drawRange();
        if (!fitted) { fit(); fitted = true; }
    };
    api.setTrips = (rows) => { trips = rows || []; drawBuses(); };
    api.select = (tripId) => { selectedTripId = tripId; drawBuses(); };
    api.highlightRange = (fromCode, toCode) => {
        rangeCodes = fromCode && toCode ? [fromCode, toCode] : null;
        drawCorridor();
        drawRange();
    };
    api.focusTrip = (tripId) => {
        const t = trips.find((x) => x.trip_id === tripId);
        if (!t) return;
        const pos = lastKnownPosition(t);
        const g = pos.stop && geoFor(pos.stop.terminal_code);
        if (g) map.flyTo([g.lat, g.lng], Math.max(map.getZoom(), 10), { duration: 0.6 });
    };
    api.fit = fit;
    api.invalidate = () => map.invalidateSize();
    api.map = map;
    return api;
}

/** Small "x min ago" helper re-exported for convenience */
export { formatRelative };
