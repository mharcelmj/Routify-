/**
 * Timekeeper console.
 * A timekeeper works one assigned terminal (1-to-1). They log arrivals and departures,
 * report delays and ask for corrections. Nothing here changes the API contract;
 * ETAs are read from the public tracking feed (the queue does not carry them).
 */

import {
    apiRequest,
    escapeHtml,
    fetchCurrentUser,
    formatDateTime,
    formatDuration,
    formatErrorDetails,
    formatLongDate,
    formatRelative,
    formatTime,
    initials,
    localDateTimeInputToIso,
    logoutUser,
    renderBusTypeBadge,
    renderPill,
    renderPlate,
    renderStatusBadge,
    setCsrfToken,
    showToast,
    todayLocalDate,
    toLocalDateTimeInputValue,
} from './api.js';
import { subscribeToPublicTrackingFeed } from './realtime.js';
import { bindTabs, confirmDialog, emptyRow, emptyState, errorState, skeletonBlock, withBusy } from './ui.js';
import { timeAtStop } from './tracking-model.js';
import { feedIndex, fetchFeed, routeArrow, routeArrowText, statTile } from './admin-shared.js';

let currentUser = null;
let queueTrips = [];
let feedMap = new Map();
let delayItems = [];
let correctionItems = [];
let realtimeDebounce = null;
let loading = false;
const UNDO_WINDOW_MINUTES = 30; // matches TrackingService::UNDO_WINDOW_MINUTES

let recordModal, delayModal, correctionModal, timelineModal, changePwModal;

const $ = (id) => document.getElementById(id);

window.addEventListener('pageshow', (event) => {
    if (event.persisted) {
        window.location.reload();
    }
});

// Prevent tampered hashes or query strings from altering the timekeeper console URL
const resetTimekeeperUrl = () => {
    if (window.location.hash || window.location.search) {
        history.replaceState(null, document.title, window.location.pathname);
    }
};
window.addEventListener('hashchange', resetTimekeeperUrl);
resetTimekeeperUrl();

document.addEventListener('DOMContentLoaded', async () => {
    try {
        currentUser = await fetchCurrentUser();
    } catch {
        window.location.href = 'login.html';
        return;
    }

    if (currentUser.role === 'admin') {
        window.location.href = 'admin.html';
        return;
    }
    if (currentUser.role !== 'timekeeper') {
        window.location.href = 'login.html';
        return;
    }

    const M = window.bootstrap.Modal;
    recordModal = new M($('recordEventModal'));
    delayModal = new M($('reportDelayModal'));
    correctionModal = new M($('correctionModal'));
    timelineModal = new M($('timelineModal'));
    changePwModal = new M($('changePwModal'));

    initHeader();
    bindFormsAndControls();
    startClock();

    if (currentUser.assigned_terminal) {
        await refreshAll();
        await subscribeToPublicTrackingFeed({
            onChange: () => {
                clearTimeout(realtimeDebounce);
                realtimeDebounce = setTimeout(() => refreshAll({ silent: true }), 450);
            },
        });
    }
});

/* --------------------------------------------------------------------------
   Header & clock
   -------------------------------------------------------------------------- */
function initHeader() {
    $('nav-user-name').textContent = currentUser.full_name || currentUser.username;
    $('nav-user-handle').textContent = `@${currentUser.username} · Timekeeper`;
    $('user-avatar').textContent = initials(currentUser.full_name || currentUser.username);
    $('tk-date').value = todayLocalDate();

    if (currentUser.must_change_password) {
        $('must-change-pw-banner').classList.remove('d-none');
        $('must-change-pw-banner').classList.add('d-flex');
    }

    const term = currentUser.assigned_terminal;
    if (!term) {
        $('nav-terminal-subtitle').textContent = 'No terminal assigned';
        $('unassigned-banner').classList.remove('d-none');
        return;
    }

    $('nav-terminal-subtitle').textContent = `Timekeeper · ${term.name}`;
    $('terminal-header-card').classList.remove('d-none');
    $('terminal-title').textContent = `${term.name} terminal`;
    $('terminal-location').textContent = term.location || `Checkpoint ${term.code} on the Mati–Davao corridor`;
}

function nowClock() {
    return formatTime(new Date().toISOString());
}

function startClock() {
    let lockedKey = '';
    const tick = () => {
        $('tk-clock').textContent = nowClock();
        $('rec-now-time').textContent = nowClock();
        // Unlock a Departed button as soon as its 15-minute window opens.
        const key = queueTrips.filter(departureLocked).map((t) => t.trip_id).join(',');
        if (key !== lockedKey) {
            if (lockedKey) renderQueue();
            lockedKey = key;
        }
    };
    $('tk-clock-date').textContent = formatLongDate(todayLocalDate());
    tick();
    setInterval(tick, 15000);
}

function renderHeadChips() {
    const byRoute = new Map();
    queueTrips.forEach((t) => {
        if (!byRoute.has(t.route.route_code)) byRoute.set(t.route.route_code, t);
    });
    const chips = [...byRoute.values()].map((t) => {
        const cp = t.checkpoint;
        const pos = cp.is_origin ? 'first stop' : (cp.is_destination ? 'last stop' : `stop ${cp.sequence_order} of ${cp.max_sequence_order}`);
        return `<span><i class="bi bi-signpost-split me-1"></i>${escapeHtml(routeArrowText(t.route))} · ${pos}</span>`;
    });
    chips.push(`<span><i class="bi bi-person-badge me-1"></i>${escapeHtml(currentUser.full_name || currentUser.username)}</span>`);
    $('tk-head-chips').innerHTML = chips.join('');
}

/* --------------------------------------------------------------------------
   Controls & forms
   -------------------------------------------------------------------------- */
