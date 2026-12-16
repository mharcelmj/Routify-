/**
 * Public / Commuter Portal Controller (no login required)
 * - Service advisories from published announcements
 * - Selection-based trip finder: direction → boarding terminal → destination terminal
 * - Available buses for today's operating date, filtered from real trip records
 * - Live corridor map (buses shown at last reported checkpoint)
 * - Realtime updates via Supabase Realtime on public.public_tracking_feed
 */

import {
    apiRequest,
    escapeHtml,
    formatDateLong,
    formatDateTime,
    formatErrorDetails,
    formatRelative,
    formatTime,
    parseTimestamp,
    renderStatusBadge,
    todayLocalDate,
} from './api.js';
import { subscribeToPublicTrackingFeed } from './realtime.js';
import { busIdentity, categoryMeta, emptyState } from './ui.js';
import {
    createCorridorMap,
    deriveJourney,
    describeLastReport,
    durationLabel,
    lastKnownPosition,
    passengerBadge,
    renderJourneyTimeline,
    renderProgressBar,
} from './corridor.js';

const STORAGE_KEY = 'routify.trip-finder.v1';

const state = {
    routes: [],
    routeCode: null,
    board: null,
    dest: null,
    trips: [],
    plates: new Map(),
    operatingDate: todayLocalDate(),
    openTripId: null,
    showPassed: false,
    announcements: [],
};

const els = {
    advisories: document.getElementById('advisories'),
    todayLabel: document.getElementById('today-label'),
    direction: document.getElementById('direction-control'),
    board: document.getElementById('board-select'),
    dest: document.getElementById('dest-select'),
    swap: document.getElementById('btn-swap'),
    refresh: document.getElementById('btn-refresh'),
    lastRefreshed: document.getElementById('last-refreshed-label'),
    results: document.getElementById('results'),
    resultsTitle: document.getElementById('results-title'),
    resultsCount: document.getElementById('results-count'),
    passed: document.getElementById('results-passed'),
    detail: document.getElementById('tripDetail'),
    detailTitle: document.getElementById('detail-title'),
    detailSub: document.getElementById('detail-subtitle'),
    detailBody: document.getElementById('detail-body'),
};

let map = null;
let detailCanvas = null;
let advisoryModal = null;
let lastUpdatedAt = null;

document.addEventListener('DOMContentLoaded', async () => {
    els.todayLabel.textContent = formatDateLong(state.operatingDate);
    detailCanvas = new window.bootstrap.Offcanvas(els.detail);
    els.detail.addEventListener('hidden.bs.offcanvas', () => {
        state.openTripId = null;
        map?.select(null);
        renderResults();
    });
    advisoryModal = new window.bootstrap.Modal(document.getElementById('advisoryModal'));

    map = createCorridorMap(document.getElementById('corridor-map'), {
        onBusClick: (tripId) => openTripDetail(tripId),
        legendCollapsed: true,
        legendPosition: 'top-left',
        // On small screens the finder card overlaps the bottom of the map
        fitPadding: () => (window.matchMedia('(max-width: 991.98px)').matches
            ? { topLeft: [24, 48], bottomRight: [70, 64] }
            : { topLeft: [40, 40], bottomRight: [100, 40] }),
    });
    window.addEventListener('resize', debounce(() => map.fit?.(), 250));

    bindControls();
    await Promise.all([loadRoutes(), loadAnnouncements(), loadTrips()]);
    renderAll();

    await subscribeToPublicTrackingFeed({ onChange: handleRealtimeUpdate });

    // Keep relative times fresh, roll over to the new operating date after midnight,
    // and re-sync periodically in case a realtime message was missed.
    setInterval(() => {
        if (todayLocalDate() !== state.operatingDate) {
            state.operatingDate = todayLocalDate();
            els.todayLabel.textContent = formatDateLong(state.operatingDate);
            loadTrips().then(renderAll);
            loadAnnouncements();
            return;
        }
        renderResults();
        renderUpdatedLabel();
    }, 60_000);
    setInterval(() => { loadTrips().then(renderAll); }, 180_000);
});

