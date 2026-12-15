/**
 * Public passenger tracker.
 * No authentication. Reads /public/* endpoints and merges Supabase Realtime rows
 * from public.public_tracking_feed directly into the view.
 *
 * Flow: choose direction → boarding terminal → destination terminal → see today's
 * buses that serve that journey, their last reported terminal and ETAs.
 */

import {
    apiRequest,
    escapeHtml,
    formatCategoryLabel,
    formatDuration,
    formatErrorDetails,
    formatLongDate,
    formatRelative,
    formatShortDate,
    formatTime,
    minutesBetween,
    renderBusTypeBadge,
    renderPlate,
    renderStatusBadge,
    showToast,
    todayLocalDate,
} from './api.js';
import { subscribeToPublicTrackingFeed } from './realtime.js';
import { bindLegend, createCorridorMap, legendHtml } from './corridor-map.js';
import { emptyState } from './ui.js';
import { fareBetween, hasFare, peso } from './fares.js';
import {
    arrivalEstimate,
    checkpointGaps,
    busStatus,
    trackPosition,
    describeLastReport,
    originLateMinutes,
    hasPassedStop,
    lastReport,
    legStates,
    passengerStatus,
    snapshotOf,
    timeAtStop,
} from './tracking-model.js';

const STORE_KEY = 'routify.finder.v1';

const state = {
    operatingDate: todayLocalDate(),
    routes: [],
    trips: [],
    plates: new Map(),
    routeCode: null,
    boardCode: null,
    destCode: null,
    selectedTripId: null,
    openTripId: null,
    showDeparted: false,
    showAllAdvisories: false,
    announcements: [],
    lastUpdated: null,
};

const els = {
    today: document.getElementById('today-label'),
    annSection: document.getElementById('announcements-section'),
    annList: document.getElementById('announcements-list'),
    board: document.getElementById('board-select'),
    dest: document.getElementById('dest-select'),
    swap: document.getElementById('btn-swap'),
    refresh: document.getElementById('btn-refresh'),
    updated: document.getElementById('last-refreshed-label'),
    resultsTitle: document.getElementById('results-title'),
    resultsCount: document.getElementById('results-count'),
    results: document.getElementById('results'),
    more: document.getElementById('results-more'),
    drawerEl: document.getElementById('trip-drawer'),
    drawerTitle: document.getElementById('trip-drawer-title'),
    drawerSub: document.getElementById('trip-drawer-sub'),
    drawerBody: document.getElementById('trip-drawer-body'),
    fareStrip: document.getElementById('fare-strip'),
    fareModal: document.getElementById('fare-modal'),
    fareFrom: document.getElementById('fare-from'),
    fareRows: document.getElementById('fare-rows'),
};

let map = null;
let drawer = null;

document.addEventListener('DOMContentLoaded', async () => {
    els.today.textContent = formatLongDate(state.operatingDate);
    drawer = new window.bootstrap.Offcanvas(els.drawerEl);
    els.drawerEl.addEventListener('hidden.bs.offcanvas', () => { state.openTripId = null; });

    document.getElementById('map-legend-slot').innerHTML = legendHtml({ compact: true });
    bindLegend(document.querySelector('.rt-tracker-map'));
    map = createCorridorMap(document.getElementById('route-map'), {
        onSelectBus: (tripId) => openTrip(tripId),
        groupAtTerminals: true,
    });

    bindFinder();
    bindFareTable();
    await Promise.all([loadRoutes(), loadAnnouncements(), loadTrips()]);
    renderAll({ fitMap: true });

    await subscribeToPublicTrackingFeed({ onChange: handleRealtimeUpdate });

    // Keep "x min ago" fresh, roll over at midnight, and re-sync as a safety net.
    setInterval(() => {
        if (todayLocalDate() !== state.operatingDate) {
            state.operatingDate = todayLocalDate();
            els.today.textContent = formatLongDate(state.operatingDate);
            loadTrips().then(() => renderAll());
            return;
        }
        renderResults();
        renderUpdated();
    }, 30000);
    setInterval(() => { loadTrips().then(() => renderAll()); loadAnnouncements(); }, 120000);
});

/* --------------------------------------------------------------------------
   Data
   -------------------------------------------------------------------------- */
async function loadRoutes() {
    try {
        const res = await apiRequest('/public/routes');
        state.routes = (res.data || []).filter((r) => Array.isArray(r.stops) && r.stops.length > 1);
    } catch (err) {
        state.routes = [];
        showToast(formatErrorDetails(err), 'danger');
    }
    restoreSelection();
    renderStopSelects();
}

async function loadTrips() {
    try {
        const res = await apiRequest(`/public/trips?operating_date=${encodeURIComponent(state.operatingDate)}&per_page=100`);
        state.trips = res.data || [];
        state.trips.forEach((t) => { if (t.plate_number) state.plates.set(t.trip_id, t.plate_number); });
        state.lastUpdated = new Date();
    } catch (err) {
        showToast(formatErrorDetails(err), 'danger');
    }
}

async function loadAnnouncements() {
    try {
        const res = await apiRequest('/public/announcements?per_page=20');
        state.announcements = res.data || [];
    } catch {
        state.announcements = [];
    }
    renderAnnouncements();
}

/* --------------------------------------------------------------------------
   Selection
   -------------------------------------------------------------------------- */
function currentRoute() {
    return state.routes.find((r) => r.route_code === state.routeCode) || state.routes[0] || null;
}

function stopBy(route, code) {
    return route?.stops.find((s) => s.code === code) || null;
}

function routeLabel(route) {
    if (!route) return '';
    return `${route.stops[0].name} → ${route.stops[route.stops.length - 1].name}`;
}

