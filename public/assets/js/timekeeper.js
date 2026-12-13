/**
 * Timekeeper Terminal Dashboard Controller
 * Enforces strict 1-to-1 assigned terminal scope.
 */

import {
    apiRequest,
    escapeHtml,
    fetchCurrentUser,
    formatDateTime,
    formatErrorDetails,
    formatTime,
    localDateTimeInputToIso,
    logoutUser,
    renderBusTypeBadge,
    renderStatusBadge,
    setCsrfToken,
    showToast,
    todayLocalDate,
    toLocalDateTimeInputValue,
} from './api.js';
import { subscribeToPublicTrackingFeed } from './realtime.js';

let currentUser = null;
let queueTrips = [];
let realtimeDebounce = null;

let recordModal, delayModal, correctionModal, timelineModal, changePwModal;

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

    recordModal = new window.bootstrap.Modal(document.getElementById('recordEventModal'));
    delayModal = new window.bootstrap.Modal(document.getElementById('reportDelayModal'));
    correctionModal = new window.bootstrap.Modal(document.getElementById('correctionModal'));
    timelineModal = new window.bootstrap.Modal(document.getElementById('timelineModal'));
    changePwModal = new window.bootstrap.Modal(document.getElementById('changePwModal'));

    initHeader();
    bindFormsAndControls();

    if (currentUser.assigned_terminal) {
        await refreshAll();
        await subscribeToPublicTrackingFeed({
            onChange: () => {
                clearTimeout(realtimeDebounce);
                realtimeDebounce = setTimeout(() => refreshAll(), 450);
            },
        });
    }
});

function initHeader() {
    document.getElementById('nav-user-name').textContent = `${currentUser.full_name} (@${currentUser.username})`;
    document.getElementById('tk-date').value = todayLocalDate();

    if (currentUser.must_change_password) {
        document.getElementById('must-change-pw-banner').classList.remove('d-none');
    }

    const term = currentUser.assigned_terminal;
    if (!term) {
        document.getElementById('nav-terminal-subtitle').textContent = 'No terminal assigned';
        document.getElementById('unassigned-banner').classList.remove('d-none');
        document.getElementById('queue-tbody').innerHTML =
            '<tr><td colspan="6" class="text-center py-4 text-muted">Assign a terminal before logging checkpoints.</td></tr>';
        return;
    }

    document.getElementById('nav-terminal-subtitle').textContent = `${term.name} (${term.code})`;
    document.getElementById('terminal-header-card').classList.remove('d-none');
    document.getElementById('terminal-title').textContent = `${term.name} Checkpoint (${term.code})`;
    document.getElementById('terminal-location').textContent = term.location || 'Davao–Mati Official Route Checkpoint';
}