function bindFormsAndControls() {
    $('btn-logout').addEventListener('click', () => logoutUser());
    $('btn-open-pw').addEventListener('click', () => changePwModal.show());
    $('btn-banner-change-pw').addEventListener('click', () => changePwModal.show());

    $('tk-date').addEventListener('change', () => refreshAll());
    $('tk-status').addEventListener('change', () => loadQueue());
    $('btn-tk-refresh').addEventListener('click', (e) => withBusy(e.currentTarget, () => refreshAll()));

    bindTabs($('tk-tabs'));

    $('queue-list').addEventListener('click', (e) => {
        const dir = e.target.closest('[data-dir]');
        if (dir) {
            selectDirection(dir.getAttribute('data-dir'));
            if (dir.hasAttribute('data-scroll')) $('queue-list').scrollIntoView({ behavior: 'smooth', block: 'start' });
            return;
        }
        const btn = e.target.closest('[data-action]');
        if (btn) handleQueueAction(btn);
    });

    // Late (delayed) submission toggle
    $('rec-is-delayed').addEventListener('change', (e) => {
        const delayed = e.target.checked;
        $('rec-delayed-fields').classList.toggle('d-none', !delayed);
        $('rec-live-note').classList.toggle('d-none', delayed);
        if (delayed && !$('rec-event-time').value) {
            $('rec-event-time').value = toLocalDateTimeInputValue();
        }
    });

    // Record checkpoint event (confirmation dialog)
    $('record-event-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const tripId = $('rec-trip-id').value;
        const eventType = $('rec-event-type').value;
        const isDelayed = $('rec-is-delayed').checked;
        const body = { event_type: eventType, is_delayed_submission: isDelayed };

        if (isDelayed) {
            const timeVal = $('rec-event-time').value;
            const reason = $('rec-delay-reason').value.trim();
            $('rec-event-time').classList.toggle('is-invalid', !timeVal);
            $('rec-delay-reason').classList.toggle('is-invalid', reason.length < 3);
            if (!timeVal || reason.length < 3) return;
            body.event_time = localDateTimeInputToIso(timeVal);
            body.delay_reason = reason;
        }

        await withBusy($('btn-submit-record'), async () => {
            try {
                const res = await apiRequest(`/tracking/trips/${encodeURIComponent(tripId)}/updates`, { method: 'POST', body });
                recordModal.hide();
                showToast(res.message || (eventType === 'arrival' ? 'Arrival logged.' : 'Departure logged.'));
                await refreshAll({ silent: true });
                // Trip out finished here: the bus now waits in the other direction's tab.
                const done = queueTrips.find((t) => t.trip_id === tripId);
                const back = done ? tripBackOf(done) : null;
                if (back) showToast(`Bus ${back.bus.bus_number} moved to ${routeLabel(back.route)}. It can depart from there.`);
            } catch (err) {
                showToast(formatErrorDetails(err), 'danger');
            }
        });
    });

    // Report delay
    $('report-delay-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const form = e.currentTarget;
        if (!form.checkValidity()) {
            form.classList.add('was-validated');
            return;
        }
        const tripId = $('delay-trip-id').value;
        const minsRaw = $('delay-minutes').value.trim();
        const reason = $('delay-reason').value.trim();
        await withBusy(form.querySelector('[type=submit]'), async () => {
            try {
                await apiRequest(`/tracking/trips/${encodeURIComponent(tripId)}/delays`, {
                    method: 'POST',
                    body: { estimated_delay_minutes: minsRaw ? Number(minsRaw) : null, reason },
                });
                delayModal.hide();
                showToast('Delay reported. Passengers now see this trip as delayed.');
                await refreshAll({ silent: true });
            } catch (err) {
                showToast(formatErrorDetails(err), 'danger');
            }
        });
    });

    // Correction request
    $('correction-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const form = e.currentTarget;
        if (!form.checkValidity()) {
            form.classList.add('was-validated');
            return;
        }
        const updateId = $('corr-update-id').value;
        await withBusy(form.querySelector('[type=submit]'), async () => {
            try {
                await apiRequest(`/tracking/updates/${encodeURIComponent(updateId)}/correction-requests`, {
                    method: 'POST',
                    body: {
                        requested_event_time: localDateTimeInputToIso($('corr-requested-time').value),
                        reason: $('corr-reason').value.trim(),
                    },
                });
                correctionModal.hide();
                showToast('Correction request sent to the administrator.');
                await loadCorrectionRequests();
                renderStats();
            } catch (err) {
                showToast(formatErrorDetails(err), 'danger');
            }
        });
    });

    // Change password
    $('change-pw-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const form = e.currentTarget;
        if ($('pw-new').value !== $('pw-confirm').value) {
            $('pw-confirm').setCustomValidity('Passwords do not match');
        } else {
            $('pw-confirm').setCustomValidity('');
        }
        if (!form.checkValidity()) {
            form.classList.add('was-validated');
            return;
        }
        await withBusy(form.querySelector('[type=submit]'), async () => {
            try {
                const res = await apiRequest('/auth/change-password', {
                    method: 'POST',
                    body: {
                        current_password: $('pw-current').value,
                        new_password: $('pw-new').value,
                        confirm_password: $('pw-confirm').value,
                    },
                });
                if (res?.data?.csrf_token) setCsrfToken(res.data.csrf_token);
                form.reset();
                form.classList.remove('was-validated');
                $('must-change-pw-banner').classList.add('d-none');
                $('must-change-pw-banner').classList.remove('d-flex');
                changePwModal.hide();
                showToast('Password updated.');
            } catch (err) {
                showToast(formatErrorDetails(err), 'danger');
            }
        });
    });
    $('pw-confirm').addEventListener('input', () => $('pw-confirm').setCustomValidity(''));

    // Reset validation state when modals close
    ['reportDelayModal', 'correctionModal', 'recordEventModal'].forEach((id) => {
        $(id).addEventListener('hidden.bs.modal', () => {
            const form = $(id).querySelector('form');
            form.classList.remove('was-validated');
            form.querySelectorAll('.is-invalid').forEach((el) => el.classList.remove('is-invalid'));
        });
    });
}