function restoreSelection() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{}'); } catch { saved = {}; }
    const route = state.routes.find((r) => r.route_code === saved.routeCode) || state.routes[0];
    state.routeCode = route?.route_code || null;
    if (!route) return;
    const board = stopBy(route, saved.boardCode);
    const dest = stopBy(route, saved.destCode);
    state.boardCode = board && board.sequence_order < route.stops.length ? board.code : route.stops[0].code;
    const boardSeq = stopBy(route, state.boardCode).sequence_order;
    state.destCode = dest && dest.sequence_order > boardSeq ? dest.code : route.stops[route.stops.length - 1].code;
}

function persistSelection() {
    try {
        localStorage.setItem(STORE_KEY, JSON.stringify({ routeCode: state.routeCode, boardCode: state.boardCode, destCode: state.destCode }));
    } catch { /* storage unavailable */ }
}

function bindFinder() {
    els.board.addEventListener('change', () => {
        const route = currentRoute();
        state.boardCode = els.board.value;
        const boardSeq = stopBy(route, state.boardCode).sequence_order;
        if (stopBy(route, state.destCode).sequence_order <= boardSeq) {
            state.destCode = route.stops[boardSeq].code; // next stop after boarding
        }
        onSelectionChanged(false);
    });

    els.dest.addEventListener('change', () => {
        state.destCode = els.dest.value;
        onSelectionChanged(false);
    });

    els.swap.addEventListener('click', () => {
        const other = state.routes.find((r) => r.route_code !== state.routeCode);
        if (!other) return;
        const oldBoard = state.boardCode;
        state.routeCode = other.route_code;
        state.boardCode = state.destCode;
        state.destCode = oldBoard;
        if (!stopBy(other, state.boardCode) || !stopBy(other, state.destCode)) {
            state.boardCode = other.stops[0].code;
            state.destCode = other.stops[other.stops.length - 1].code;
        }
        onSelectionChanged(true);
    });

    els.refresh.addEventListener('click', async () => {
        els.refresh.disabled = true;
        await Promise.all([loadTrips(), loadAnnouncements()]);
        renderAll();
        els.refresh.disabled = false;
    });
}

function onSelectionChanged(directionChanged) {
    state.selectedTripId = null;
    state.showDeparted = false;
    persistSelection();
    renderStopSelects();
    renderAll({ fitMap: directionChanged, fitTrip: !directionChanged });
}

/* --------------------------------------------------------------------------
   Rendering
   -------------------------------------------------------------------------- */
function renderAll({ fitMap = false, fitTrip = false } = {}) {
    renderFareStrip();
    renderResults();
    renderMap({ fitMap, fitTrip });
    renderUpdated();
}

function renderUpdated() {
    if (!state.lastUpdated) return;
    els.updated.innerHTML = `<i class="bi bi-arrow-repeat me-1"></i>Updated ${escapeHtml(formatTime(state.lastUpdated.toISOString()))}`;
}

function renderStopSelects() {
    const route = currentRoute();
    if (!route) {
        els.board.innerHTML = '';
        els.dest.innerHTML = '';
        return;
    }
    const boardSeq = stopBy(route, state.boardCode)?.sequence_order || 1;
    els.board.innerHTML = route.stops.slice(0, -1).map((s) => `<option value="${escapeHtml(s.code)}" ${s.code === state.boardCode ? 'selected' : ''}>${escapeHtml(s.name)}</option>`).join('');
    els.dest.innerHTML = route.stops.filter((s) => s.sequence_order > boardSeq).map((s) => `<option value="${escapeHtml(s.code)}" ${s.code === state.destCode ? 'selected' : ''}>${escapeHtml(s.name)}</option>`).join('');
}

function journeyTrips() {
    const route = currentRoute();
    if (!route) return { route: null, upcoming: [], gone: [] };
    const board = stopBy(route, state.boardCode);
    const dest = stopBy(route, state.destCode);
    const trips = state.trips.filter((t) => t.route_code === route.route_code);
    const upcoming = [];
    const gone = [];
    trips.forEach((t) => {
        if (t.trip_status !== 'cancelled' && hasPassedStop(t, board.sequence_order)) gone.push(t);
        else upcoming.push(t);
    });
    const boardTime = (t) => new Date(timeAtStop(t, board.code).time || t.scheduled_departure).getTime();
    upcoming.sort((a, b) => boardTime(a) - boardTime(b));
    gone.sort((a, b) => boardTime(b) - boardTime(a));
    return { route, board, dest, upcoming, gone };
}

