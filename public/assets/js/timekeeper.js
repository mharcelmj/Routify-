/**
 * Routify timekeeper console.
 * Scope is the timekeeper's single assigned terminal (enforced by the API).
 * - Bus queue for the terminal: record arrival / departure (live or logged late),
 *   report delays, request time corrections, view a trip's checkpoint timeline
 * - Delay reports (resolve) and correction requests for this terminal
 * - Supabase Realtime (public_tracking_feed) → debounced refresh
 * Authentication and account rules are unchanged: admins are redirected to the admin console.
 */

import {
    apiRequest,
    escapeHtml,
    fetchCurrentUser,
    formatDateLong,
    formatDateTime,
    formatErrorDetails,
    formatRelative,
    formatTime,
    localDateTimeInputToIso,
    logoutUser,
    minutesSince,
    parseTimestamp,
    renderStatusBadge,
    setCsrfToken,
    showToast,
    todayLocalDate,
    toLocalDateTimeInputValue,
    APP_TIME_ZONE,
} from './api.js';
import { subscribeToPublicTrackingFeed } from './realtime.js';
import { badge, confirmDialog, emptyState, fetchAll, initials, loadingState, stat, withBusy } from './ui.js';
import { renderJourneyTimeline } from './corridor.js';

let currentUser = null;
let terminal = null;
let queueTrips = [];
let feedById = new Map();
let delays = [];
let corrections = [];
let view = 'todo';
let realtimeDebounce = null;
let lastRefreshed = null;
let recordModal; let delayModal; let correctionModal; let timelineModal; let changePwModal;

const FINISHED = ['completed', 'cancelled'];

document.addEventListener('DOMContentLoaded', async () => {
    try {
        currentUser = await fetchCurrentUser();
    } catch {
        window.location.href = 'login.html';
        return;
    }
    if (currentUser.role === 'admin') { window.location.href = 'admin.html'; return; }
    if (currentUser.role !== 'timekeeper') { window.location.href = 'login.html'; return; }

    recordModal = new window.bootstrap.Modal(document.getElementById('recordEventModal'));
    delayModal = new window.bootstrap.Modal(document.getElementById('reportDelayModal'));
    correctionModal = new window.bootstrap.Modal(document.getElementById('correctionModal'));
    timelineModal = new window.bootstrap.Modal(document.getElementById('timelineModal'));
    changePwModal = new window.bootstrap.Modal(document.getElementById('changePwModal'));

    initHeader();
    bindControls();

    if (terminal) {
        await refreshAll();
        await subscribeToPublicTrackingFeed({
            onChange: () => {
                clearTimeout(realtimeDebounce);
                realtimeDebounce = setTimeout(() => refreshAll({ silent: true }), 450);
            },
        });
        // Fallback poll + relative-time refresh
        setInterval(() => refreshAll({ silent: true }), 120000);
    }
});

/* ==========================================================================
 * Header, clock & banners
 * ======================================================================== */
function initHeader() {
    document.getElementById('nav-user-name').textContent = currentUser.full_name;
    document.getElementById('user-avatar').textContent = initials(currentUser.full_name);
    document.getElementById('user-menu-header').textContent = `@${currentUser.username} · Timekeeper`;
    document.getElementById('tk-date').value = todayLocalDate();

    if (currentUser.must_change_password) document.getElementById('must-change-pw-banner').hidden = false;

    terminal = currentUser.assigned_terminal || null;
    if (!terminal) {
        document.getElementById('nav-terminal-subtitle').textContent = 'No terminal assigned';
        document.getElementById('unassigned-banner').hidden = false;
        document.getElementById('realtime-status-pill').hidden = true;
        return;
    }
    document.getElementById('tk-workspace').hidden = false;
    document.getElementById('nav-terminal-subtitle').textContent = `${terminal.name} checkpoint`;
    document.getElementById('terminal-title').textContent = terminal.name;
    document.getElementById('terminal-location').textContent = `${terminal.code} · ${terminal.location || 'Mati–Davao corridor'}`;
    document.title = `${terminal.name} · Routify Checkpoint`;
    tickClock();
    setInterval(tickClock, 15000);
}