/* --------------------------------------------------------------------------
   Data
   -------------------------------------------------------------------------- */
async function refreshAll({ silent = false } = {}) {
    if (loading) return;
    loading = true;
    try {
        await Promise.all([loadQueue({ silent }), loadDelays(), loadCorrectionRequests()]);
        renderStats();
    } finally {
        loading = false;
    }
}

async function loadQueue({ silent = false } = {}) {
    const params = new URLSearchParams();
    const dateVal = $('tk-date').value;
    const statusVal = $('tk-status').value;
    if (dateVal) params.set('operating_date', dateVal);
    if (statusVal) params.set('status', statusVal);

    if (!silent && queueTrips.length === 0) $('queue-list').innerHTML = `<div class="rt-card p-3">${skeletonBlock(4)}</div>`;

    try {
        const [res, feed] = await Promise.all([
            apiRequest(`/tracking/queue?${params.toString()}`),
            // ETAs are optional: the console still works if the feed fails.
            fetchFeed(dateVal || todayLocalDate()).catch(() => []),
        ]);
        queueTrips = res?.data?.trips || [];
        tripBackIssues = res?.data?.trip_back_issues || [];
        timeRules = res?.data?.time_rules === true;
        feedMap = feedIndex(feed);
        $('badge-queue-count').textContent = String(queueTrips.length);
        renderHeadChips();
        renderQueue();
        renderStats();
    } catch (err) {
        $('queue-list').innerHTML = `<div class="rt-card">${errorState(formatErrorDetails(err))}</div>`;
    }
}

/* --------------------------------------------------------------------------
   Queue
   -------------------------------------------------------------------------- */
function isFinished(t) {
    return t.status === 'completed' || t.status === 'cancelled';
}

/**
 * A bus shows up here only once it has been logged leaving the previous checkpoint
 * (or if it starts here, or something was already logged here).
 */
function isVisibleHere(t) {
    if (t.checkpoint.is_origin) return true;
    if (t.recorded_arrival || t.recorded_departure) return true;
    return Boolean(t.previous_checkpoint?.departed);
}

/** here | next | done */
function tripGroup(t) {
    if (isFinished(t)) return 'done';
    if (t.recorded_arrival && !t.recorded_departure && !t.checkpoint.is_destination) return 'here';
    // Trip back: the bus came in on its trip out and is waiting here to leave.
    if (t.bus_arrived_at && !t.recorded_departure && t.allowed_actions.includes('departure')) return 'here';
    if (t.allowed_actions.includes('arrival') || t.allowed_actions.includes('departure')) return 'next';
    return 'done';
}

function renderStats() {
    const visible = queueTrips.filter(isVisibleHere);
    const here = visible.filter((t) => tripGroup(t) === 'here').length;
    const next = visible.filter((t) => tripGroup(t) === 'next').length;
    const logged = queueTrips.reduce((n, t) => n + (t.recorded_arrival ? 1 : 0) + (t.recorded_departure ? 1 : 0), 0);
    const activeDelays = delayItems.filter((d) => d.status === 'active').length;
    const pendingCorr = correctionItems.filter((c) => c.status === 'pending').length;

    $('tk-stats').innerHTML = [
        statTile({ label: 'At your terminal', value: here, icon: 'bi-geo-alt-fill', tone: here ? 'success' : '', foot: here ? 'Waiting for departure' : 'No bus at the terminal' }),
        statTile({ label: 'Coming up', value: next, icon: 'bi-clock', tone: 'info', foot: 'Still to log here' }),
        statTile({ label: 'Logged today', value: logged, icon: 'bi-check2-circle', foot: 'Arrivals and departures' }),
        statTile({ label: 'Open issues', value: activeDelays + pendingCorr, icon: 'bi-exclamation-triangle', tone: activeDelays + pendingCorr ? 'warning' : '', foot: `${activeDelays} active ${activeDelays === 1 ? 'delay' : 'delays'} · ${pendingCorr} pending ${pendingCorr === 1 ? 'correction' : 'corrections'}` }),
    ].join('');
}

let tripBackIssues = [];
/** Server's TIME_RULES switch: when off, a bus can be sent off at any time. */
let timeRules = false;

/** Buses that finished their trip here but whose trip back could not be set up (with the reason). */
function tripBackIssuesNote() {
    if (!tripBackIssues.length) return '';
    return `<div class="rt-callout is-warning mb-3"><i class="bi bi-exclamation-triangle"></i><div><strong>Could not set up the trip back for ${tripBackIssues.length === 1 ? 'a bus' : `${tripBackIssues.length} buses`}.</strong> Ask the admin to check:<ul class="mb-0 mt-1">${tripBackIssues.map((m) => `<li>${escapeHtml(m)}</li>`).join('')}</ul></div></div>`;
}

/* Direction tabs: one per route through this terminal (e.g. Davao → Mati, Mati → Davao). */
let selectedRouteId = null;

function routeLabel(route) {
    return String(route?.name || route?.route_code || 'Route').replace(/\s+to\s+/i, ' → ');
}

function routesInQueue() {
    const seen = new Map();
    queueTrips.forEach((t) => { if (t.route?.id && !seen.has(t.route.id)) seen.set(t.route.id, t.route); });
    return [...seen.values()].sort((a, b) => String(a.route_code).localeCompare(String(b.route_code)));
}

function dirStorageKey() {
    return `routify.tk.dir.${currentUser?.assigned_terminal?.code || ''}`;
}