function renderResults() {
    const { route, board, dest, upcoming, gone } = journeyTrips();
    if (!route) {
        els.resultsTitle.textContent = 'Buses';
        els.resultsCount.textContent = '';
        els.results.innerHTML = `<div class="rt-card">${emptyState({ icon: 'bi-signpost-split', title: 'No active routes', text: 'Routes will appear here once they are published by the operator.' })}</div>`;
        els.more.innerHTML = '';
        return;
    }

    els.resultsTitle.textContent = `Buses from ${board.name} to ${dest.name}`;
    const running = upcoming.filter((t) => t.trip_status !== 'cancelled').length;
    els.resultsCount.textContent = `${running} upcoming`;

    if (upcoming.length === 0) {
        els.results.innerHTML = `<div class="rt-card">${emptyState({
            icon: 'bi-bus-front',
            title: gone.length ? `No more buses from ${board.name} today` : 'No buses scheduled today',
            text: gone.length
                ? 'All of today\'s buses for this direction have already passed your boarding terminal.'
                : `There are no trips scheduled from ${board.name} to ${dest.name} for ${formatLongDate(state.operatingDate)}.`,
        })}</div>`;
    } else {
        // Full cards for buses on the road and the next one to leave; later buses as one-line rows.
        const onRoad = (t) => t.trip_status !== 'cancelled' && busStatus(t).label !== 'Waiting to depart';
        const next = upcoming.find((t) => t.trip_status !== 'cancelled' && !onRoad(t));
        const cards = upcoming.filter((t) => onRoad(t) || t === next);
        const later = upcoming.filter((t) => !cards.includes(t));
        els.results.innerHTML = cards.map((t) => busCard(t, board, dest, false, t === next)).join('')
            + (later.length ? `
                <div class="rt-later">
                    <div class="rt-later-head">Later today</div>
                    ${later.map((t) => busRow(t, board, dest)).join('')}
                </div>` : '');
    }

    els.more.innerHTML = gone.length === 0 ? '' : `
        <button type="button" class="rt-disclosure" id="btn-toggle-gone" aria-expanded="${state.showDeparted}">
            <i class="bi bi-chevron-right"></i>${gone.length} bus${gone.length === 1 ? '' : 'es'} already left ${escapeHtml(board.name)} today · on the road or arrived
        </button>
        <div class="rt-results mt-2" ${state.showDeparted ? '' : 'hidden'}>${gone.map((t) => busCard(t, board, dest, true)).join('')}</div>`;
    document.getElementById('btn-toggle-gone')?.addEventListener('click', () => {
        state.showDeparted = !state.showDeparted;
        renderResults();
    });
    const otherDir = state.trips.filter((t) => t.route_code !== route.route_code && t.trip_status !== 'cancelled').length;
    if (otherDir > 0) {
        els.more.insertAdjacentHTML('beforeend', `
        <button type="button" class="rt-other-dir mt-3" id="btn-other-dir">
            <i class="bi bi-arrow-left-right"></i>
            <span>${otherDir} more bus${otherDir === 1 ? '' : 'es'} going ${escapeHtml(dest.name)} → ${escapeHtml(board.name)} today</span>
            <strong>Show</strong>
        </button>`);
        document.getElementById('btn-other-dir').addEventListener('click', () => { els.swap.click(); window.scrollTo({ top: 0, behavior: 'smooth' }); });
    }
    document.querySelectorAll('[data-trip]').forEach((el) => el.addEventListener('click', () => openTrip(el.getAttribute('data-trip'))));
}

function timeLabel(kind, event, stopName, isDest) {
    if (kind === 'actual') return isDest ? `Arrived ${stopName}` : (event === 'departure' ? `Left ${stopName}` : `Arrived at ${stopName}`);
    if (kind === 'scheduled') return `Departs ${stopName}`;
    if (kind === 'estimate' || kind === 'planned') return isDest ? `Est. arrival ${stopName}` : `Expected at ${stopName}`;
    if (kind === 'passed') return `Passed ${stopName}`;
    return isDest ? `${stopName} · no estimate yet` : `${stopName} · no estimate yet`;
}

/** Always-visible status row: what the bus did last, where, when, and where it goes next. */
function statusRow(t) {
    const b = busStatus(t);
    const time = b.time ? formatTime(b.time) : '';
    const ago = b.time && ['Departed', 'Arrived'].includes(b.label) ? ` <span class="rt-subtle">(${escapeHtml(formatRelative(b.time))})</span>` : '';
    const lines = [];
    if (b.label === 'Cancelled') {
        lines.push('This trip is cancelled. Tap for details.');
    } else {
        lines.push(`<strong>${escapeHtml(b.where || '')}</strong>${time ? ` · ${escapeHtml(b.timeLabel)} ${escapeHtml(time)}${ago}` : ''}`);
    }
    const next = b.next ? `<i class="bi bi-arrow-right-short"></i>Next: <strong>${escapeHtml(b.next)}</strong>${b.nextTime ? ` ~${escapeHtml(formatTime(b.nextTime))}` : ''}` : '';
    const stop = b.total && b.stop ? `Stop ${b.stop} of ${b.total}` : '';
    const late = originLateMinutes(t);
    return `
        <div class="rt-bus-status is-${b.tone}">
            <span class="rt-bus-status-pill"><i class="bi ${b.icon}"></i>${escapeHtml(b.label)}${b.delayed && b.label !== 'Cancelled' ? ' · Delayed' : ''}</span>
            <div class="rt-bus-status-main">${lines.join('')}</div>
            ${next || stop || late ? `<div class="rt-bus-status-sub">${[next, stop ? escapeHtml(stop) : '', late && b.label !== 'Waiting to depart' ? `<span class="rt-late">Left ${escapeHtml(formatDuration(late))} late</span>` : ''].filter(Boolean).join('<span class="rt-dot-sep">·</span>')}</div>` : ''}
        </div>`;
}

/** Stop-to-stop line with a bus marker at its live position (moves as check-ins arrive). */
function liveTrack(t, legs) {
    const snap = snapshotOf(t);
    const b = busStatus(t);
    const pos = trackPosition(t);
    const moving = b.label === 'Departed';
    return `
        <div class="rt-track${moving ? ' is-moving' : ''}" aria-hidden="true">
            <div class="rt-legs">${legs.map((c) => `<span class="${c}"></span>`).join('')}</div>
            ${b.label === 'Cancelled' ? '' : `<span class="rt-track-bus is-${b.tone}" style="left:${pos.toFixed(1)}%"><i class="bi bi-bus-front-fill"></i></span>`}
        </div>
        <div class="rt-track-ends"><span>${escapeHtml(snap[0]?.terminal_name || '')}</span><span>${escapeHtml(snap[snap.length - 1]?.terminal_name || '')}</span></div>`;
}