function bindFormsAndControls() {
    document.getElementById('btn-logout').addEventListener('click', () => logoutUser());
    document.getElementById('btn-open-pw').addEventListener('click', () => changePwModal.show());
    document.getElementById('btn-banner-change-pw').addEventListener('click', () => changePwModal.show());

    document.getElementById('tk-date').addEventListener('change', () => loadQueue());
    document.getElementById('tk-status').addEventListener('change', () => loadQueue());
    document.getElementById('btn-tk-refresh').addEventListener('click', () => refreshAll());

    // Delayed submission toggle
    document.getElementById('rec-is-delayed').addEventListener('change', (e) => {
        const delayed = e.target.checked;
        document.getElementById('rec-delayed-fields').classList.toggle('d-none', !delayed);
        document.getElementById('rec-live-note').classList.toggle('d-none', delayed);
        if (delayed && !document.getElementById('rec-event-time').value) {
            document.getElementById('rec-event-time').value = toLocalDateTimeInputValue();
        }
    });

    // Record checkpoint event submit
    document.getElementById('record-event-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const tripId = document.getElementById('rec-trip-id').value;
        const eventType = document.getElementById('rec-event-type').value;
        const isDelayed = document.getElementById('rec-is-delayed').checked;
        const body = {
            event_type: eventType,
            is_delayed_submission: isDelayed,
        };

        if (isDelayed) {
            body.event_time = localDateTimeInputToIso(document.getElementById('rec-event-time').value);
            body.delay_reason = document.getElementById('rec-delay-reason').value.trim();
        }

        try {
            const res = await apiRequest(`/tracking/trips/${encodeURIComponent(tripId)}/updates`, {
                method: 'POST',
                body,
            });
            recordModal.hide();
            showToast(res.message || 'Checkpoint update logged.');
            await refreshAll();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    });

    // Report delay submit
    document.getElementById('report-delay-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const tripId = document.getElementById('delay-trip-id').value;
        const minsRaw = document.getElementById('delay-minutes').value.trim();
        const reason = document.getElementById('delay-reason').value.trim();

        try {
            await apiRequest(`/tracking/trips/${encodeURIComponent(tripId)}/delays`, {
                method: 'POST',
                body: {
                    estimated_delay_minutes: minsRaw ? Number(minsRaw) : null,
                    reason,
                },
            });
            delayModal.hide();
            showToast('Delay report submitted.');
            await refreshAll();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    });

    // Correction request submit
    document.getElementById('correction-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const updateId = document.getElementById('corr-update-id').value;
        const requestedTime = localDateTimeInputToIso(document.getElementById('corr-requested-time').value);
        const reason = document.getElementById('corr-reason').value.trim();

        try {
            await apiRequest(`/tracking/updates/${encodeURIComponent(updateId)}/correction-requests`, {
                method: 'POST',
                body: {
                    requested_event_time: requestedTime,
                    reason,
                },
            });
            correctionModal.hide();
            showToast('Correction request sent to administrator.');
            await loadCorrectionRequests();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    });

    // Change password submit
    document.getElementById('change-pw-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
            const res = await apiRequest('/auth/change-password', {
                method: 'POST',
                body: {
                    current_password: document.getElementById('pw-current').value,
                    new_password: document.getElementById('pw-new').value,
                    confirm_password: document.getElementById('pw-confirm').value,
                },
            });
            if (res?.data?.csrf_token) {
                setCsrfToken(res.data.csrf_token);
            }
            document.getElementById('change-pw-form').reset();
            document.getElementById('must-change-pw-banner').classList.add('d-none');
            changePwModal.hide();
            showToast('Password updated successfully.');
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    });
}

async function refreshAll() {
    await Promise.all([loadQueue(), loadDelays(), loadCorrectionRequests()]);
}

async function loadQueue() {
    const params = new URLSearchParams();
    const dateVal = document.getElementById('tk-date').value;
    const statusVal = document.getElementById('tk-status').value;
    if (dateVal) params.set('operating_date', dateVal);
    if (statusVal) params.set('status', statusVal);

    try {
        const res = await apiRequest(`/tracking/queue?${params.toString()}`);
        queueTrips = res?.data?.trips || [];
        document.getElementById('badge-queue-count').textContent = String(queueTrips.length);
        renderQueue();
    } catch (err) {
        showToast(formatErrorDetails(err), 'danger');
    }
}