function tickClock() {
    const now = new Date();
    document.getElementById('tk-clock').textContent = now.toLocaleTimeString('en-US', { timeZone: APP_TIME_ZONE, hour: 'numeric', minute: '2-digit' });
    document.getElementById('tk-clock-date').textContent = now.toLocaleDateString('en-US', { timeZone: APP_TIME_ZONE, weekday: 'long', month: 'long', day: 'numeric' });
    const nowEl = document.getElementById('rec-now');
    if (nowEl) nowEl.textContent = formatTime(now.toISOString());
    if (lastRefreshed) document.getElementById('tk-updated').textContent = `Updated ${formatRelative(lastRefreshed.toISOString())}`;
}

function bindControls() {
    document.getElementById('btn-logout').addEventListener('click', () => logoutUser());
    document.getElementById('btn-open-pw').addEventListener('click', () => openPasswordModal());
    document.getElementById('btn-banner-change-pw').addEventListener('click', () => openPasswordModal());

    document.getElementById('tk-date').addEventListener('change', () => refreshAll());
    document.getElementById('tk-status').addEventListener('change', () => loadQueue());
    document.getElementById('btn-tk-refresh').addEventListener('click', (e) => withBusy(e.currentTarget, () => refreshAll()));
    document.querySelectorAll('#tk-view [data-view]').forEach((b) => b.addEventListener('click', () => {
        view = b.dataset.view;
        document.querySelectorAll('#tk-view [data-view]').forEach((x) => x.classList.toggle('active', x === b));
        renderQueue();
    }));

    // Late-entry toggle
    document.getElementById('rec-is-delayed').addEventListener('change', (e) => {
        const late = e.target.checked;
        document.getElementById('rec-delayed-fields').hidden = !late;
        document.getElementById('rec-live-note').hidden = late;
        if (late && !document.getElementById('rec-event-time').value) {
            document.getElementById('rec-event-time').value = toLocalDateTimeInputValue();
        }
    });

    document.getElementById('record-event-form').addEventListener('submit', submitRecord);
    document.getElementById('report-delay-form').addEventListener('submit', submitDelay);
    document.getElementById('correction-form').addEventListener('submit', submitCorrection);
    document.getElementById('change-pw-form').addEventListener('submit', submitPassword);
}

function setFormError(id, message) {
    const el = document.getElementById(id);
    el.textContent = message || '';
    el.hidden = !message;
}

/* ==========================================================================
 * Data loading
 * ======================================================================== */
async function refreshAll({ silent = false } = {}) {
    await Promise.all([loadQueue({ silent }), loadDelays(), loadCorrectionRequests()]);
    lastRefreshed = new Date();
    tickClock();
}

async function loadQueue({ silent = false } = {}) {
    const date = document.getElementById('tk-date').value || todayLocalDate();
    const status = document.getElementById('tk-status').value;
    const params = new URLSearchParams({ operating_date: date });
    if (status) params.set('status', status);
    if (!silent && !queueTrips.length) document.getElementById('queue-list').innerHTML = loadingState('Loading buses for your terminal…');

    try {
        const [res, feed] = await Promise.all([
            apiRequest(`/tracking/queue?${params.toString()}`),
            // Public feed gives the configured ETA at this terminal (no guessing)
            fetchAll(`/public/trips?operating_date=${encodeURIComponent(date)}`).catch(() => []),
        ]);
        queueTrips = res?.data?.trips || [];
        feedById = new Map(feed.map((r) => [r.trip_id, r]));
        renderQueue();
    } catch (err) {
        document.getElementById('queue-list').innerHTML = `<div class="rt-notice is-danger"><i class="bi bi-exclamation-octagon"></i><div>${escapeHtml(formatErrorDetails(err))}</div></div>`;
    }
}

/* ==========================================================================
 * Queue
 * ======================================================================== */
function stopHere(t) {
    const row = feedById.get(t.trip_id);
    return (row?.eta_snapshot || []).find((s) => s.terminal_code === terminal.code) || null;
}