/** One-line row for a bus that leaves later: time, bus, type, arrival, fare. */
function busRow(t, board, dest) {
    const atBoard = timeAtStop(t, board.code);
    const atDest = dest.sequence_order === snapshotOf(t).length ? { ...arrivalEstimate(t) } : timeAtStop(t, dest.code);
    const fare = fareBetween(board.code, dest.code, t.bus_type);
    const isCancelled = t.trip_status === 'cancelled';
    const type = t.bus_type === 'ac' ? 'Aircon' : 'Non-aircon';
    return `
        <button type="button" class="rt-bus-row${isCancelled ? ' is-cancelled' : ''}${state.selectedTripId === t.trip_id ? ' is-selected' : ''}" data-trip="${escapeHtml(t.trip_id)}" aria-label="Bus ${escapeHtml(t.bus_number)} leaves ${escapeHtml(board.name)} ${atBoard.time ? escapeHtml(formatTime(atBoard.time)) : ''}. Open trip details">
            <span class="rt-bus-row-time">${atBoard.time ? escapeHtml(formatTime(atBoard.time)) : '—'}</span>
            <span class="rt-bus-row-main">
                <strong>Bus ${escapeHtml(t.bus_number)}</strong>${isCancelled ? ' <span class="rt-badge is-danger">Cancelled</span>' : ''}${isLastTrip(t) && !isCancelled ? ' <span class="rt-row-last">Last trip</span>' : ''}
                <span class="rt-bus-row-sub">${escapeHtml(type)}${atDest.time && !isCancelled ? ` · arrives ${escapeHtml(formatTime(atDest.time))}` : ''}</span>
            </span>
            ${fare && !isCancelled ? `<span class="rt-fare-chip">${escapeHtml(peso(fare.regular))}</span>` : ''}
            <i class="bi bi-chevron-right rt-bus-row-go" aria-hidden="true"></i>
        </button>`;
}

/** Each bus runs one round trip a day: leg 2 (the trip back) is its last trip. */
const isLastTrip = (t) => Number(t.shift_leg) === 2;
const shiftEnded = (t) => isLastTrip(t) && t.trip_status === 'completed';
function shiftTag(t) {
    if (t.trip_status === 'cancelled') return '';
    if (shiftEnded(t)) return '<span class="rt-shift-tag is-ended"><i class="bi bi-moon-stars"></i>Ended trips for the day</span>';
    return isLastTrip(t)
        ? '<span class="rt-shift-tag is-last" title="This bus\'s trip back. Its shift ends when it arrives."><i class="bi bi-arrow-return-left"></i>Last trip today</span>'
        : '<span class="rt-shift-tag" title="First half of this bus\'s round trip."><i class="bi bi-1-circle"></i>1st trip</span>';
}

/** Drawer note on where this trip sits in the bus's one round trip for the day. */
function shiftNote(t) {
    if (t.trip_status === 'cancelled') return '';
    const snap = snapshotOf(t);
    const start = snap[0]?.terminal_name || '';
    const end = snap[snap.length - 1]?.terminal_name || '';
    if (shiftEnded(t)) {
        return `<div class="rt-callout is-done mb-2"><i class="bi bi-moon-stars"></i><div><strong>Ended trips for the day.</strong><div>Bus ${escapeHtml(t.bus_number)} finished its round trip back at ${escapeHtml(end)} and won't run again today.</div></div></div>`;
    }
    return isLastTrip(t)
        ? `<div class="rt-callout mb-2"><i class="bi bi-arrow-return-left"></i><div><strong>Last trip today.</strong><div>This is the bus's trip back. Its shift ends when it reaches ${escapeHtml(end)}.</div></div></div>`
        : `<div class="rt-callout mb-2"><i class="bi bi-arrow-left-right"></i><div><strong>1st of 2 trips today.</strong><div>After ${escapeHtml(end)}, this bus makes one trip back to ${escapeHtml(start)}, then ends for the day.</div></div></div>`;
}

/** "Leaves in 25 min" for the next bus, when it is due within two hours. */
function leavesIn(iso) {
    if (!iso) return '';
    const mins = Math.round((new Date(iso).getTime() - Date.now()) / 60000);
    if (mins > 120) return '';
    if (mins <= 0) return 'Boarding now';
    return `Leaves in ${formatDuration(mins)}`;
}