/** Keeps the chosen direction; otherwise opens the one with a bus waiting here, else the first. */
function pickDirection(routes) {
    if (selectedRouteId && routes.some((r) => r.id === selectedRouteId)) return selectedRouteId;
    const stored = localStorage.getItem(dirStorageKey());
    if (stored && routes.some((r) => r.id === stored)) return (selectedRouteId = stored);
    const busy = routes.find((r) => queueTrips.some((t) => t.route?.id === r.id && isVisibleHere(t) && tripGroup(t) === 'here'));
    return (selectedRouteId = (busy || routes[0])?.id || null);
}

function selectDirection(routeId) {
    selectedRouteId = routeId;
    localStorage.setItem(dirStorageKey(), routeId);
    renderQueue();
}

function directionTabs(routes) {
    if (routes.length < 2) return '';
    return `<div class="rt-seg is-block is-lg rt-tk-dirs mb-3" role="tablist" aria-label="Direction">${routes.map((r) => {
        const mine = queueTrips.filter((t) => t.route?.id === r.id && isVisibleHere(t));
        const open = mine.filter((t) => !isFinished(t)).length;
        const here = mine.filter((t) => tripGroup(t) === 'here').length;
        return `<button type="button" role="tab" data-dir="${escapeHtml(r.id)}" class="${r.id === selectedRouteId ? 'active' : ''}" aria-selected="${r.id === selectedRouteId}">
            <i class="bi bi-signpost-split"></i>${escapeHtml(routeLabel(r))}
            <span class="rt-count">${open}</span>${here ? `<span class="rt-tk-dir-here" title="${here} at your terminal">${here} here</span>` : ''}
        </button>`;
    }).join('')}</div>`;
}

/** The trip back of a bus whose trip ended here (it moved to the other direction). */
function tripBackOf(t) {
    if (t.status !== 'completed' || !t.checkpoint?.is_destination) return null;
    return queueTrips.find((o) => o.trip_id !== t.trip_id && o.bus?.id === t.bus?.id && o.bus_arrived_at && o.status !== 'cancelled') || null;
}

function renderQueue() {
    const root = $('queue-list');
    const allTrips = queueTrips;
    const routes = routesInQueue();
    const routeId = pickDirection(routes);
    const tabs = directionTabs(routes);
    // Everything below works on the selected direction only.
    const queueTripsAll = allTrips;
    const issues = tripBackIssuesNote() + tabs;
    const inDir = routes.length < 2 ? queueTripsAll : queueTripsAll.filter((t) => t.route?.id === routeId);
    const visible = inDir.filter(isVisibleHere);
    const hidden = inDir.filter((t) => !isVisibleHere(t) && !isFinished(t));
    const prevNames = [...new Set(hidden.map((t) => t.previous_checkpoint?.terminal_name).filter(Boolean))];
    const hiddenNote = hidden.length
        ? `<div class="rt-callout is-info"><i class="bi bi-hourglass-split"></i><div><strong>${hidden.length} more ${hidden.length === 1 ? 'bus is' : 'buses are'} on the way.</strong> ${hidden.length === 1 ? 'It appears' : 'They appear'} here once the ${escapeHtml(prevNames.join(' / ') || 'previous')} timekeeper logs ${hidden.length === 1 ? 'its' : 'their'} departure.</div></div>`
        : '';
    if (visible.length === 0 && queueTripsAll.length > 0) {
        root.innerHTML = issues + (hiddenNote || `<div class="rt-card">${emptyState({ icon: 'bi-check2-all', title: 'Nothing to log right now', text: 'No bus is heading to your terminal yet.' })}</div>`);
        return;
    }
    if (queueTripsAll.length === 0) {
        root.innerHTML = issues + `<div class="rt-card">${emptyState({
            icon: 'bi-calendar-x',
            title: 'No trips through your terminal',
            text: $('tk-status').value ? 'No trips match this status filter for the selected date.' : 'No trips are scheduled through your checkpoint for this date.',
        })}</div>`;
        return;
    }

    const groups = [
        { key: 'here', title: 'At your terminal now', icon: 'bi-geo-alt-fill', hint: 'Log the departure when the bus leaves.' },
        { key: 'next', title: 'Coming up', icon: 'bi-clock', hint: 'Soonest first, by expected time at your terminal.' },
        { key: 'done', title: 'Passed or finished', icon: 'bi-check2-all', hint: '' },
    ];

    root.innerHTML = issues + groups.map((g) => {
        let trips = visible.filter((t) => tripGroup(t) === g.key);
        if (g.key === 'next') trips = [...trips].sort((a, b) => dueKey(a) - dueKey(b));
        if (trips.length === 0) return '';
        return `
            <section class="rt-tk-group is-${g.key}">
                <div class="rt-tk-group-head">
                    <h2><i class="bi ${g.icon}"></i>${g.title} <span class="rt-count">${trips.length}</span></h2>
                    ${g.hint ? `<span class="rt-xs rt-muted">${g.hint}</span>` : ''}
                </div>
                <div class="rt-tk-list">${trips.map(renderTripCard).join('')}</div>
            </section>`;
    }).join('') + hiddenNote;
}

/** Sort key: expected time at this terminal, else scheduled departure from the origin. */
function dueKey(t) {
    const row = feedMap.get(String(t.trip_id));
    const est = row ? timeAtStop(row, currentUser.assigned_terminal?.code) : null;
    return Date.parse(est?.time || t.scheduled_departure) || 0;
}

/** The event a timekeeper may undo: the latest one at this terminal, within the undo window. */
function undoableUpdate(t) {
    const myName = currentUser.assigned_terminal?.name;
    if (isFinished(t) && t.status === 'cancelled') return null;
    if (t.latest_terminal_name && myName && t.latest_terminal_name !== myName) return null;
    const u = t.recorded_departure || t.recorded_arrival;
    if (!u) return null;
    const ageMin = (Date.now() - new Date(u.recorded_at).getTime()) / 60000;
    return ageMin <= UNDO_WINDOW_MINUTES ? u : null;
}