function classify(t) {
    const cp = t.checkpoint;
    const row = feedById.get(t.trip_id);
    const latestSeq = Number(row?.latest_sequence_order || 0);
    if (FINISHED.includes(t.status)) return 'done';
    if (t.recorded_departure) return 'done';
    if (cp.is_destination && t.recorded_arrival) return 'done';
    if (latestSeq > cp.sequence_order) return 'done'; // passed without a record here
    if (t.recorded_arrival) return 'here';
    return 'due';
}

/** The time this terminal cares about: departure for the origin, ETA here otherwise. */
function expectedHere(t) {
    if (t.checkpoint.is_origin) return { time: t.scheduled_departure, label: 'Scheduled departure' };
    const s = stopHere(t);
    // Before the bus has left its origin, the estimate is only the timetable plan
    const label = t.actual_departure ? 'Expected here' : 'Planned arrival';
    if (s?.estimated_arrival) return { time: s.estimated_arrival, label };
    return { time: null, label };
}

function renderStats() {
    const groups = { due: 0, here: 0, done: 0 };
    queueTrips.forEach((t) => { groups[classify(t)] += 1; });
    const activeDelays = delays.filter((d) => d.status === 'active').length;
    const next = queueTrips
        .filter((t) => classify(t) === 'due')
        .map((t) => ({ t, e: expectedHere(t) }))
        .filter((x) => x.e.time)
        .sort((a, b) => parseTimestamp(a.e.time) - parseTimestamp(b.e.time))[0];

    document.getElementById('tk-stats').innerHTML = [
        stat({ label: 'Expected', value: groups.due, icon: 'bi-hourglass', meta: next ? `Next: Bus ${escapeHtml(next.t.bus.bus_number)} · ${escapeHtml(formatTime(next.e.time))}` : 'No ETA available' }),
        stat({ label: 'At terminal now', value: groups.here, icon: 'bi-geo-alt-fill', tone: groups.here ? 'success' : '', meta: groups.here ? 'Record departure when they leave' : 'No bus waiting' }),
        stat({ label: 'Done here', value: groups.done, icon: 'bi-check2-circle', meta: 'Departed, passed or finished' }),
        stat({ label: 'Active delays', value: activeDelays, icon: 'bi-exclamation-triangle', tone: activeDelays ? 'warning' : '', meta: 'Reported at this terminal' }),
    ].join('');
    document.getElementById('badge-queue-count').textContent = String(groups.due + groups.here);
}

function renderQueue() {
    renderStats();
    const list = document.getElementById('queue-list');
    const date = document.getElementById('tk-date').value;
    const isToday = date === todayLocalDate();

    if (!queueTrips.length) {
        list.innerHTML = `<div class="rt-card">${emptyState({ icon: 'bi-bus-front', title: 'No buses for this date', text: `No trips pass through ${terminal.name}${isToday ? ' today' : ` on ${formatDateLong(date)}`} with the selected filter.` })}</div>`;
        return;
    }

    const sortKey = (t) => parseTimestamp(expectedHere(t).time || t.scheduled_departure)?.getTime() ?? 0;
    const by = (g) => queueTrips.filter((t) => classify(t) === g).sort((a, b) => sortKey(a) - sortKey(b));
    const sections = [
        ['here', 'At this terminal now', 'bi-geo-alt-fill'],
        ['due', 'Expected', 'bi-hourglass'],
    ];
    if (view === 'all') sections.push(['done', 'Done here', 'bi-check2-circle']);

    let html = sections.map(([g, label, icon]) => {
        const items = by(g);
        if (!items.length) return '';
        return `<h2 class="rt-section-title mt-2 mb-1"><i class="bi ${icon}"></i>${label} <span class="text-muted fw-normal">· ${items.length}</span></h2>${items.map(card).join('')}`;
    }).join('');

    const doneCount = by('done').length;
    if (view === 'todo') {
        if (!html) html = `<div class="rt-card">${emptyState({ icon: 'bi-check2-all', title: 'All caught up', text: 'Every bus for this date has been recorded at your terminal.', compact: true })}</div>`;
        if (doneCount) html += `<button class="btn btn-ghost btn-sm justify-self-start" data-show-all><i class="bi bi-chevron-down"></i>Show ${doneCount} bus${doneCount === 1 ? '' : 'es'} already done here</button>`;
    }
    list.innerHTML = html;

    list.querySelector('[data-show-all]')?.addEventListener('click', () => document.querySelector('#tk-view [data-view="all"]').click());
    list.querySelectorAll('[data-action]').forEach((btn) => btn.addEventListener('click', () => handleAction(btn)));
}