function busCard(t, board, dest, compact = false, isNext = false) {
    const plate = t.plate_number || state.plates.get(t.trip_id);
    const st = passengerStatus(t, board.sequence_order);
    const atBoard = timeAtStop(t, board.code);
    const atDest = dest.sequence_order === snapshotOf(t).length ? { ...arrivalEstimate(t) } : timeAtStop(t, dest.code);
    const dur = atBoard.time && atDest.time ? minutesBetween(atBoard.time, atDest.time) : null;
    const legs = legStates(t, [board.sequence_order, dest.sequence_order]);
    const isCancelled = t.trip_status === 'cancelled';
    const fare = fareBetween(board.code, dest.code, t.bus_type);
    // A bus still at its first terminal: the times row already says when it leaves.
    const waiting = !isCancelled && busStatus(t).label === 'Waiting to depart';

    return `
        <button type="button" class="rt-bus-card${isCancelled ? ' is-cancelled' : ''}${state.selectedTripId === t.trip_id ? ' is-selected' : ''}" data-trip="${escapeHtml(t.trip_id)}" aria-label="Bus ${escapeHtml(t.bus_number)}, ${escapeHtml(st)}. Open trip details">
            <div class="rt-bus-card-top">
                <span class="rt-bus-no">Bus ${escapeHtml(t.bus_number)}</span>
                ${renderPlate(plate)}
                ${renderBusTypeBadge(t.bus_type)}
                ${fare ? `<span class="rt-fare-chip" title="Estimated fare ${escapeHtml(board.name)} to ${escapeHtml(dest.name)}">${escapeHtml(peso(fare.regular))}</span>` : ''}
            </div>
            ${shiftTag(t)}
            ${waiting
                ? `<div class="rt-next-pill"><i class="bi bi-clock"></i>${isNext ? 'Next bus' : 'Waiting to depart'}${leavesIn(atBoard.time) ? ` · ${escapeHtml(leavesIn(atBoard.time))}` : ''}</div>`
                : statusRow(t)}
            ${compact ? '' : `
            <div class="rt-bus-times">
                <div>
                    <div class="rt-bus-time">${atBoard.time ? escapeHtml(formatTime(atBoard.time)) : '—'}</div>
                    <div class="rt-bus-time-lbl">${escapeHtml(timeLabel(atBoard.kind, atBoard.event, board.name, false))}</div>
                </div>
                <div class="rt-bus-dur">${dur !== null && dur > 0 ? `<i class="bi bi-arrow-right"></i>${escapeHtml(formatDuration(dur))}` : '<i class="bi bi-arrow-right"></i>'}</div>
                <div class="text-end">
                    <div class="rt-bus-time">${atDest.time ? escapeHtml(formatTime(atDest.time)) : '—'}</div>
                    <div class="rt-bus-time-lbl">${escapeHtml(timeLabel(atDest.kind, atDest.event, dest.name, true))}</div>
                </div>
            </div>`}
            ${liveTrack(t, legs)}
            <div class="rt-bus-more"><span>Full details &amp; timeline</span><i class="bi bi-chevron-right"></i></div>
        </button>`;
}

function renderMap({ fitMap = false, fitTrip = false } = {}) {
    if (!map?.available) return;
    const route = currentRoute();
    if (!route) return;
    map.setStops(route.stops, { fit: fitMap });
    map.highlightStops(state.boardCode, state.destCode, { fit: fitTrip });
    const rows = state.trips
        .filter((t) => t.route_code === route.route_code && t.trip_status !== 'cancelled')
        .map((t) => ({ ...t, plate_number: t.plate_number || state.plates.get(t.trip_id) }));
    map.setBuses(rows, { selected: state.selectedTripId });
}

/* --------------------------------------------------------------------------
   Advisories
   -------------------------------------------------------------------------- */
const CATEGORY_META = {
    cancelled_trip:       { tone: 'danger',  icon: 'bi-slash-circle',     label: 'Service interruption', rank: 0 },
    delayed_trip:         { tone: 'warning', icon: 'bi-hourglass-split',  label: 'Service delay',        rank: 1 },
    service_advisory:     { tone: 'warning', icon: 'bi-info-circle',      label: 'Travel advisory',      rank: 2 },
    route_change:         { tone: 'brand',   icon: 'bi-signpost-2',       label: 'Route update',         rank: 3 },
    schedule_change:      { tone: 'success', icon: 'bi-calendar-week',    label: 'Schedule change',      rank: 4 },
    general_announcement: { tone: '',        icon: 'bi-megaphone',        label: 'Announcement',         rank: 5 },
};

function routeCodeLabel(code) {
    const r = state.routes.find((x) => x.route_code === code);
    return r ? routeLabel(r) : code;
}

function renderAnnouncements() {
    const items = [...state.announcements].sort((a, b) =>
        (CATEGORY_META[a.category]?.rank ?? 9) - (CATEGORY_META[b.category]?.rank ?? 9)
        || new Date(b.published_at) - new Date(a.published_at));
    if (items.length === 0) {
        els.annSection.hidden = true;
        return;
    }
    els.annSection.hidden = false;
    const visible = state.showAllAdvisories ? items : items.slice(0, 3);
    els.annList.innerHTML = visible.map((a) => {
        const m = CATEGORY_META[a.category] || { tone: '', icon: 'bi-megaphone', label: formatCategoryLabel(a.category) };
        return `
            <article class="rt-advisory${m.tone ? ` is-${m.tone}` : ''}">
                <div class="rt-advisory-ico"><i class="bi ${m.icon}"></i></div>
                <div class="min-w-0">
                    <div class="rt-advisory-cat">${escapeHtml(m.label)}</div>
                    <h3>${escapeHtml(a.title)}</h3>
                    <p>${escapeHtml(a.content)}</p>
                    <div class="rt-advisory-meta">
                        <span>${escapeHtml(formatRelative(a.published_at))}</span>
                        ${a.route_code ? `<span>${escapeHtml(routeCodeLabel(a.route_code))}</span>` : ''}
                        ${a.trip_code ? `<span>Trip ${escapeHtml(a.trip_code)}</span>` : ''}
                        ${a.expires_at ? `<span>Until ${escapeHtml(formatShortDate(a.expires_at))}</span>` : ''}
                        ${String(a.content || '').length > 140 ? '<button type="button" class="rt-advisory-more" data-expand>Read more</button>' : ''}
                    </div>
                </div>
            </article>`;
    }).join('') + (items.length > 3 ? `
        <div class="d-flex align-items-center">
            <button type="button" class="btn btn-secondary btn-sm" id="btn-all-advisories">
                ${state.showAllAdvisories ? 'Show fewer advisories' : `Show all ${items.length} advisories`}
            </button>
        </div>` : '');

    els.annList.querySelectorAll('[data-expand]').forEach((b) => b.addEventListener('click', () => {
        const card = b.closest('.rt-advisory');
        const open = card.classList.toggle('is-expanded');
        b.textContent = open ? 'Show less' : 'Read more';
    }));
    document.getElementById('btn-all-advisories')?.addEventListener('click', () => {
        state.showAllAdvisories = !state.showAllAdvisories;
        renderAnnouncements();
    });
}