/** On a trip that ended here: where the bus went next (its trip back, in the other tab). */
function movedChip(t) {
    const back = tripBackOf(t);
    if (!back) return '';
    const state = back.recorded_departure ? `left ${escapeHtml(formatTime(back.recorded_departure.event_time))}` : 'ready to depart';
    return `<button type="button" class="rt-tk-moved" data-dir="${escapeHtml(back.route.id)}" data-scroll>
        <i class="bi bi-arrow-left-right"></i>Now in <strong>${escapeHtml(routeLabel(back.route))}</strong> · ${state}<i class="bi bi-chevron-right"></i></button>`;
}

function loggedChip(update, label, trip) {
    if (!update) return '';
    const canUndo = undoableUpdate(trip)?.id === update.id;
    const flags = [
        update.is_delayed_submission ? '<span class="rt-tl-flag" title="Logged late">Late</span>' : '',
        update.has_been_corrected ? '<span class="rt-tl-flag is-info" title="Time was corrected">Corrected</span>' : '',
        label === 'Departed' && minutesLate(trip, update) ? `<span class="rt-tl-flag" title="Left after the scheduled ${escapeHtml(formatTime(trip.scheduled_departure))}">${escapeHtml(formatDuration(minutesLate(trip, update)))} late</span>` : '',
    ].join('');
    return `
        <span class="rt-tk-log">
            <span class="rt-muted">${label}</span>
            <strong>${escapeHtml(formatTime(update.event_time))}</strong>
            ${flags}
            <button type="button" class="btn btn-ghost" data-action="correct" data-update-id="${escapeHtml(update.id)}"
                data-event-label="${escapeHtml(`${label} · ${trip.trip_code} · Bus ${trip.bus.bus_number}`)}"
                data-event-time="${escapeHtml(update.event_time)}" title="Request a correction" aria-label="Request a correction for this ${label.toLowerCase()}">
                <i class="bi bi-pencil"></i>
            </button>
            ${canUndo ? `<button type="button" class="btn btn-ghost is-undo" data-action="undo" data-update-id="${escapeHtml(update.id)}"
                data-event-label="${escapeHtml(`${label} · Bus ${trip.bus.bus_number} · ${trip.trip_code}`)}"
                title="Undo — logged by mistake" aria-label="Undo this ${label.toLowerCase()}">
                <i class="bi bi-arrow-counterclockwise"></i>
            </button>` : ''}
        </span>`;
}

function expectedHere(t) {
    const terminalCode = currentUser.assigned_terminal?.code;
    const row = feedMap.get(String(t.trip_id));
    if (!row || !terminalCode) return '';
    const est = timeAtStop(row, terminalCode);
    if (!est.time || est.kind === 'actual') return '';
    const label = est.kind === 'scheduled' ? 'Scheduled here' : 'Expected here';
    const rel = est.kind === 'estimate' ? ` <span class="rt-subtle">(${escapeHtml(formatRelative(est.time))})</span>` : '';
    return `<span><i class="bi bi-hourglass-split"></i>${label} <strong>${escapeHtml(formatTime(est.time))}</strong>${rel}</span>`;
}

/** A bus can be logged leaving its first terminal from 15 minutes before its scheduled time (same rule as the server). */
const EARLY_DEPARTURE_MINUTES = 15;

function earliestDeparture(t) {
    return Date.parse(t.scheduled_departure) - EARLY_DEPARTURE_MINUTES * 60000;
}

function departureLocked(t) {
    if (!timeRules) return false;
    // A trip back can leave as soon as the bus has come in on its trip out.
    if (t.bus_arrived_at) return false;
    return Boolean(t.checkpoint?.is_origin && t.allowed_actions.includes('departure') && Date.now() < earliestDeparture(t));
}

/** Minutes a bus left its first terminal after the scheduled time (null when on time or not an origin departure). */
function minutesLate(t, update) {
    if (!t.checkpoint?.is_origin || !update) return null;
    const late = Math.round((Date.parse(update.event_time) - Date.parse(t.scheduled_departure)) / 60000);
    return late >= 5 ? late : null;
}

/** One round trip per bus a day: say which leg this is, and when the bus is done for the day. */
function shiftChip(t) {
    if (t.status === 'cancelled') return '';
    if (Number(t.shift_leg) !== 2) {
        return t.checkpoint?.is_origin && t.status !== 'completed'
            ? '<div class="rt-tk-shift"><i class="bi bi-1-circle"></i>1st trip of 2 today</div>' : '';
    }
    if (t.status === 'completed') {
        return '<div class="rt-tk-shift is-ended"><i class="bi bi-moon-stars"></i><strong>Ended trips for the day</strong> · round trip done, this bus can\'t run another trip today</div>';
    }
    return '<div class="rt-tk-shift is-last"><i class="bi bi-arrow-return-left"></i><strong>Last trip today</strong> · the bus ends its shift when it arrives</div>';
}