function positionLabel(cp) {
    if (cp.is_origin) return badge('Starts here', 'info', { icon: 'bi-flag' });
    if (cp.is_destination) return badge('Ends here', 'success', { icon: 'bi-flag-fill' });
    return badge(`Stop ${cp.sequence_order} of ${cp.max_sequence_order}`, 'outline');
}

function logChip(label, ev, tripCode) {
    if (!ev) return '';
    return `
        <span class="rt-tk-logchip">
            <i class="bi ${label === 'Arrived' ? 'bi-box-arrow-in-right text-primary' : 'bi-box-arrow-right text-success'}"></i>
            ${label} ${escapeHtml(formatTime(ev.event_time))}
            ${ev.is_delayed_submission ? '<span class="text-warning" title="Logged late">· late</span>' : ''}
            ${ev.has_been_corrected ? '<span class="text-primary">· corrected</span>' : ''}
            <button class="btn btn-ghost btn-sm" data-action="correct" data-update-id="${escapeHtml(ev.id)}" data-event-label="${escapeHtml(`${label === 'Arrived' ? 'Arrival' : 'Departure'} · ${tripCode} · recorded ${formatDateTime(ev.event_time)}`)}" data-event-time="${escapeHtml(ev.event_time)}" title="Request a correction" aria-label="Request a correction"><i class="bi bi-pencil"></i></button>
        </span>`;
}

function card(t) {
    const g = classify(t);
    const exp = expectedHere(t);
    const row = feedById.get(t.trip_id);
    const overdue = g === 'due' && exp.time && minutesSince(exp.time) > 10;
    let lastSeen = 'No reports yet';
    if (row?.latest_terminal_name) {
        const place = row.latest_terminal_name === terminal.name ? 'here' : row.latest_terminal_name;
        const what = row.latest_event_type === 'departure' ? `Left ${place}` : (place === 'here' ? 'Arrived here' : `At ${place}`);
        lastSeen = `${what}${row.latest_event_time ? ` · ${formatTime(row.latest_event_time)}` : ''}`;
    } else if (t.latest_terminal_name) {
        lastSeen = t.latest_terminal_name === terminal.name ? 'At this terminal' : t.latest_terminal_name;
    }

    const actions = [];
    if (t.allowed_actions.includes('arrival')) actions.push(`<button class="btn btn-primary btn-record" data-action="record" data-trip-id="${escapeHtml(t.trip_id)}" data-event-type="arrival"><i class="bi bi-box-arrow-in-right"></i>Record arrival</button>`);
    if (t.allowed_actions.includes('departure')) actions.push(`<button class="btn btn-success btn-record" data-action="record" data-trip-id="${escapeHtml(t.trip_id)}" data-event-type="departure"><i class="bi bi-box-arrow-right"></i>Record departure</button>`);
    const more = [];
    if (t.allowed_actions.includes('delay_report')) more.push(`<li><button class="dropdown-item" data-action="delay" data-trip-id="${escapeHtml(t.trip_id)}"><i class="bi bi-exclamation-triangle"></i>Report a delay</button></li>`);
    more.push(`<li><button class="dropdown-item" data-action="timeline" data-trip-id="${escapeHtml(t.trip_id)}"><i class="bi bi-signpost-split"></i>View trip timeline</button></li>`);

    return `
        <article class="rt-tk-card is-${g}">
            <div class="rt-tk-card-main">
                <div class="rt-tk-card-title">
                    <strong class="fs-6">Bus ${escapeHtml(t.bus.bus_number)}</strong>
                    <span class="rt-plate">${escapeHtml(t.bus.plate_number)}</span>
                    <span class="rt-type">${t.bus.bus_type === 'ac' ? 'Aircon' : 'Non-aircon'}</span>
                    ${renderStatusBadge(t.status)}
                    ${t.active_delay_count ? badge(`${t.active_delay_count} delay`, 'warning', { icon: 'bi-hourglass-split' }) : ''}
                </div>
                <div class="rt-tk-card-sub">${escapeHtml(t.route.name)} · ${escapeHtml(t.trip_code)} · ${positionLabel(t.checkpoint)}</div>
                <div class="rt-tk-facts">
                    ${g === 'due' ? `<div><span class="lbl">${escapeHtml(exp.label)}</span><span class="val ${overdue ? 'text-warning' : ''}">${exp.time ? escapeHtml(formatTime(exp.time)) : '<span class="text-muted fw-normal">No ETA configured</span>'}${overdue ? ' <span class="small fw-normal">· overdue</span>' : ''}</span></div>` : ''}
                    ${!t.checkpoint.is_origin ? `<div><span class="lbl">Left origin</span><span class="val">${t.actual_departure ? escapeHtml(formatTime(t.actual_departure)) : `<span class="text-muted fw-normal">Sched. ${escapeHtml(formatTime(t.scheduled_departure))}</span>`}</span></div>` : ''}
                    <div><span class="lbl">Last report</span><span class="val fw-semibold">${escapeHtml(lastSeen)}</span></div>
                </div>
                ${t.recorded_arrival || t.recorded_departure ? `<div class="rt-tk-logged">${logChip('Arrived', t.recorded_arrival, t.trip_code)}${logChip('Departed', t.recorded_departure, t.trip_code)}</div>` : ''}
            </div>
            <div class="rt-tk-actions">
                ${actions.join('')}
                <div class="dropdown">
                    <button class="btn btn-light btn-icon" data-bs-toggle="dropdown" aria-label="More actions for Bus ${escapeHtml(t.bus.bus_number)}"><i class="bi bi-three-dots"></i></button>
                    <ul class="dropdown-menu dropdown-menu-end">${more.join('')}</ul>
                </div>
            </div>
        </article>`;
}