/* --------------------------------------------------------------------------
   Trip drawer
   -------------------------------------------------------------------------- */
function openTrip(tripId) {
    state.selectedTripId = tripId;
    state.openTripId = tripId;
    document.querySelectorAll('.rt-bus-card').forEach((c) => c.classList.toggle('is-selected', c.getAttribute('data-trip') === tripId));
    map?.selectBus(tripId, { pan: false });
    const cached = state.trips.find((t) => t.trip_id === tripId);
    els.drawerTitle.textContent = cached ? `Bus ${cached.bus_number}` : 'Trip details';
    els.drawerSub.textContent = '';
    els.drawerBody.innerHTML = '<div class="d-flex flex-column gap-3"><span class="rt-skel" style="height:70px"></span><span class="rt-skel" style="height:60px"></span><span class="rt-skel" style="height:260px"></span></div>';
    drawer.show();
    refreshOpenTrip();
}

async function refreshOpenTrip() {
    const tripId = state.openTripId;
    if (!tripId) return;
    try {
        const res = await apiRequest(`/public/trips/${encodeURIComponent(tripId)}`);
        if (state.openTripId !== tripId) return;
        renderDrawer(res.data);
    } catch (err) {
        els.drawerBody.innerHTML = emptyState({ icon: 'bi-cloud-slash', title: 'Could not load this trip', text: formatErrorDetails(err) });
    }
}