function renderTripCard(t) {
    const group = tripGroup(t);
    const cp = t.checkpoint;
    const delayed = t.status === 'delayed' || t.active_delay_count > 0;
    const cls = ['rt-tk-card'];
    if (group === 'here') cls.push('is-here');
    if (delayed && !isFinished(t)) cls.push('is-delayed');
    if (group === 'done') cls.push('is-past');

    const position = cp.is_origin
        ? 'Origin (first stop)'
        : (cp.is_destination ? `Destination (stop ${cp.sequence_order})` : `Stop ${cp.sequence_order} of ${cp.max_sequence_order}`);

    const prev = t.previous_checkpoint;
    const last = prev?.departed && prev.departure_time && !t.recorded_arrival
        ? `<span><i class="bi bi-box-arrow-up-right"></i>Left ${escapeHtml(prev.terminal_name || 'previous stop')} at <strong>${escapeHtml(formatTime(prev.departure_time))}</strong></span>`
        : (t.latest_terminal_name
            ? `<span><i class="bi bi-broadcast"></i>Last report <strong>${escapeHtml(t.latest_terminal_name)}</strong></span>`
            : '<span><i class="bi bi-broadcast"></i>Not departed yet</span>');
    // Trip back: the bus is already here from its trip out.
    const here = t.bus_arrived_at && !t.recorded_departure
        ? `<span class="text-success"><i class="bi bi-geo-alt-fill"></i>Bus arrived here at <strong>${escapeHtml(formatTime(t.bus_arrived_at))}</strong> · can depart now</span>`
        : '';

    const big = [];
    if (t.allowed_actions.includes('arrival')) {
        big.push(`<button type="button" class="btn btn-primary btn-lg" data-action="record" data-trip-id="${escapeHtml(t.trip_id)}" data-event-type="arrival"><i class="bi bi-box-arrow-in-down-right"></i>Arrived</button>`);
    }
    if (departureLocked(t)) {
        const from = formatTime(new Date(earliestDeparture(t)).toISOString());
        big.push(`<button type="button" class="btn btn-success btn-lg" disabled title="Scheduled to leave at ${escapeHtml(formatTime(t.scheduled_departure))}"><i class="bi bi-lock"></i>Departed</button>
            <div class="rt-xs rt-muted text-center w-100">Can be logged from <strong>${escapeHtml(from)}</strong></div>`);
    } else if (t.allowed_actions.includes('departure')) {
        big.push(`<button type="button" class="btn btn-success btn-lg" data-action="record" data-trip-id="${escapeHtml(t.trip_id)}" data-event-type="departure"><i class="bi bi-box-arrow-up-right"></i>Departed</button>`);
    }
    const small = [];
    if (t.allowed_actions.includes('delay_report')) {
        small.push(`<button type="button" class="btn btn-secondary" data-action="delay" data-trip-id="${escapeHtml(t.trip_id)}"><i class="bi bi-exclamation-triangle"></i>Report delay</button>`);
    }
    small.push(`<button type="button" class="btn btn-ghost" data-action="timeline" data-trip-id="${escapeHtml(t.trip_id)}"><i class="bi bi-list-ol"></i>Timeline</button>`);

    const logged = [loggedChip(t.recorded_arrival, 'Arrived', t), loggedChip(t.recorded_departure, 'Departed', t)].join('');

    return `
        <article class="${cls.join(' ')}">
            <div class="min-w-0">
                <div class="rt-tk-card-top">
                    <span class="rt-bus-no">Bus ${escapeHtml(t.bus.bus_number)}</span>
                    ${renderPlate(t.bus.plate_number)}
                    ${renderBusTypeBadge(t.bus.bus_type)}
                    ${renderStatusBadge(t.status)}
                    ${t.active_delay_count > 0 && t.status !== 'delayed' ? renderPill(`${t.active_delay_count} delay report${t.active_delay_count > 1 ? 's' : ''}`, 'warning', 'bi-exclamation-triangle') : ''}
                </div>
                <div class="rt-tk-info">
                    <span><i class="bi bi-signpost-split"></i><strong>${routeArrow(t.route)}</strong></span>
                    <span><i class="bi bi-hash"></i>${escapeHtml(t.trip_code)}</span>
                    <span><i class="bi bi-geo"></i>${position}</span>
                </div>
                <div class="rt-tk-info">
                    <span><i class="bi bi-calendar-event"></i>Leaves origin <strong>${escapeHtml(formatTime(t.scheduled_departure))}</strong></span>
                    ${expectedHere(t)}
                    ${here || last}
                </div>
                ${logged ? `<div class="rt-tk-logged">${logged}</div>` : ''}
                ${movedChip(t)}
                ${shiftChip(t)}
            </div>
            <div class="rt-tk-side">
                ${big.length ? `<div class="rt-tk-actions">${big.join('')}</div>` : ''}
                <div class="rt-tk-actions is-secondary">${small.join('')}</div>
            </div>
        </article>`;
}

function tripSummary(trip) {
    if (!trip) return '';
    const term = currentUser.assigned_terminal;
    return `
        <div class="d-flex align-items-center flex-wrap gap-2">
            <span class="rt-fw-700 rt-ink">Bus ${escapeHtml(trip.bus.bus_number)}</span>
            ${renderPlate(trip.bus.plate_number)}
            ${renderBusTypeBadge(trip.bus.bus_type)}
        </div>
        <div class="rt-small rt-muted mt-1">${routeArrow(trip.route)} · ${escapeHtml(trip.trip_code)}</div>
        <div class="rt-small mt-1"><i class="bi bi-geo-alt-fill rt-brand-text me-1"></i>at <strong>${escapeHtml(term?.name || '')}</strong></div>`;
}