function debounce(fn, ms) {
    let t = null;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

/* ------------------------------------------------------------------------
 * Data loading
 * ---------------------------------------------------------------------- */

async function loadRoutes() {
    try {
        const res = await apiRequest('/public/routes');
        state.routes = (res.data || []).filter((r) => Array.isArray(r.stops) && r.stops.length >= 2);
        // Mati → Davao first when present, then the rest by name
        state.routes.sort((a, b) => (a.stops[0].code === 'MATI' ? -1 : b.stops[0].code === 'MATI' ? 1 : a.name.localeCompare(b.name)));
        restoreSelection();
    } catch (err) {
        els.results.innerHTML = `<div class="rt-card">${emptyState({ icon: 'bi-wifi-off', title: 'Routes could not be loaded', text: formatErrorDetails(err) })}</div>`;
    }
}

async function loadTrips() {
    try {
        const items = [];
        for (let page = 1; page <= 10; page += 1) {
            const res = await apiRequest(`/public/trips?operating_date=${encodeURIComponent(state.operatingDate)}&per_page=100&page=${page}`);
            items.push(...(res.data || []));
            if (page >= (res.meta?.total_pages ?? 1)) break;
        }
        state.trips = items;
        items.forEach((t) => { if (t.plate_number) state.plates.set(t.trip_id, t.plate_number); });
        lastUpdatedAt = new Date();
        renderUpdatedLabel();
    } catch (err) {
        els.lastRefreshed.innerHTML = `<i class="bi bi-exclamation-triangle me-1 text-warning"></i>${escapeHtml(formatErrorDetails(err))}`;
    }
}

async function loadAnnouncements() {
    try {
        const res = await apiRequest('/public/announcements?per_page=20');
        state.announcements = res.data || [];
    } catch {
        state.announcements = [];
    }
    renderAdvisories();
}

/* ------------------------------------------------------------------------
 * Trip finder controls
 * ---------------------------------------------------------------------- */

function currentRoute() {
    return state.routes.find((r) => r.route_code === state.routeCode) || state.routes[0] || null;
}

function restoreSelection() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'); } catch { /* ignore */ }
    const route = state.routes.find((r) => r.route_code === saved.routeCode) || state.routes[0];
    if (!route) return;
    state.routeCode = route.route_code;
    const codes = route.stops.map((s) => s.code);
    const bIdx = codes.indexOf(saved.board);
    const dIdx = codes.indexOf(saved.dest);
    state.board = bIdx >= 0 && bIdx < codes.length - 1 ? saved.board : codes[0];
    state.dest = dIdx > codes.indexOf(state.board) ? saved.dest : codes[codes.length - 1];
}

function persistSelection() {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ routeCode: state.routeCode, board: state.board, dest: state.dest }));
    } catch { /* storage unavailable */ }
}

function bindControls() {
    els.direction.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-route]');
        if (!btn || btn.dataset.route === state.routeCode) return;
        switchDirection(btn.dataset.route, { keepTerminals: false });
    });

    els.board.addEventListener('change', () => {
        state.board = els.board.value;
        const route = currentRoute();
        const codes = route.stops.map((s) => s.code);
        if (codes.indexOf(state.dest) <= codes.indexOf(state.board)) state.dest = codes[codes.length - 1];
        onSelectionChanged();
    });

    els.dest.addEventListener('change', () => {
        state.dest = els.dest.value;
        onSelectionChanged();
    });

    // Swap reverses the trip: same two terminals, opposite direction route
    els.swap.addEventListener('click', () => {
        const route = currentRoute();
        const reverse = state.routes.find((r) => r.route_code !== route.route_code
            && r.stops.some((s) => s.code === state.dest) && r.stops.some((s) => s.code === state.board)
            && r.stops.findIndex((s) => s.code === state.dest) < r.stops.findIndex((s) => s.code === state.board));
        if (!reverse) return;
        const [b, d] = [state.dest, state.board];
        state.routeCode = reverse.route_code;
        state.board = b;
        state.dest = d;
        onSelectionChanged();
    });

    els.refresh.addEventListener('click', async () => {
        els.refresh.disabled = true;
        await Promise.all([loadTrips(), loadAnnouncements()]);
        renderAll();
        els.refresh.disabled = false;
    });

    els.results.addEventListener('click', onResultClick);
    els.passed.addEventListener('click', (e) => {
        if (e.target.closest('[data-toggle-passed]')) {
            state.showPassed = !state.showPassed;
            renderResults();
            return;
        }
        onResultClick(e);
    });

    els.advisories.addEventListener('click', (e) => {
        const card = e.target.closest('[data-adv-index]');
        if (card) openAdvisory(state.announcements[Number(card.dataset.advIndex)]);
    });
}