function handleAction(btn) {
    const action = btn.dataset.action;
    const trip = queueTrips.find((x) => x.trip_id === btn.dataset.tripId);
    if (action === 'record' && trip) openRecord(trip, btn.dataset.eventType);
    else if (action === 'delay' && trip) openDelay(trip);
    else if (action === 'correct') openCorrection(btn.dataset.updateId, btn.dataset.eventLabel, btn.dataset.eventTime);
    else if (action === 'timeline') openTimeline(btn.dataset.tripId);
}

/* ==========================================================================
 * Record arrival / departure (with explicit confirmation)
 * ======================================================================== */
function openRecord(trip, eventType) {
    const isArr = eventType === 'arrival';
    document.getElementById('rec-trip-id').value = trip.trip_id;
    document.getElementById('rec-event-type').value = eventType;
    document.getElementById('record-modal-title').textContent = isArr ? 'Record arrival' : 'Record departure';
    document.getElementById('rec-trip-summary').innerHTML = `
        <span class="ev-icon is-${eventType}"><i class="bi ${isArr ? 'bi-box-arrow-in-right' : 'bi-box-arrow-right'}"></i></span>
        <div class="rt-min-0">
            <div class="fw-bold">Bus ${escapeHtml(trip.bus.bus_number)} <span class="rt-plate ms-1">${escapeHtml(trip.bus.plate_number)}</span></div>
            <div class="small text-muted">${isArr ? 'Arrived at' : 'Departed from'} <strong>${escapeHtml(terminal.name)}</strong> · ${escapeHtml(trip.route.name)}</div>
        </div>`;
    document.getElementById('rec-is-delayed').checked = false;
    document.getElementById('rec-delayed-fields').hidden = true;
    document.getElementById('rec-live-note').hidden = false;
    document.getElementById('rec-event-time').value = '';
    document.getElementById('rec-delay-reason').value = '';
    const submit = document.getElementById('btn-submit-record');
    submit.className = `btn ${isArr ? 'btn-primary' : 'btn-success'}`;
    submit.textContent = isArr ? 'Confirm arrival' : 'Confirm departure';
    setFormError('rec-error', '');
    tickClock();
    recordModal.show();
}