function renderDrawer(trip) {
    const route = state.routes.find((r) => r.route_code === trip.route_code) || currentRoute();
    const inJourney = route?.route_code === state.routeCode;
    const board = inJourney ? stopBy(route, state.boardCode) : route?.stops[0];
    const dest = inJourney ? stopBy(route, state.destCode) : route?.stops[route.stops.length - 1];
    const plate = trip.plate_number || state.plates.get(trip.trip_id);
    const st = passengerStatus(trip, board?.sequence_order);
    const snap = snapshotOf(trip);
    const r = lastReport(trip);
    const gaps = checkpointGaps(trip);

    els.drawerTitle.innerHTML = `Bus ${escapeHtml(trip.bus_number)} ${renderPlate(plate)}`;
    els.drawerSub.textContent = `${route ? routeLabel(route) : trip.route_name} · ${trip.bus_type === 'ac' ? 'Aircon' : 'Non-aircon'} bus`;

    const atBoard = board ? timeAtStop(trip, board.code) : { time: null };
    const atDest = dest && dest.sequence_order === snap.length ? arrivalEstimate(trip) : (dest ? timeAtStop(trip, dest.code) : { time: null });

    const delays = (trip.active_delays || []).map((d) => `
        <div class="rt-callout is-warning mb-2">
            <i class="bi bi-hourglass-split"></i>
            <div><strong>Delay reported${d.terminal_name ? ` at ${escapeHtml(d.terminal_name)}` : ''}${d.estimated_delay_minutes ? ` · about ${escapeHtml(d.estimated_delay_minutes)} min` : ''}</strong><div>${escapeHtml(d.reason)}</div><div class="rt-xs mt-1 opacity-75">Reported ${escapeHtml(formatRelative(d.reported_at))}</div></div>
        </div>`).join('');

    const cancel = trip.trip_status === 'cancelled' ? `
        <div class="rt-callout is-danger mb-2">
            <i class="bi bi-x-octagon"></i>
            <div><strong>This trip is cancelled.</strong>${trip.cancellation_reason ? `<div>${escapeHtml(trip.cancellation_reason)}</div>` : ''}<div class="rt-xs mt-1">Please take the next available bus.</div></div>
        </div>` : '';

    const lastBox = (() => {
        if (r.phase === 'cancelled') return '';
        let main = describeLastReport(trip, formatTime);
        let sub = '';
        if (r.phase === 'not_departed') sub = `Scheduled to leave ${escapeHtml(snap[0]?.terminal_name || '')} at ${escapeHtml(formatTime(trip.scheduled_departure))}`;
        else if (r.eventTime) sub = `Reported ${escapeHtml(formatRelative(r.eventTime))} by the terminal timekeeper`;
        return `
            <div class="rt-leg-box is-wide">
                <div class="lbl">Last reported location</div>
                <div class="fw-bold rt-ink mt-1 d-flex align-items-center gap-2"><i class="bi ${r.phase === 'not_departed' ? 'bi-clock' : 'bi-geo-alt-fill'} rt-muted"></i>${escapeHtml(main)}</div>
                ${sub ? `<div class="sub mt-1">${sub}</div>` : ''}
            </div>`;
    })();

    const timeline = snap.map((s, i) => {
        const isLast = i === snap.length - 1;
        const isBoard = board && s.terminal_code === board.code;
        const isAlight = dest && s.terminal_code === dest.code;
        const outside = board && dest && (s.sequence_order < board.sequence_order || s.sequence_order > dest.sequence_order);
        const done = !!(s.actual_arrival || s.actual_departure) || trip.trip_status === 'completed';
        const current = !done ? false : s.sequence_order === r.seq && !['finished', 'cancelled'].includes(r.phase);
        const gap = s.status === 'skipped';
        const cls = ['rt-tl-item', done && !current ? 'is-done' : '', current ? 'is-current' : '', current && trip.trip_status === 'delayed' ? 'is-delayed' : '', gap ? 'is-gap' : '', outside ? 'is-out' : ''].filter(Boolean).join(' ');
        const metaParts = [];
        if (s.actual_arrival) metaParts.push(`<span><i class="bi bi-box-arrow-in-right"></i>Arrived ${escapeHtml(formatTime(s.actual_arrival))}</span>`);
        if (s.actual_departure) metaParts.push(`<span><i class="bi bi-box-arrow-right"></i>Bus left at ${escapeHtml(formatTime(s.actual_departure))}</span>`);
        if (i === 0 && s.actual_departure && originLateMinutes(trip)) metaParts.push(`<span class="text-warning"><i class="bi bi-clock-history"></i>${escapeHtml(formatDuration(originLateMinutes(trip)))} late (scheduled ${escapeHtml(formatTime(trip.scheduled_departure))})</span>`);
        if (gap) metaParts.push('<span class="text-warning"><i class="bi bi-dash-circle"></i>Passed without a check-in</span>');
        let time = '';
        let sub = '';
        let est = false;
        if (s.actual_departure) { time = formatTime(s.actual_departure); sub = 'left'; }
        else if (s.actual_arrival) { time = formatTime(s.actual_arrival); sub = 'arrived'; }
        else if (s.estimated_arrival && trip.trip_status !== 'cancelled') { time = formatTime(s.estimated_arrival); sub = i === 0 && !r.seq ? 'scheduled' : 'estimated'; est = true; }
        else if (!gap && trip.trip_status !== 'cancelled' && trip.trip_status !== 'completed') { time = '—'; sub = 'no estimate'; }
        return `
            <li class="${cls}">
                <span class="rt-tl-node${i === 0 || isLast ? ' is-end' : ''}"></span>
                <div class="min-w-0">
                    <div class="rt-tl-name">${escapeHtml(s.terminal_name)}${isBoard ? '<span class="rt-tl-flag">Board</span>' : ''}${isAlight ? '<span class="rt-tl-flag">Alight</span>' : ''}</div>
                    ${metaParts.length ? `<div class="rt-tl-meta">${metaParts.join('')}</div>` : ''}
                </div>
                <div class="rt-tl-time${est ? ' is-est' : ''}">${escapeHtml(time)}${sub ? `<small>${escapeHtml(sub)}</small>` : ''}</div>
            </li>`;
    }).join('');

    const related = (trip.announcements || []).length ? `
        <div class="rt-drawer-section">
            <div class="rt-drawer-section-title"><span><i class="bi bi-megaphone"></i>Related advisories</span></div>
            <div class="d-flex flex-column gap-2">${trip.announcements.map((a) => `
                <div class="rt-panel"><div class="fw-semibold rt-ink">${escapeHtml(a.title)}</div><div class="rt-small rt-muted mt-1">${escapeHtml(a.content)}</div></div>`).join('')}
            </div>
        </div>` : '';

    els.drawerBody.innerHTML = `
        <div class="d-flex align-items-center flex-wrap gap-2 mb-3">
            ${renderStatusBadge(st, 'public')}
            <span class="rt-code">Trip ${escapeHtml(trip.trip_code)}</span>
        </div>
        ${cancel}${shiftNote(trip)}${delays}
        <div class="rt-leg-boxes">
            ${board ? `<div class="rt-leg-box">
                <div class="lbl">From ${escapeHtml(board.name)}</div>
                <div class="val">${atBoard.time ? escapeHtml(formatTime(atBoard.time)) : '—'}</div>
                <div class="sub">${escapeHtml(atBoard.kind === 'actual' ? (atBoard.event === 'departure' ? 'Departed here' : 'Arrived here') : atBoard.kind === 'scheduled' ? 'Scheduled departure' : atBoard.kind ? 'Estimated arrival here' : 'No estimate yet')}</div>
            </div>` : ''}
            ${dest ? `<div class="rt-leg-box">
                <div class="lbl">To ${escapeHtml(dest.name)}</div>
                <div class="val">${atDest.time ? escapeHtml(formatTime(atDest.time)) : '—'}</div>
                <div class="sub">${escapeHtml(atDest.kind === 'actual' ? 'Arrived' : atDest.kind ? 'Estimated arrival' : 'No estimate yet')}</div>
            </div>` : ''}
            ${lastBox}
            ${drawerFare(trip, board, dest)}
        </div>
        <div class="rt-drawer-section">
            <div class="rt-drawer-section-title">
                <span><i class="bi bi-signpost-2"></i>Journey</span>
                ${map?.available ? '<button type="button" class="btn btn-ghost btn-sm" id="btn-show-on-map"><i class="bi bi-map"></i>Show on map</button>' : ''}
            </div>
            ${gaps.length ? `<div class="rt-callout mb-3"><i class="bi bi-info-circle"></i><div>${gaps.length} checkpoint${gaps.length === 1 ? ' was' : 's were'} passed without a check-in. The bus continued its trip.</div></div>` : ''}
            ${snap.length ? `<ol class="rt-timeline">${timeline}</ol>` : emptyState({ icon: 'bi-signpost', title: 'Journey not available', text: 'Checkpoint progress will appear once the trip is active.', compact: true })}
            <p class="rt-xs rt-subtle mt-3 mb-0">Estimated times use the operator's configured travel time between terminals, counted from the latest check-in. Where a travel time isn't configured, no estimate is shown.</p>
        </div>
        ${related}`;

    document.getElementById('btn-show-on-map')?.addEventListener('click', () => {
        drawer.hide();
        if (trip.route_code !== state.routeCode) return;
        document.querySelector('.rt-tracker-map')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        map.selectBus(trip.trip_id, { pan: true });
    });
}

/* --------------------------------------------------------------------------
   Fares
   -------------------------------------------------------------------------- */