function handleQueueAction(btn) {
    const action = btn.getAttribute('data-action');
    const tripId = btn.getAttribute('data-trip-id');
    const trip = tripId ? queueTrips.find((x) => x.trip_id === tripId) : null;

    if (action === 'record') {
        const eventType = btn.getAttribute('data-event-type');
        const isArrival = eventType === 'arrival';
        $('rec-trip-id').value = tripId;
        $('rec-event-type').value = eventType;
        $('record-modal-title').textContent = isArrival ? 'Confirm arrival' : 'Confirm departure';
        $('record-modal-sub').textContent = isArrival
            ? 'The bus has pulled in at your terminal.'
            : 'The bus has left your terminal.';
        $('rec-trip-summary').innerHTML = tripSummary(trip);
        $('rec-now-time').textContent = nowClock();
        $('rec-is-delayed').checked = false;
        $('rec-delayed-fields').classList.add('d-none');
        $('rec-live-note').classList.remove('d-none');
        $('rec-event-time').value = '';
        $('rec-delay-reason').value = '';
        const submit = $('btn-submit-record');
        submit.className = `btn ${isArrival ? 'btn-primary' : 'btn-success'}`;
        submit.textContent = isArrival ? 'Confirm arrival' : 'Confirm departure';
        recordModal.show();
    } else if (action === 'delay') {
        $('delay-trip-id').value = tripId;
        $('delay-trip-summary').innerHTML = tripSummary(trip);
        $('delay-minutes').value = '';
        $('delay-reason').value = '';
        delayModal.show();
    } else if (action === 'correct') {
        const loggedAt = btn.getAttribute('data-event-time');
        $('corr-update-id').value = btn.getAttribute('data-update-id');
        $('corr-summary').innerHTML = `
            <div class="rt-fw-600 rt-ink">${escapeHtml(btn.getAttribute('data-event-label') || '')}</div>
            <div class="rt-small rt-muted mt-1">Logged at <strong>${escapeHtml(formatDateTime(loggedAt))}</strong></div>`;
        $('corr-requested-time').value = toLocalDateTimeInputValue(loggedAt);
        $('corr-reason').value = '';
        correctionModal.show();
    } else if (action === 'timeline') {
        openTimeline(tripId);
    } else if (action === 'undo') {
        undoEvent(btn.getAttribute('data-update-id'), btn.getAttribute('data-event-label'));
    }
}

async function undoEvent(updateId, label) {
    const res = await confirmDialog({
        title: 'Undo this event?',
        bodyHtml: `<div class="rt-confirm-summary mb-2"><span class="rt-fw-600 rt-ink">${escapeHtml(label || '')}</span></div>
            <p class="mb-0 rt-small rt-muted">Use this if you pressed the button by mistake. The event is removed, the bus goes back to its previous status and passengers' times update. You can undo within ${UNDO_WINDOW_MINUTES} minutes; after that, send a correction request.</p>`,
        confirmLabel: 'Undo event',
        tone: 'danger',
        input: { label: 'Why are you undoing it?', placeholder: 'e.g. Pressed Arrived for the wrong bus', required: true, minLength: 3 },
    });
    if (!res) return;
    try {
        await apiRequest(`/tracking/updates/${encodeURIComponent(updateId)}/undo`, { method: 'POST', body: { reason: res.text } });
        showToast('Event undone.');
        await refreshAll({ silent: true });
    } catch (err) {
        showToast(formatErrorDetails(err), 'danger');
    }
}

/* --------------------------------------------------------------------------
   Timeline
   -------------------------------------------------------------------------- */
const CP_STATE = {
    departed: { cls: 'is-done', label: 'Departed' },
    arrived: { cls: 'is-done', label: 'Arrived' },
    at_terminal: { cls: 'is-current', label: 'At terminal' },
    skipped: { cls: 'is-gap', label: 'No report' },
    scheduled: { cls: '', label: 'Scheduled' },
    upcoming: { cls: '', label: 'Upcoming' },
};

async function openTimeline(tripId) {
    $('timeline-modal-title').textContent = 'Trip timeline';
    $('timeline-modal-body').innerHTML = skeletonBlock(5);
    timelineModal.show();

    try {
        const res = await apiRequest(`/tracking/trips/${encodeURIComponent(tripId)}`);
        const { trip, checkpoints = [] } = res.data;
        const myTerminalId = String(currentUser.assigned_terminal?.id || '');

        $('timeline-modal-title').innerHTML = `${escapeHtml(trip.trip_code)} <span class="ms-1 align-middle">${renderStatusBadge(trip.status)}</span>`;

        const items = checkpoints.map((cp) => {
            const st = CP_STATE[cp.eta_status] || CP_STATE.upcoming;
            const mine = String(cp.terminal_id) === myTerminalId;
            const delayedTrip = trip.status === 'delayed';
            let time = '';
            if (cp.arrival || cp.departure) {
                const parts = [];
                if (cp.arrival) parts.push(`Arr ${escapeHtml(formatTime(cp.arrival.event_time))}`);
                if (cp.departure) parts.push(`Dep ${escapeHtml(formatTime(cp.departure.event_time))}`);
                time = `<div class="rt-tl-time">${parts.join('<br>')}</div>`;
            } else if (cp.estimated_arrival) {
                time = `<div class="rt-tl-time is-est">${escapeHtml(formatTime(cp.estimated_arrival))}<small>${cp.eta_status === 'scheduled' ? 'scheduled' : 'estimated'}</small></div>`;
            } else {
                time = '<div class="rt-tl-time"><span class="rt-subtle">—</span></div>';
            }
            const flags = [
                cp.arrival?.is_delayed_submission || cp.departure?.is_delayed_submission ? '<span class="rt-tl-flag">Late entry</span>' : '',
                cp.arrival?.has_been_corrected || cp.departure?.has_been_corrected ? '<span class="rt-tl-flag is-info">Corrected</span>' : '',
                mine ? '<span class="rt-tl-flag is-mine">Your terminal</span>' : '',
            ].join('');
            return `
                <li class="rt-tl-item ${st.cls}${st.cls === 'is-current' && delayedTrip ? ' is-delayed' : ''}">
                    <span class="rt-tl-node${cp.is_origin || cp.is_destination ? ' is-end' : ''}"></span>
                    <div class="min-w-0">
                        <div class="rt-tl-name">${escapeHtml(cp.terminal_name)} ${flags}</div>
                        <div class="rt-tl-meta"><span>${st.label}</span></div>
                    </div>
                    ${time}
                </li>`;
        }).join('');

        $('timeline-modal-body').innerHTML = `
            <div class="rt-confirm-summary mb-3">
                <div class="d-flex align-items-center flex-wrap gap-2">
                    <span class="rt-fw-700 rt-ink">Bus ${escapeHtml(trip.bus?.bus_number || '')}</span>
                    ${renderPlate(trip.bus?.plate_number)}
                </div>
                <div class="rt-small rt-muted mt-1">${routeArrow(trip.route)} · leaves origin ${escapeHtml(formatDateTime(trip.scheduled_departure))}</div>
            </div>
            <ol class="rt-timeline">${items}</ol>
            <p class="rt-xs rt-muted mt-3 mb-0">Estimates use the segment times set by the administrator, counted from the latest logged checkpoint.</p>`;
    } catch (err) {
        $('timeline-modal-body').innerHTML = errorState(formatErrorDetails(err));
    }
}