async function submitRecord(e) {
    e.preventDefault();
    const tripId = document.getElementById('rec-trip-id').value;
    const eventType = document.getElementById('rec-event-type').value;
    const late = document.getElementById('rec-is-delayed').checked;
    const body = { event_type: eventType, is_delayed_submission: late };
    if (late) {
        const when = document.getElementById('rec-event-time').value;
        const reason = document.getElementById('rec-delay-reason').value.trim();
        if (!when || reason.length < 3) { setFormError('rec-error', 'Enter when it happened and why it is being logged late.'); return; }
        body.event_time = localDateTimeInputToIso(when);
        body.delay_reason = reason;
    }
    await withBusy(document.getElementById('btn-submit-record'), async () => {
        try {
            const res = await apiRequest(`/tracking/trips/${encodeURIComponent(tripId)}/updates`, { method: 'POST', body });
            recordModal.hide();
            showToast(res.message || (eventType === 'arrival' ? 'Arrival recorded.' : 'Departure recorded.'));
            await refreshAll({ silent: true });
        } catch (err) {
            setFormError('rec-error', formatErrorDetails(err));
        }
    });
}

/* ==========================================================================
 * Delay report
 * ======================================================================== */
function openDelay(trip) {
    document.getElementById('delay-trip-id').value = trip.trip_id;
    document.getElementById('delay-trip-summary').innerHTML = `<i class="bi bi-bus-front"></i><div><strong>Bus ${escapeHtml(trip.bus.bus_number)}</strong> · ${escapeHtml(trip.trip_code)} · ${escapeHtml(trip.route.name)}</div>`;
    document.getElementById('delay-minutes').value = '';
    document.getElementById('delay-reason').value = '';
    document.getElementById('report-delay-form').classList.remove('was-validated');
    setFormError('delay-error', '');
    delayModal.show();
}

async function submitDelay(e) {
    e.preventDefault();
    const form = e.currentTarget;
    if (!form.checkValidity()) { form.classList.add('was-validated'); return; }
    const mins = document.getElementById('delay-minutes').value.trim();
    await withBusy(form.querySelector('[type=submit]'), async () => {
        try {
            await apiRequest(`/tracking/trips/${encodeURIComponent(document.getElementById('delay-trip-id').value)}/delays`, {
                method: 'POST',
                body: { estimated_delay_minutes: mins ? Number(mins) : null, reason: document.getElementById('delay-reason').value.trim() },
            });
            delayModal.hide();
            showToast('Delay reported. Passengers now see this trip as delayed.');
            await refreshAll({ silent: true });
        } catch (err) {
            setFormError('delay-error', formatErrorDetails(err));
        }
    });
}

/* ==========================================================================
 * Correction request
 * ======================================================================== */
function openCorrection(updateId, label, eventTime) {
    document.getElementById('corr-update-id').value = updateId;
    document.getElementById('corr-summary').textContent = label || '';
    document.getElementById('corr-requested-time').value = toLocalDateTimeInputValue(eventTime);
    document.getElementById('corr-reason').value = '';
    document.getElementById('correction-form').classList.remove('was-validated');
    setFormError('corr-error', '');
    correctionModal.show();
}

async function submitCorrection(e) {
    e.preventDefault();
    const form = e.currentTarget;
    if (!form.checkValidity()) { form.classList.add('was-validated'); return; }
    await withBusy(form.querySelector('[type=submit]'), async () => {
        try {
            await apiRequest(`/tracking/updates/${encodeURIComponent(document.getElementById('corr-update-id').value)}/correction-requests`, {
                method: 'POST',
                body: {
                    requested_event_time: localDateTimeInputToIso(document.getElementById('corr-requested-time').value),
                    reason: document.getElementById('corr-reason').value.trim(),
                },
            });
            correctionModal.hide();
            showToast('Correction request sent to the administrator.');
            await loadCorrectionRequests();
        } catch (err) {
            setFormError('corr-error', formatErrorDetails(err));
        }
    });
}

/* ==========================================================================
 * Timeline
 * ======================================================================== */