function renderFareStrip() {
    const route = currentRoute();
    const board = route && stopBy(route, state.boardCode);
    const dest = route && stopBy(route, state.destCode);
    const ac = board && dest ? fareBetween(board.code, dest.code, 'ac') : null;
    const nonAc = board && dest ? fareBetween(board.code, dest.code, 'non_ac') : null;
    if (!ac || !nonAc) { els.fareStrip.hidden = true; return; }
    els.fareStrip.hidden = false;
    const lo = Math.min(ac.regular, nonAc.regular);
    const hi = Math.max(ac.regular, nonAc.regular);
    els.fareStrip.innerHTML = `
        <span class="rt-fare-line"><i class="bi bi-cash-coin"></i>Fare <strong>${escapeHtml(peso(lo))}${hi !== lo ? `–${escapeHtml(peso(hi))}` : ''}</strong>${ac.official ? '' : ' <span class="rt-fare-est">(estimate)</span>'}</span>
        <button type="button" class="btn btn-link btn-sm p-0" data-bs-toggle="modal" data-bs-target="#fare-modal" title="Aircon and non-aircon, regular and student · PWD · senior">All fares<i class="bi bi-chevron-right ms-1"></i></button>`;
}

function drawerFare(trip, board, dest) {
    if (!board || !dest) return '';
    const f = fareBetween(board.code, dest.code, trip.bus_type);
    if (!f) return '';
    return `
        <div class="rt-leg-box is-wide">
            <div class="lbl">Fare · ${escapeHtml(board.name)} to ${escapeHtml(dest.name)}${f.official ? '' : ' (estimate)'}</div>
            <div class="d-flex flex-wrap align-items-baseline gap-3 mt-1">
                <span class="val">${escapeHtml(peso(f.regular))}</span>
                <span class="rt-small rt-muted"><i class="bi bi-person-vcard me-1"></i>${escapeHtml(peso(f.discounted))} for students, PWDs &amp; seniors</span>
            </div>
            <div class="sub">${trip.bus_type === 'ac' ? 'Aircon' : 'Non-aircon'} bus fare</div>
        </div>`;
}

function fareStops() {
    const route = state.routes.find((r) => r.route_code === 'MATI-DAVAO') || state.routes[0];
    return (route?.stops || []).filter((s) => hasFare(s.code));
}

function renderFareTable() {
    const stops = fareStops();
    if (!stops.length) {
        els.fareFrom.innerHTML = '';
        els.fareRows.innerHTML = `<tr><td colspan="5" class="p-0">${emptyState({ compact: true, icon: 'bi-cash-coin', title: 'Fares unavailable', text: 'Terminal list could not be loaded.' })}</td></tr>`;
        return;
    }
    const preferred = els.fareFrom.value || state.boardCode;
    const from = stops.find((s) => s.code === preferred) || stops[0];
    els.fareFrom.innerHTML = stops.map((s) => `<option value="${escapeHtml(s.code)}"${s.code === from.code ? ' selected' : ''}>${escapeHtml(s.name)}</option>`).join('');
    const ordered = (() => {
        // List destinations in travel order away from the boarding terminal.
        const i = stops.findIndex((s) => s.code === from.code);
        return [...stops.slice(i + 1), ...stops.slice(0, i).reverse()];
    })();
    els.fareRows.innerHTML = ordered.map((s) => {
        const ac = fareBetween(from.code, s.code, 'ac');
        const non = fareBetween(from.code, s.code, 'non_ac');
        const mine = s.code === state.destCode && from.code === state.boardCode;
        return `
            <tr class="${mine ? 'is-mine' : ''}">
                <th scope="row">${escapeHtml(s.name)}${ac.official ? '<span class="rt-tag is-navy ms-2">Official</span>' : ''}<div class="rt-xs rt-subtle fw-normal">about ${escapeHtml(ac.km)} km</div></th>
                <td class="text-end fw-semibold">${escapeHtml(peso(ac.regular))}</td>
                <td class="text-end rt-success-text">${escapeHtml(peso(ac.discounted))}</td>
                <td class="text-end fw-semibold">${escapeHtml(peso(non.regular))}</td>
                <td class="text-end rt-success-text">${escapeHtml(peso(non.discounted))}</td>
            </tr>`;
    }).join('');
}

function bindFareTable() {
    els.fareModal.addEventListener('show.bs.modal', () => {
        els.fareFrom.value = state.boardCode && hasFare(state.boardCode) ? state.boardCode : els.fareFrom.value;
        renderFareTable();
    });
    els.fareFrom.addEventListener('change', renderFareTable);
}

/* --------------------------------------------------------------------------
   Realtime
   -------------------------------------------------------------------------- */
function handleRealtimeUpdate(payload) {
    const eventType = payload?.eventType;
    const row = payload?.new;

    if (eventType === 'DELETE') {
        const deletedId = payload?.old?.trip_id;
        if (deletedId) state.trips = state.trips.filter((t) => t.trip_id !== deletedId);
        renderAll();
        return;
    }
    if (!row || !row.trip_id) {
        loadTrips().then(() => renderAll());
        return;
    }

    const idx = state.trips.findIndex((t) => t.trip_id === row.trip_id);
    if (row.operating_date === state.operatingDate) {
        const merged = { ...row, plate_number: row.plate_number || state.plates.get(row.trip_id) || state.trips[idx]?.plate_number || null, shift_leg: row.shift_leg ?? state.trips[idx]?.shift_leg ?? 1 };
        if (idx >= 0) state.trips[idx] = merged;
        else state.trips.push(merged);
    } else if (idx >= 0) {
        state.trips.splice(idx, 1);
    }
    state.lastUpdated = new Date();
    renderAll();
    if (state.openTripId === row.trip_id) refreshOpenTrip();
}