/* --------------------------------------------------------------------------
   Delay reports
   -------------------------------------------------------------------------- */
async function loadDelays() {
    const tbody = $('delays-tbody');
    try {
        const res = await apiRequest('/tracking/delays?per_page=50');
        delayItems = res.data || [];
        const activeCount = delayItems.filter((d) => d.status === 'active').length;
        $('badge-delays-count').textContent = String(activeCount);

        if (delayItems.length === 0) {
            tbody.innerHTML = emptyRow(6, { icon: 'bi-hourglass', title: 'No delay reports', text: 'Delays you report for trips at your terminal appear here.', compact: true });
            return;
        }

        tbody.innerHTML = delayItems.map((d) => `
            <tr>
                <td data-label="Trip"><span class="rt-fw-600 rt-ink">${escapeHtml(d.trip.trip_code)}</span><div class="mt-1">${renderStatusBadge(d.trip.status)}</div></td>
                <td data-label="Delay">${d.estimated_delay_minutes ? `<strong>+${escapeHtml(d.estimated_delay_minutes)} min</strong>` : '<span class="rt-subtle">Not given</span>'}</td>
                <td data-label="Reason" class="rt-small">${escapeHtml(d.reason)}</td>
                <td data-label="Status">${d.status === 'active' ? renderPill('Active', 'warning', 'bi-exclamation-triangle') : renderPill('Resolved', 'success', 'bi-check2')}</td>
                <td data-label="Reported" class="rt-small rt-muted">${escapeHtml(formatDateTime(d.reported_at))}</td>
                <td data-label="" class="text-end">
                    ${d.status === 'active'
                        ? `<button type="button" class="btn btn-sm btn-secondary" data-resolve-delay="${escapeHtml(d.id)}" data-trip-code="${escapeHtml(d.trip.trip_code)}"><i class="bi bi-check2"></i>Mark resolved</button>`
                        : `<span class="rt-xs rt-muted">${d.resolved_at ? escapeHtml(formatTime(d.resolved_at)) : '—'}</span>`}
                </td>
            </tr>
        `).join('');

        tbody.querySelectorAll('[data-resolve-delay]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const ok = await confirmDialog({
                    title: 'Mark delay as resolved?',
                    bodyHtml: `<p class="mb-0">Trip <strong>${escapeHtml(btn.getAttribute('data-trip-code'))}</strong> will no longer show this delay to passengers once it's resolved.</p>`,
                    confirmLabel: 'Mark resolved',
                    tone: 'success',
                });
                if (!ok) return;
                try {
                    await apiRequest(`/tracking/delays/${encodeURIComponent(btn.getAttribute('data-resolve-delay'))}/resolve`, { method: 'POST' });
                    showToast('Delay marked as resolved.');
                    await refreshAll({ silent: true });
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    } catch (err) {
        tbody.innerHTML = `<tr><td colspan="6" class="p-0">${errorState(formatErrorDetails(err))}</td></tr>`;
    }
}

/* --------------------------------------------------------------------------
   Correction requests
   -------------------------------------------------------------------------- */
async function loadCorrectionRequests() {
    const tbody = $('corrections-tbody');
    try {
        const res = await apiRequest('/tracking/correction-requests?per_page=50');
        correctionItems = res.data || [];
        const pendingCount = correctionItems.filter((c) => c.status === 'pending').length;
        $('badge-corrections-count').textContent = String(pendingCount);

        if (correctionItems.length === 0) {
            tbody.innerHTML = emptyRow(5, { icon: 'bi-pencil-square', title: 'No correction requests', text: 'Requests you send to fix a logged time appear here.', compact: true });
            return;
        }

        const pill = {
            pending: renderPill('Pending', 'warning', 'bi-hourglass-split'),
            approved: renderPill('Approved', 'success', 'bi-check2'),
            rejected: renderPill('Rejected', 'danger', 'bi-x'),
        };

        tbody.innerHTML = correctionItems.map((c) => `
            <tr>
                <td data-label="Trip"><span class="rt-fw-600 rt-ink">${escapeHtml(c.trip.trip_code)}</span><div class="rt-xs rt-muted text-capitalize">${escapeHtml(c.event_type)}</div></td>
                <td data-label="Logged time" class="rt-small">${escapeHtml(formatDateTime(c.current_event_time))}</td>
                <td data-label="Requested time" class="rt-small rt-fw-600 rt-ink">${escapeHtml(formatDateTime(c.requested_event_time))}</td>
                <td data-label="Reason" class="rt-small">${escapeHtml(c.reason)}</td>
                <td data-label="Status" class="rt-small">${pill[c.status] || escapeHtml(c.status)}${c.review_notes ? `<div class="rt-muted mt-1">${escapeHtml(c.review_notes)}</div>` : ''}</td>
            </tr>
        `).join('');
    } catch (err) {
        tbody.innerHTML = `<tr><td colspan="5" class="p-0">${errorState(formatErrorDetails(err))}</td></tr>`;
    }
}