async function openTimeline(tripId) {
    document.getElementById('timeline-modal-title').textContent = 'Trip timeline';
    document.getElementById('timeline-modal-subtitle').textContent = '';
    document.getElementById('timeline-modal-body').innerHTML = loadingState('Loading timeline…');
    timelineModal.show();
    try {
        const res = await apiRequest(`/tracking/trips/${encodeURIComponent(tripId)}`);
        const { trip, tracking_updates: updates = [], eta_snapshot: stops = [] } = res.data;
        const latest = updates.reduce((best, u) => {
            const score = Number(u.sequence_order) * 2 + (u.event_type === 'departure' ? 1 : 0);
            return !best || score > best.score ? { score, u } : best;
        }, null)?.u;
        document.getElementById('timeline-modal-title').textContent = `Bus ${trip.bus.bus_number} · ${trip.trip_code}`;
        document.getElementById('timeline-modal-subtitle').textContent = `${trip.route.name} · departs ${formatTime(trip.scheduled_departure)}`;
        document.getElementById('timeline-modal-body').innerHTML = `
            <div class="d-flex align-items-center gap-2 mb-3">${renderStatusBadge(trip.status)}<span class="small text-muted">Your terminal is highlighted.</span></div>
            ${renderJourneyTimeline(stops, { tripStatus: trip.status, latestSeq: latest?.sequence_order || 0, latestEvent: latest?.event_type || null, scheduledDeparture: trip.scheduled_departure })}`;
        // Highlight this terminal
        const idx = stops.findIndex((s) => s.terminal_code === terminal.code);
        const li = document.querySelectorAll('#timeline-modal-body .rt-stop')[idx];
        if (li) { li.classList.add('is-highlight'); li.querySelector('.rt-stop-name').dataset.tag = 'You'; }
    } catch (err) {
        document.getElementById('timeline-modal-body').innerHTML = `<div class="rt-notice is-danger"><i class="bi bi-exclamation-octagon"></i><div>${escapeHtml(formatErrorDetails(err))}</div></div>`;
    }
}

/* ==========================================================================
 * Delay reports & correction requests
 * ======================================================================== */