function renderQueue() {
    const tbody = document.getElementById('queue-tbody');
    if (queueTrips.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" class="text-center py-4 text-muted">No trips scheduled through this checkpoint for the selected date/filter.</td></tr>';
        return;
    }

    tbody.innerHTML = queueTrips.map((t) => {
        const cp = t.checkpoint;
        const posBadge = cp.is_origin
            ? '<span class="badge text-bg-primary">Origin #1</span>'
            : (cp.is_destination
                ? `<span class="badge text-bg-success">Destination #${cp.sequence_order}</span>`
                : `<span class="badge text-bg-light border text-dark">Stop #${cp.sequence_order} of ${cp.max_sequence_order}</span>`);

        const loggedParts = [];
        if (t.recorded_arrival) {
            loggedParts.push(`
                <div class="d-flex align-items-center gap-1 mb-1">
                    <span class="badge text-bg-light border text-primary">Arr</span>
                    <span>${escapeHtml(formatTime(t.recorded_arrival.event_time))}</span>
                    ${t.recorded_arrival.is_delayed_submission ? '<span class="badge text-bg-warning text-dark">Delayed</span>' : ''}
                    ${t.recorded_arrival.has_been_corrected ? '<span class="badge text-bg-info text-dark">Corrected</span>' : ''}
                    <button class="btn btn-link btn-sm p-0 ms-1 text-decoration-none" data-action="correct" data-update-id="${escapeHtml(t.recorded_arrival.id)}" data-event-label="Arrival on ${escapeHtml(t.trip_code)}" data-event-time="${escapeHtml(t.recorded_arrival.event_time)}" title="Request correction">
                        <i class="bi bi-pencil-square"></i>
                    </button>
                </div>
            `);
        }
        if (t.recorded_departure) {
            loggedParts.push(`
                <div class="d-flex align-items-center gap-1">
                    <span class="badge text-bg-light border text-success">Dep</span>
                    <span>${escapeHtml(formatTime(t.recorded_departure.event_time))}</span>
                    ${t.recorded_departure.is_delayed_submission ? '<span class="badge text-bg-warning text-dark">Delayed</span>' : ''}
                    ${t.recorded_departure.has_been_corrected ? '<span class="badge text-bg-info text-dark">Corrected</span>' : ''}
                    <button class="btn btn-link btn-sm p-0 ms-1 text-decoration-none" data-action="correct" data-update-id="${escapeHtml(t.recorded_departure.id)}" data-event-label="Departure on ${escapeHtml(t.trip_code)}" data-event-time="${escapeHtml(t.recorded_departure.event_time)}" title="Request correction">
                        <i class="bi bi-pencil-square"></i>
                    </button>
                </div>
            `);
        }

        const actions = [];
        if (t.allowed_actions.includes('arrival')) {
            actions.push(`<button class="btn btn-sm btn-primary" data-action="record" data-trip-id="${escapeHtml(t.trip_id)}" data-event-type="arrival"><i class="bi bi-box-arrow-in-right me-1"></i>Arrival</button>`);
        }
        if (t.allowed_actions.includes('departure')) {
            actions.push(`<button class="btn btn-sm btn-success" data-action="record" data-trip-id="${escapeHtml(t.trip_id)}" data-event-type="departure"><i class="bi bi-box-arrow-right me-1"></i>Departure</button>`);
        }
        if (t.allowed_actions.includes('delay_report')) {
            actions.push(`<button class="btn btn-sm btn-outline-warning text-dark" data-action="delay" data-trip-id="${escapeHtml(t.trip_id)}" title="Report Delay"><i class="bi bi-exclamation-triangle"></i></button>`);
        }
        actions.push(`<button class="btn btn-sm btn-outline-secondary" data-action="timeline" data-trip-id="${escapeHtml(t.trip_id)}" title="View Timeline"><i class="bi bi-list-check"></i></button>`);

        return `
            <tr>
                <td>
                    <div class="fw-bold">${escapeHtml(t.trip_code)}</div>
                    <div class="small text-muted">${escapeHtml(t.route.name)} · Sched ${escapeHtml(formatTime(t.scheduled_departure))}</div>
                </td>
                <td>
                    <div class="fw-semibold">Bus ${escapeHtml(t.bus.bus_number)}</div>
                    <div class="small">${renderBusTypeBadge(t.bus.bus_type)} <span class="text-muted">${escapeHtml(t.bus.plate_number)}</span></div>
                </td>
                <td>${posBadge}</td>
                <td>
                    <div>${renderStatusBadge(t.status)}</div>
                    <div class="small text-muted mt-1">${t.latest_terminal_name ? `Last: ${escapeHtml(t.latest_terminal_name)}` : 'Not departed yet'}</div>
                </td>
                <td class="small">${loggedParts.length > 0 ? loggedParts.join('') : '<span class="text-muted">None logged</span>'}</td>
                <td class="text-end">
                    <div class="d-inline-flex flex-wrap gap-1 justify-content-end">${actions.join('')}</div>
                </td>
            </tr>
        `;
    }).join('');

    tbody.querySelectorAll('[data-action]').forEach((btn) => {
        btn.addEventListener('click', () => handleQueueAction(btn));
    });
}