function onResultClick(e) {
    const card = e.target.closest('[data-trip-id]');
    if (card) openTripDetail(card.dataset.tripId);
}

function switchDirection(routeCode, { keepTerminals }) {
    const route = state.routes.find((r) => r.route_code === routeCode);
    if (!route) return;
    state.routeCode = routeCode;
    const codes = route.stops.map((s) => s.code);
    if (!keepTerminals || codes.indexOf(state.dest) <= codes.indexOf(state.board)) {
        state.board = codes[0];
        state.dest = codes[codes.length - 1];
    }
    onSelectionChanged();
}

function onSelectionChanged() {
    persistSelection();
    renderAll();
}

/* ------------------------------------------------------------------------
 * Rendering
 * ---------------------------------------------------------------------- */

function renderAll() {
    renderFinder();
    renderResults();
    renderMap();
}

function renderFinder() {
    const route = currentRoute();
    if (!route) return;

    els.direction.innerHTML = state.routes.map((r) => `
        <button type="button" data-route="${escapeHtml(r.route_code)}" class="${r.route_code === route.route_code ? 'active' : ''}" aria-pressed="${r.route_code === route.route_code}">
            ${escapeHtml(r.stops[0].name)} <i class="bi bi-arrow-right"></i> ${escapeHtml(r.stops[r.stops.length - 1].name)}
        </button>`).join('');

    const codes = route.stops.map((s) => s.code);
    const bIdx = codes.indexOf(state.board);
    els.board.innerHTML = route.stops.slice(0, -1).map((s) =>
        `<option value="${escapeHtml(s.code)}" ${s.code === state.board ? 'selected' : ''}>${escapeHtml(s.name)}</option>`).join('');
    els.dest.innerHTML = route.stops.slice(bIdx + 1).map((s) =>
        `<option value="${escapeHtml(s.code)}" ${s.code === state.dest ? 'selected' : ''}>${escapeHtml(s.name)}</option>`).join('');
}

function journeysForSelection() {
    const route = currentRoute();
    if (!route) return [];
    return state.trips
        .filter((t) => t.route_code === route.route_code)
        .map((t) => ({ trip: withPlate(t), j: deriveJourney(t, state.board, state.dest) }))
        .filter((x) => x.j !== null);
}

function withPlate(t) {
    return t.plate_number ? t : { ...t, plate_number: state.plates.get(t.trip_id) || null };
}

function sortTime(x) {
    const v = x.j.departAt.time || x.trip.scheduled_departure;
    return parseTimestamp(v)?.getTime() || 0;
}