async function loadDelays() {
    const box = document.getElementById('delays-list');
    try {
        const res = await apiRequest('/tracking/delays?per_page=50');
        delays = res.data || [];
    } catch (err) {
        box.innerHTML = `<div class="rt-notice is-danger m-3"><i class="bi bi-exclamation-octagon"></i><div>${escapeHtml(formatErrorDetails(err))}</div></div>`;
        return;
    }
    const active = delays.filter((d) => d.status === 'active');
    document.getElementById('badge-delays-count').textContent = String(active.length);
    if (queueTrips.length) renderStats();

    if (!delays.length) {
        box.innerHTML = emptyState({ icon: 'bi-hourglass', title: 'No delay reports', text: 'Use “Report a delay” on a bus card when a bus is held up at or near your terminal.' });
        return;
    }
    box.innerHTML = `<ul class="rt-alerts">${delays.map((d) => `
        <li class="rt-alert-item">
            <span class="rt-alert-icon is-${d.status === 'active' ? 'warning' : 'success'}"><i class="bi ${d.status === 'active' ? 'bi-hourglass-split' : 'bi-check2'}"></i></span>
            <div class="flex-grow-1 rt-min-0">
                <div class="rt-alert-title">${escapeHtml(d.trip.trip_code)}${d.estimated_delay_minutes ? ` · about ${d.estimated_delay_minutes} min` : ''} <span class="ms-1">${renderStatusBadge(d.trip.status)}</span></div>
                <div class="small">${escapeHtml(d.reason)}</div>
                <div class="rt-alert-text">Reported ${escapeHtml(formatDateTime(d.reported_at))}${d.reported_by ? ` by ${escapeHtml(d.reported_by.full_name)}` : ''}${d.resolved_at ? ` · resolved ${escapeHtml(formatRelative(d.resolved_at))}` : ''}</div>
            </div>
            ${d.status === 'active' ? `<button class="btn btn-light btn-sm" data-resolve-delay="${escapeHtml(d.id)}"><i class="bi bi-check2"></i>Resolve</button>` : badge('Resolved', 'success')}
        </li>`).join('')}</ul>`;

    box.querySelectorAll('[data-resolve-delay]').forEach((btn) => btn.addEventListener('click', async () => {
        const d = delays.find((x) => x.id === btn.dataset.resolveDelay);
        const res = await confirmDialog({
            title: 'Resolve this delay?',
            message: `Confirm that ${d?.trip.trip_code || 'the bus'} is moving normally again. Passengers will no longer see it as delayed.`,
            confirmText: 'Resolve delay',
        });
        if (!res.confirmed) return;
        try {
            await apiRequest(`/tracking/delays/${encodeURIComponent(btn.dataset.resolveDelay)}/resolve`, { method: 'POST' });
            showToast('Delay resolved.');
            await refreshAll({ silent: true });
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    }));
}

async function loadCorrectionRequests() {
    const box = document.getElementById('corrections-list');
    try {
        const res = await apiRequest('/tracking/correction-requests?per_page=50');
        corrections = res.data || [];
    } catch (err) {
        box.innerHTML = `<div class="rt-notice is-danger m-3"><i class="bi bi-exclamation-octagon"></i><div>${escapeHtml(formatErrorDetails(err))}</div></div>`;
        return;
    }
    document.getElementById('badge-corrections-count').textContent = String(corrections.filter((c) => c.status === 'pending').length);
    if (!corrections.length) {
        box.innerHTML = emptyState({ icon: 'bi-pencil-square', title: 'No correction requests', text: 'Requests you send to the administrator appear here with their outcome.' });
        return;
    }
    const tone = { pending: 'warning', approved: 'success', rejected: 'danger' };
    box.innerHTML = `<ul class="rt-alerts">${corrections.map((c) => `
        <li class="rt-alert-item">
            <span class="rt-alert-icon is-${c.status === 'pending' ? 'info' : tone[c.status]}"><i class="bi ${c.status === 'approved' ? 'bi-check2' : c.status === 'rejected' ? 'bi-x' : 'bi-pencil-square'}"></i></span>
            <div class="flex-grow-1 rt-min-0">
                <div class="rt-alert-title">${escapeHtml(c.trip.trip_code)} · ${c.event_type === 'arrival' ? 'Arrival' : 'Departure'}</div>
                <div class="small"><span class="text-decoration-line-through text-muted">${escapeHtml(formatTime(c.current_event_time))}</span> <i class="bi bi-arrow-right"></i> <strong>${escapeHtml(formatTime(c.requested_event_time))}</strong> · ${escapeHtml(c.reason)}</div>
                <div class="rt-alert-text">Sent ${escapeHtml(formatRelative(c.created_at))}${c.review_notes ? ` · Admin: “${escapeHtml(c.review_notes)}”` : ''}</div>
            </div>
            ${badge(c.status === 'pending' ? 'Pending review' : c.status === 'approved' ? 'Approved' : 'Rejected', tone[c.status] || '', { dot: true })}
        </li>`).join('')}</ul>`;
}

/* ==========================================================================
 * Password
 * ======================================================================== */
function openPasswordModal() {
    document.getElementById('change-pw-form').reset();
    setFormError('pw-error', '');
    changePwModal.show();
}

async function submitPassword(e) {
    e.preventDefault();
    const form = e.currentTarget;
    if (!form.checkValidity()) { form.classList.add('was-validated'); return; }
    if (document.getElementById('pw-new').value !== document.getElementById('pw-confirm').value) {
        setFormError('pw-error', 'The new passwords do not match.');
        return;
    }
    await withBusy(form.querySelector('[type=submit]'), async () => {
        try {
            const res = await apiRequest('/auth/change-password', {
                method: 'POST',
                body: {
                    current_password: document.getElementById('pw-current').value,
                    new_password: document.getElementById('pw-new').value,
                    confirm_password: document.getElementById('pw-confirm').value,
                },
            });
            if (res?.data?.csrf_token) setCsrfToken(res.data.csrf_token);
            form.reset();
            document.getElementById('must-change-pw-banner').hidden = true;
            changePwModal.hide();
            showToast('Password updated.');
        } catch (err) {
            setFormError('pw-error', formatErrorDetails(err));
        }
    });
}