function handleQueueAction(btn) {
    const action = btn.getAttribute('data-action');
    if (action === 'record') {
        const tripId = btn.getAttribute('data-trip-id');
        const eventType = btn.getAttribute('data-event-type');
        const trip = queueTrips.find((x) => x.trip_id === tripId);
        document.getElementById('rec-trip-id').value = tripId;
        document.getElementById('rec-event-type').value = eventType;
        document.getElementById('record-modal-title').textContent =
            eventType === 'arrival' ? 'Log Checkpoint Arrival' : 'Log Checkpoint Departure';
        document.getElementById('rec-trip-summary').innerHTML = trip
            ? `<strong>${escapeHtml(trip.trip_code)}</strong> · Bus ${escapeHtml(trip.bus.bus_number)} · ${escapeHtml(trip.route.name)}`
            : '';
        document.getElementById('rec-is-delayed').checked = false;
        document.getElementById('rec-delayed-fields').classList.add('d-none');
        document.getElementById('rec-live-note').classList.remove('d-none');
        document.getElementById('rec-event-time').value = '';
        document.getElementById('rec-delay-reason').value = '';
        recordModal.show();
    } else if (action === 'delay') {
        const tripId = btn.getAttribute('data-trip-id');
        const trip = queueTrips.find((x) => x.trip_id === tripId);
        document.getElementById('delay-trip-id').value = tripId;
        document.getElementById('delay-trip-summary').innerHTML = trip
            ? `<strong>${escapeHtml(trip.trip_code)}</strong> · Bus ${escapeHtml(trip.bus.bus_number)} · ${escapeHtml(trip.route.name)}`
            : '';
        document.getElementById('delay-minutes').value = '';
        document.getElementById('delay-reason').value = '';
        delayModal.show();
    } else if (action === 'correct') {
        document.getElementById('corr-update-id').value = btn.getAttribute('data-update-id');
        document.getElementById('corr-summary').textContent = btn.getAttribute('data-event-label') || '';
        document.getElementById('corr-requested-time').value = toLocalDateTimeInputValue(btn.getAttribute('data-event-time'));
        document.getElementById('corr-reason').value = '';
        correctionModal.show();
    } else if (action === 'timeline') {
        openTimeline(btn.getAttribute('data-trip-id'));
    }
}

async function openTimeline(tripId) {
    document.getElementById('timeline-modal-title').textContent = 'Loading timeline...';
    document.getElementById('timeline-modal-body').innerHTML = '<div class="text-center py-4 text-muted">Loading...</div>';
    timelineModal.show();

    try {
        const res = await apiRequest(`/tracking/trips/${encodeURIComponent(tripId)}`);
        const data = res.data;
        const trip = data.trip;

        document.getElementById('timeline-modal-title').innerHTML =
            `${escapeHtml(trip.trip_code)} <span class="ms-2">${renderStatusBadge(trip.status)}</span>`;

        document.getElementById('timeline-modal-body').innerHTML = `
            <div class="small text-muted mb-3">
                Bus <strong>${escapeHtml(trip.bus.bus_number)}</strong> · ${escapeHtml(trip.route.name)} · Scheduled ${escapeHtml(formatDateTime(trip.scheduled_departure))}
            </div>
            <div class="checkpoint-timeline">
                ${(data.checkpoints || []).map((cp) => `
                    <div class="checkpoint-step step-${escapeHtml(cp.eta_status)}">
                        <div class="d-flex justify-content-between align-items-center">
                            <div>
                                <span class="badge text-bg-light border text-muted me-1">#${cp.sequence_order}</span>
                                <strong>${escapeHtml(cp.terminal_name)}</strong>
                            </div>
                            <span class="small text-muted text-capitalize">${escapeHtml(String(cp.eta_status).replace('_', ' '))}</span>
                        </div>
                        <div class="small text-muted mt-1 d-flex flex-wrap gap-3">
                            ${cp.arrival ? `<span>Arrived: <strong class="text-dark">${escapeHtml(formatTime(cp.arrival.event_time))}</strong></span>` : ''}
                            ${cp.departure ? `<span>Departed: <strong class="text-dark">${escapeHtml(formatTime(cp.departure.event_time))}</strong></span>` : ''}
                            ${!cp.arrival && !cp.departure && cp.estimated_arrival ? `<span>ETA: <strong>${escapeHtml(formatTime(cp.estimated_arrival))}</strong></span>` : ''}
                        </div>
                    </div>
                `).join('')}
            </div>
        `;
    } catch (err) {
        document.getElementById('timeline-modal-body').innerHTML = `<div class="alert alert-danger small">${escapeHtml(formatErrorDetails(err))}</div>`;
    }
}