function renderResults() {
    const route = currentRoute();
    if (!route) return;
    const boardName = route.stops.find((s) => s.code === state.board)?.name || '';
    const destName = route.stops.find((s) => s.code === state.dest)?.name || '';

    const all = journeysForSelection();
    const upcoming = all.filter((x) => !x.j.passed && x.j.statusKey !== 'cancelled').sort((a, b) => sortTime(a) - sortTime(b));
    const cancelled = all.filter((x) => x.j.statusKey === 'cancelled').sort((a, b) => sortTime(a) - sortTime(b));
    const passed = all.filter((x) => x.j.passed).sort((a, b) => sortTime(b) - sortTime(a));

    els.resultsTitle.textContent = `Buses from ${boardName} to ${destName}`;
    els.resultsCount.textContent = upcoming.length ? `${upcoming.length} upcoming` : '';

    if (upcoming.length === 0 && cancelled.length === 0) {
        const anyToday = state.trips.some((t) => t.route_code === route.route_code);
        els.results.innerHTML = `<div class="rt-card">${emptyState(anyToday
            ? { icon: 'bi-moon-stars', title: `No more buses from ${boardName} today`, text: `All of today's ${route.stops[0].name} → ${route.stops[route.stops.length - 1].name} trips have already left ${boardName}. Check back tomorrow or see the buses that already passed below.` }
            : { icon: 'bi-calendar-x', title: 'No trips scheduled yet', text: `There are no ${route.stops[0].name} → ${route.stops[route.stops.length - 1].name} trips on today's schedule. Check the advisories above for service changes.` })}</div>`;
    } else {
        els.results.innerHTML = [...upcoming, ...cancelled].map((x) => renderBusCard(x, boardName, destName)).join('');
    }

    if (passed.length) {
        els.passed.innerHTML = `
            <button type="button" class="rt-collapse-toggle" data-toggle-passed aria-expanded="${state.showPassed}">
                <i class="bi bi-chevron-${state.showPassed ? 'up' : 'down'}"></i>
                ${passed.length} bus${passed.length === 1 ? '' : 'es'} already left ${escapeHtml(boardName)} today
            </button>
            ${state.showPassed ? `<div class="rt-results mt-2">${passed.map((x) => renderBusCard(x, boardName, destName, true)).join('')}</div>` : ''}`;
    } else {
        els.passed.innerHTML = '';
    }
}

function renderBusCard({ trip, j }, boardName, destName, muted = false) {
    const cancelled = j.statusKey === 'cancelled';
    const departTime = j.departAt.time ? formatTime(j.departAt.time) : null;
    const arriveTime = j.arriveAt.time ? formatTime(j.arriveAt.time) : null;
    const dur = durationLabel(j.departAt.time, j.arriveAt.time);
    const departCaption = j.overdueDeparture && j.departAt.kind === 'scheduled'
        ? `Was due to leave ${boardName}`
        : {
            actual: `Left ${boardName}`,
            scheduled: `Departs ${boardName}`,
            arrived: `At ${boardName} since`,
            estimated: j.departAt.overdue ? `Expected at ${boardName} · overdue` : `Expected at ${boardName}`,
            planned: `Planned at ${boardName}`,
            unknown: `${boardName}`,
        }[j.departAt.kind];
    const arriveCaption = {
        actual: `Arrived ${destName}`,
        estimated: j.arriveAt.overdue ? `Est. arrival ${destName} · overdue` : `Est. arrival ${destName}`,
        planned: `Planned at ${destName}`,
        scheduled: `Expected at ${destName}`,
        unknown: `${destName}`,
    }[j.arriveAt.kind];
    const reportLine = j.overdueDeparture
        ? `No departure reported yet from ${lastKnownPosition(trip).stop?.terminal_name || 'origin'}`
        : null;
    const pos = lastKnownPosition(trip);
    const report = describeLastReport(trip);
    const ago = trip.latest_recorded_at && pos.kind !== 'not_started' ? formatRelative(trip.latest_recorded_at) : '';

    return `
        <button type="button" class="rt-bus-card${state.openTripId === trip.trip_id ? ' is-selected' : ''}${muted || cancelled ? ' is-muted' : ''}" data-trip-id="${escapeHtml(trip.trip_id)}" aria-label="Bus ${escapeHtml(trip.bus_number)}, ${escapeHtml(j.statusKey)}. View trip details">
            <div class="rt-bus-card-top">
                ${busIdentity(trip.bus_number, trip.plate_number, { busType: trip.bus_type })}
                ${passengerBadge(j.statusKey)}
            </div>
            ${cancelled ? `
                <div class="rt-notice is-danger mt-3"><i class="bi bi-x-octagon"></i><div>This trip has been cancelled. Tap for details.</div></div>
            ` : `
                <div class="rt-bus-card-times">
                    <div>
                        <div class="rt-bus-card-time${departTime ? '' : ' is-tbd'}">${departTime ? escapeHtml(departTime) : 'Time not available'}</div>
                        <div class="rt-bus-card-place">${escapeHtml(departCaption)}</div>
                    </div>
                    <div class="rt-bus-card-arrow"><i class="bi bi-arrow-right"></i>${dur ? `<small>${escapeHtml(dur)}</small>` : ''}</div>
                    <div class="text-end">
                        <div class="rt-bus-card-time${arriveTime ? '' : ' is-tbd'}">${arriveTime ? escapeHtml(arriveTime) : 'ETA not available'}</div>
                        <div class="rt-bus-card-place">${escapeHtml(arriveCaption)}</div>
                    </div>
                </div>
                ${renderProgressBar(trip, { boardCode: state.board, destCode: state.dest })}
            `}
            <div class="rt-bus-card-loc">
                <i class="bi ${reportLine ? 'bi-hourglass-split text-warning' : pos.kind === 'not_started' ? 'bi-clock' : 'bi-geo-alt'}"></i>
                <span class="rt-truncate">${escapeHtml(reportLine || report)}${j.delayed && !cancelled ? ' · <span class="text-warning fw-semibold">running late</span>' : ''}</span>
                ${ago ? `<span class="rt-ago">${escapeHtml(ago)}</span>` : ''}
            </div>
        </button>`;
}

function renderMap() {
    const route = currentRoute();
    if (!map || !route) return;
    map.setCorridor(route.stops);
    map.highlightRange(state.board, state.dest);
    map.setTrips(state.trips.filter((t) => t.route_code === route.route_code));
    map.select(state.openTripId);
}

function renderUpdatedLabel() {
    if (!lastUpdatedAt) return;
    els.lastRefreshed.innerHTML = `<i class="bi bi-arrow-repeat me-1"></i>Updated ${escapeHtml(formatTime(lastUpdatedAt.toISOString()))}`;
}

/* ------------------------------------------------------------------------
 * Advisories
 * ---------------------------------------------------------------------- */

const ADVISORY_PRIORITY = { cancelled_trip: 0, delayed_trip: 1, service_advisory: 2, route_change: 3, schedule_change: 4, general_announcement: 5 };

function renderAdvisories() {
    const items = [...state.announcements].sort((a, b) => (ADVISORY_PRIORITY[a.category] ?? 9) - (ADVISORY_PRIORITY[b.category] ?? 9));
    state.announcements = items;
    if (items.length === 0) {
        els.advisories.innerHTML = '<div class="rt-all-clear"><i class="bi bi-check-circle-fill"></i>No service advisories right now. Buses are running on their regular schedule.</div>';
        return;
    }
    els.advisories.innerHTML = items.map((a, i) => {
        const meta = categoryMeta(a.category);
        const toneClass = meta.tone === 'danger' ? ' is-critical' : meta.tone === 'warning' ? ' is-warning' : '';
        return `
            <button type="button" class="rt-advisory${toneClass}" data-adv-index="${i}">
                <span class="rt-advisory-icon cat-${escapeHtml(a.category)}"><i class="bi ${meta.icon}"></i></span>
                <span class="rt-min-0 d-block">
                    <span class="rt-advisory-cat d-block cat-${escapeHtml(a.category)}" style="background:none">${escapeHtml(meta.label)}</span>
                    <span class="rt-advisory-title d-block">${escapeHtml(a.title)}</span>
                    <span class="rt-advisory-text">${escapeHtml(a.content)}</span>
                    <span class="rt-advisory-time d-block">${escapeHtml(formatRelative(a.published_at))}${a.route_code ? ` · ${escapeHtml(a.route_code.replace('-', ' → '))}` : ''}</span>
                </span>
            </button>`;
    }).join('');
}

function openAdvisory(a) {
    if (!a) return;
    const meta = categoryMeta(a.category);
    document.getElementById('adv-cat').textContent = meta.label;
    document.getElementById('adv-title').textContent = a.title;
    document.getElementById('adv-body').innerHTML = `
        <p style="white-space: pre-line" class="mb-3">${escapeHtml(a.content)}</p>
        <dl class="rt-kv">
            <dt>Posted</dt><dd>${escapeHtml(formatDateTime(a.published_at))}</dd>
            ${a.expires_at ? `<dt>Valid until</dt><dd>${escapeHtml(formatDateTime(a.expires_at))}</dd>` : ''}
            ${a.route_code ? `<dt>Applies to</dt><dd>${escapeHtml(a.route_code.replace('-', ' → '))}</dd>` : '<dt>Applies to</dt><dd>All routes</dd>'}
            ${a.trip_code ? `<dt>Trip</dt><dd>${escapeHtml(a.trip_code)}</dd>` : ''}
        </dl>`;
    advisoryModal.show();
}

/* ------------------------------------------------------------------------
 * Trip detail sheet
 * ---------------------------------------------------------------------- */

function placeDetailCanvas() {
    const mobile = window.matchMedia('(max-width: 767.98px)').matches;
    els.detail.classList.toggle('offcanvas-end', !mobile);
    els.detail.classList.toggle('rt-drawer', !mobile);
    els.detail.classList.toggle('offcanvas-bottom', mobile);
    els.detail.classList.toggle('rt-sheet', mobile);
}

async function openTripDetail(tripId) {
    state.openTripId = tripId;
    map?.select(tripId);
    map?.focusTrip(tripId);
    renderResults();

    const known = state.trips.find((t) => t.trip_id === tripId);
    els.detailTitle.textContent = known ? `Bus ${known.bus_number}` : 'Trip details';
    els.detailSub.textContent = known ? known.route_name : '';
    els.detailBody.innerHTML = `<div class="rt-loading"><span class="spinner-border spinner-border-sm"></span>Loading journey…</div>`;
    if (!els.detail.classList.contains('show')) {
        placeDetailCanvas();
        detailCanvas.show();
    }
    await refreshOpenTripDetail();
}

async function refreshOpenTripDetail() {
    const tripId = state.openTripId;
    if (!tripId) return;
    try {
        const res = await apiRequest(`/public/trips/${encodeURIComponent(tripId)}`);
        if (state.openTripId !== tripId) return;
        const trip = res.data;
        if (trip.plate_number) state.plates.set(trip.trip_id, trip.plate_number);
        renderDetail(withPlate(trip));
    } catch (err) {
        els.detailBody.innerHTML = `<div class="rt-notice is-danger"><i class="bi bi-exclamation-octagon"></i><div>${escapeHtml(formatErrorDetails(err))}</div></div>`;
    }
}

function renderDetail(trip) {
    const sameRoute = trip.route_code === state.routeCode;
    const j = sameRoute ? deriveJourney(trip, state.board, state.dest) : null;
    const stops = Array.isArray(trip.eta_snapshot) ? trip.eta_snapshot : [];
    const origin = stops[0];
    const final = stops[stops.length - 1];

    els.detailTitle.innerHTML = `${busIdentity(trip.bus_number, trip.plate_number)}`;
    els.detailSub.textContent = `${trip.route_name} · ${trip.bus_type === 'ac' ? 'Aircon' : 'Non-aircon'} bus`;

    const pos = lastKnownPosition(trip);
    const tiles = [];
    if (j) {
        tiles.push(tile(`From ${j.board.terminal_name}`, j.departAt.time ? formatTime(j.departAt.time) : '—', {
            actual: 'Actual departure', scheduled: j.overdueDeparture ? 'Scheduled · departure not yet reported' : 'Scheduled departure', arrived: 'Bus is at the terminal', estimated: j.departAt.overdue ? 'Estimated · overdue' : 'Estimated arrival here', planned: 'Planned · waiting for departure report', unknown: 'Not available',
        }[j.departAt.kind]));
        tiles.push(tile(`To ${j.dest.terminal_name}`, j.arriveAt.time ? formatTime(j.arriveAt.time) : '—', {
            actual: 'Actual arrival', estimated: j.arriveAt.overdue ? 'Estimated · overdue' : 'Estimated arrival', planned: 'Planned · waiting for departure report', scheduled: 'Expected arrival', unknown: 'ETA not available',
        }[j.arriveAt.kind]));
    } else {
        tiles.push(tile(`Departs ${origin?.terminal_name || ''}`, formatTime(trip.scheduled_departure), 'Scheduled'));
        tiles.push(tile(`Arrives ${final?.terminal_name || ''}`, trip.expected_arrival ? formatTime(trip.expected_arrival) : '—', trip.expected_arrival ? 'Expected' : 'ETA not available'));
    }
    tiles.push(`<div class="rt-detail-tile is-wide">
        <div class="lbl">Last reported location</div>
        <div class="fw-semibold d-flex align-items-center gap-2 mt-1"><i class="bi ${pos.kind === 'not_started' ? 'bi-clock' : 'bi-geo-alt-fill'} text-primary"></i>${escapeHtml(describeLastReport(trip))}</div>
        <div class="sub mt-1">${trip.latest_recorded_at && pos.kind !== 'not_started'
            ? `Reported by the terminal timekeeper ${escapeHtml(formatRelative(trip.latest_recorded_at))}${trip.is_delayed_submission ? ' (logged late)' : ''}`
            : `Scheduled to leave ${escapeHtml(origin?.terminal_name || '')} at ${escapeHtml(formatTime(trip.scheduled_departure))}`}</div>
    </div>`);

    const delays = (trip.active_delays || []).map((d) => `
        <div class="rt-notice is-warning mb-2"><i class="bi bi-exclamation-triangle-fill"></i><div>
            <strong>Delay reported${d.terminal_name ? ` at ${escapeHtml(d.terminal_name)}` : ''}${d.estimated_delay_minutes ? ` · about ${escapeHtml(d.estimated_delay_minutes)} min` : ''}</strong>
            <div>${escapeHtml(d.reason)}</div>
        </div></div>`).join('');
    const cancel = trip.trip_status === 'cancelled'
        ? `<div class="rt-notice is-danger mb-2"><i class="bi bi-x-octagon-fill"></i><div><strong>This trip is cancelled.</strong>${trip.cancellation_reason ? `<div>${escapeHtml(trip.cancellation_reason)}</div>` : ''}</div></div>`
        : '';

    const related = (trip.announcements || []).length
        ? `<hr class="rt-divider"><h3 class="rt-section-title"><i class="bi bi-megaphone"></i>Related advisories</h3>
           ${trip.announcements.map((a) => `<div class="rt-notice is-info mb-2"><i class="bi ${categoryMeta(a.category).icon}"></i><div><strong>${escapeHtml(a.title)}</strong><div>${escapeHtml(a.content)}</div></div></div>`).join('')}`
        : '';

    els.detailBody.innerHTML = `
        <div class="d-flex align-items-center gap-2 flex-wrap mb-3">
            ${j ? passengerBadge(j.statusKey) : renderStatusBadge(trip.trip_status)}
            <span class="small text-muted">Trip ${escapeHtml(trip.trip_code)}</span>
        </div>
        ${cancel}${delays}
        <div class="rt-detail-hero">${tiles.join('')}</div>
        <div class="d-flex align-items-center justify-content-between mb-2">
            <h3 class="rt-section-title mb-0"><i class="bi bi-signpost-split"></i>Journey</h3>
            <button type="button" class="btn btn-ghost btn-sm d-lg-none" data-show-map><i class="bi bi-map"></i>Show on map</button>
        </div>
        ${renderJourneyTimeline(stops, {
            boardCode: j ? state.board : null,
            destCode: j ? state.dest : null,
            tripStatus: trip.trip_status,
            latestSeq: trip.latest_sequence_order,
            latestEvent: trip.latest_event_type,
            scheduledDeparture: trip.scheduled_departure,
        })}
        <p class="small text-muted mt-3 mb-0"><i class="bi bi-info-circle me-1"></i>Times marked “estimated” are calculated from the last checkpoint report and the configured travel time between terminals. They update automatically.</p>
        ${related}`;

    els.detailBody.querySelector('[data-show-map]')?.addEventListener('click', () => {
        detailCanvas.hide();
        document.getElementById('corridor-map').scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
}

function tile(label, value, sub) {
    return `<div class="rt-detail-tile"><div class="lbl">${escapeHtml(label)}</div><div class="val">${escapeHtml(value)}</div><div class="sub">${escapeHtml(sub || '')}</div></div>`;
}

/* ------------------------------------------------------------------------
 * Realtime: merge public_tracking_feed rows directly into the UI
 * ---------------------------------------------------------------------- */

function handleRealtimeUpdate(payload) {
    const eventType = payload?.eventType;
    if (eventType === 'DELETE') {
        const id = payload?.old?.trip_id;
        if (id) state.trips = state.trips.filter((t) => t.trip_id !== id);
        renderResults();
        renderMap();
        return;
    }

    const row = payload?.new;
    if (!row || !row.trip_id) {
        loadTrips().then(renderAll);
        return;
    }

    const idx = state.trips.findIndex((t) => t.trip_id === row.trip_id);
    if (row.operating_date === state.operatingDate) {
        const merged = { ...row, plate_number: state.plates.get(row.trip_id) || row.plate_number || null };
        if (idx >= 0) state.trips[idx] = merged;
        else state.trips.push(merged);
        if (!merged.plate_number) {
            // New trip: fetch its public record once to learn the plate number
            apiRequest(`/public/trips/${encodeURIComponent(row.trip_id)}`).then((res) => {
                if (res.data?.plate_number) {
                    state.plates.set(row.trip_id, res.data.plate_number);
                    renderResults();
                }
            }).catch(() => {});
        }
    } else if (idx >= 0) {
        state.trips.splice(idx, 1);
    }

    lastUpdatedAt = new Date();
    renderUpdatedLabel();
    renderResults();
    renderMap();
    if (state.openTripId === row.trip_id) refreshOpenTripDetail();
}