async function loadDelays() {
    try {
        const res = await apiRequest('/tracking/delays?per_page=50');
        const items = res.data || [];
        const activeCount = items.filter((d) => d.status === 'active').length;
        document.getElementById('badge-delays-count').textContent = String(activeCount);

        const tbody = document.getElementById('delays-tbody');
        if (items.length === 0) {
            tbody.innerHTML = '<tr><td colspan="6" class="text-center py-4 text-muted">No delay reports recorded for this terminal.</td></tr>';
            return;
        }

        tbody.innerHTML = items.map((d) => `
            <tr>
                <td><strong>${escapeHtml(d.trip.trip_code)}</strong> <div class="mt-1">${renderStatusBadge(d.trip.status)}</div></td>
                <td>${d.estimated_delay_minutes ? `+${d.estimated_delay_minutes} min` : '—'}</td>
                <td class="small">${escapeHtml(d.reason)}</td>
                <td>${d.status === 'active' ? '<span class="badge text-bg-warning text-dark">Active</span>' : '<span class="badge text-bg-success">Resolved</span>'}</td>
                <td class="small text-muted">${escapeHtml(formatDateTime(d.reported_at))}</td>
                <td class="text-end">
                    ${d.status === 'active'
                        ? `<button class="btn btn-sm btn-outline-success" data-resolve-delay="${escapeHtml(d.id)}">Resolve</button>`
                        : '<span class="small text-muted">—</span>'}
                </td>
            </tr>
        `).join('');

        tbody.querySelectorAll('[data-resolve-delay]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                try {
                    await apiRequest(`/tracking/delays/${encodeURIComponent(btn.getAttribute('data-resolve-delay'))}/resolve`, {
                        method: 'POST',
                    });
                    showToast('Delay resolved.');
                    await refreshAll();
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    } catch (err) {
        showToast(formatErrorDetails(err), 'danger');
    }
}

async function loadCorrectionRequests() {
    try {
        const res = await apiRequest('/tracking/correction-requests?per_page=50');
        const items = res.data || [];
        const pendingCount = items.filter((c) => c.status === 'pending').length;
        document.getElementById('badge-corrections-count').textContent = String(pendingCount);

        const tbody = document.getElementById('corrections-tbody');
        if (items.length === 0) {
            tbody.innerHTML = '<tr><td colspan="5" class="text-center py-4 text-muted">No correction requests submitted for this terminal.</td></tr>';
            return;
        }

        tbody.innerHTML = items.map((c) => {
            const statusBadge = {
                pending: '<span class="badge text-bg-warning text-dark">Pending</span>',
                approved: '<span class="badge text-bg-success">Approved</span>',
                rejected: '<span class="badge text-bg-danger">Rejected</span>',
            }[c.status] || escapeHtml(c.status);

            return `
                <tr>
                    <td><strong>${escapeHtml(c.trip.trip_code)}</strong><div class="small text-muted text-capitalize">${escapeHtml(c.event_type)}</div></td>
                    <td class="small">${escapeHtml(formatDateTime(c.current_event_time))}</td>
                    <td class="small fw-semibold">${escapeHtml(formatDateTime(c.requested_event_time))}</td>
                    <td class="small">${escapeHtml(c.reason)}</td>
                    <td class="small">${statusBadge}${c.review_notes ? `<div class="text-muted mt-1">${escapeHtml(c.review_notes)}</div>` : ''}</td>
                </tr>
            `;
        }).join('');
    } catch (err) {
        showToast(formatErrorDetails(err), 'danger');
    }
}
