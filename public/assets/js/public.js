/**
 * Public / Commuter Live Bus Tracking Portal Controller
 * No authentication required. Subscribes directly to public.public_tracking_feed via Supabase Realtime.
 */

import {
    apiRequest,
    escapeHtml,
    formatCategoryLabel,
    formatDateTime,
    formatErrorDetails,
    formatTime,
    renderBusTypeBadge,
    renderStatusBadge,
    showToast,
    todayLocalDate,
} from './api.js';
import { subscribeToPublicTrackingFeed } from './realtime.js';

let tripsCache = [];
let routesCache = [];
let openTripId = null;
let detailModal = null;
let searchDebounce = null;

const els = {
    search: document.getElementById('filter-search'),
    date: document.getElementById('filter-date'),
    route: document.getElementById('filter-route'),
    busType: document.getElementById('filter-bus-type'),
    status: document.getElementById('filter-status'),
    corridorPills: document.getElementById('corridor-pills'),
    lastRefreshed: document.getElementById('last-refreshed-label'),
    btnRefresh: document.getElementById('btn-refresh'),
    annSection: document.getElementById('announcements-section'),
    annCount: document.getElementById('announcements-count'),
    annList: document.getElementById('announcements-list'),
    statTotal: document.getElementById('stat-total'),
    statActive: document.getElementById('stat-active'),
    statDelayed: document.getElementById('stat-delayed'),
    statCompleted: document.getElementById('stat-completed'),
    loading: document.getElementById('trips-loading'),
    empty: document.getElementById('trips-empty'),
    grid: document.getElementById('trips-grid'),
    detailCode: document.getElementById('detail-trip-code'),
    detailSub: document.getElementById('detail-route-subtitle'),
    detailBody: document.getElementById('detail-modal-body'),
};

document.addEventListener('DOMContentLoaded', async () => {
    detailModal = new window.bootstrap.Modal(document.getElementById('tripDetailModal'));
    document.getElementById('tripDetailModal').addEventListener('hidden.bs.modal', () => {
        openTripId = null;
    });

    els.date.value = todayLocalDate();
    bindFilters();

    await Promise.all([loadRoutes(), loadAnnouncements(), loadTrips()]);

    await subscribeToPublicTrackingFeed({
        onChange: handleRealtimeUpdate,
    });
});

function bindFilters() {
    els.search.addEventListener('input', () => {
        clearTimeout(searchDebounce);
        searchDebounce = setTimeout(() => loadTrips(), 280);
    });

    [els.date, els.route, els.busType, els.status].forEach((el) => {
        el.addEventListener('change', () => {
            renderCorridorStrip();
            loadTrips();
        });
    });

    els.btnRefresh.addEventListener('click', () => {
        loadTrips();
        loadAnnouncements();
    });
}

async function loadRoutes() {
    try {
        const res = await apiRequest('/public/routes');
        routesCache = res.data || [];

        els.route.innerHTML = '<option value="">All Directions</option>';
        for (const r of routesCache) {
            const opt = document.createElement('option');
            opt.value = r.route_code;
            opt.textContent = `${r.name} (${r.route_code})`;
            els.route.appendChild(opt);
        }

        renderCorridorStrip();
    } catch (err) {
        els.corridorPills.textContent = 'Unable to load route checkpoints.';
    }
}

function renderCorridorStrip() {
    const selectedCode = els.route.value;
    const route = routesCache.find((r) => r.route_code === selectedCode) || routesCache[0];
    if (!route || !Array.isArray(route.stops)) {
        els.corridorPills.textContent = 'No active routes found.';
        return;
    }

    const stopsHtml = route.stops
        .map((s) => `<span class="badge text-bg-light border text-dark fw-normal">${escapeHtml(s.name)}</span>`)
        .join('<i class="bi bi-chevron-right text-muted" style="font-size:0.65rem;"></i>');

    els.corridorPills.innerHTML = `
        <span class="fw-semibold text-primary me-1"><i class="bi bi-signpost-2 me-1"></i>${escapeHtml(route.name)}:</span>
        ${stopsHtml}
    `;
}

async function loadAnnouncements() {
    try {
        const res = await apiRequest('/public/announcements?per_page=10');
        const items = res.data || [];

        if (items.length === 0) {
            els.annSection.classList.add('d-none');
            return;
        }

        els.annSection.classList.remove('d-none');
        els.annCount.textContent = String(items.length);
        els.annList.innerHTML = items.map((a) => `
            <div class="p-2 rounded bg-light border">
                <div class="d-flex flex-wrap justify-content-between align-items-center gap-1 mb-1">
                    <span class="fw-semibold text-dark">${escapeHtml(a.title)}</span>
                    <div class="d-flex align-items-center gap-1">
                        <span class="badge text-bg-secondary">${escapeHtml(formatCategoryLabel(a.category))}</span>
                        ${a.route_code ? `<span class="badge text-bg-primary">${escapeHtml(a.route_code)}</span>` : ''}
                        ${a.trip_code ? `<span class="badge text-bg-dark">${escapeHtml(a.trip_code)}</span>` : ''}
                    </div>
                </div>
                <p class="mb-1 small text-secondary">${escapeHtml(a.content)}</p>
                <div class="text-muted" style="font-size:0.75rem;">
                    Posted ${escapeHtml(formatDateTime(a.published_at))}
                    ${a.expires_at ? ` · Valid until ${escapeHtml(formatDateTime(a.expires_at))}` : ''}
                </div>
            </div>
        `).join('');
    } catch {
        els.annSection.classList.add('d-none');
    }
}

async function loadTrips() {
    els.loading.classList.remove('d-none');
    els.empty.classList.add('d-none');

    const params = new URLSearchParams();
    params.set('per_page', '100');
    if (els.date.value) params.set('operating_date', els.date.value);
    if (els.route.value) params.set('route_code', els.route.value);
    if (els.busType.value) params.set('bus_type', els.busType.value);
    if (els.status.value) params.set('status', els.status.value);
    if (els.search.value.trim()) params.set('search', els.search.value.trim());

    try {
        const res = await apiRequest(`/public/trips?${params.toString()}`);
        tripsCache = res.data || [];
        renderTrips();
        els.lastRefreshed.textContent = `Updated ${new Date().toLocaleTimeString('en-PH', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
    } catch (err) {
        showToast(formatErrorDetails(err), 'danger');
    } finally {
        els.loading.classList.add('d-none');
    }
}

function renderTrips() {
    const total = tripsCache.length;
    const active = tripsCache.filter((t) => ['departed', 'in_transit', 'arrived'].includes(t.trip_status)).length;
    const delayed = tripsCache.filter((t) => t.trip_status === 'delayed').length;
    const completed = tripsCache.filter((t) => t.trip_status === 'completed').length;

    els.statTotal.textContent = String(total);
    els.statActive.textContent = String(active);
    els.statDelayed.textContent = String(delayed);
    els.statCompleted.textContent = String(completed);

    if (total === 0) {
        els.grid.innerHTML = '';
        els.empty.classList.remove('d-none');
        return;
    }

    els.empty.classList.add('d-none');
    els.grid.innerHTML = tripsCache.map((trip) => renderTripCard(trip)).join('');

    els.grid.querySelectorAll('[data-trip-id]').forEach((card) => {
        card.addEventListener('click', () => openTripDetail(card.getAttribute('data-trip-id')));
    });
}

function renderTripCard(trip) {
    const stops = Array.isArray(trip.eta_snapshot) ? trip.eta_snapshot : [];
    const totalStops = stops.length || 11;
    const currentSeq = Number(trip.latest_sequence_order || 0);
    const pct = trip.trip_status === 'completed'
        ? 100
        : (currentSeq > 0 ? Math.min(100, Math.round((currentSeq / totalStops) * 100)) : 0);

    const latestCheckpointText = trip.latest_terminal_name
        ? `${escapeHtml(trip.latest_terminal_name)} (${escapeHtml(trip.latest_event_type || 'update')} at ${escapeHtml(formatTime(trip.latest_event_time))})`
        : 'Awaiting origin departure';

    const nextStop = stops.find((s) => s.status === 'upcoming');
    const nextEtaText = nextStop
        ? (nextStop.estimated_arrival
            ? `${escapeHtml(nextStop.terminal_name)} · ETA ${escapeHtml(formatTime(nextStop.estimated_arrival))}`
            : `${escapeHtml(nextStop.terminal_name)} · ETA not configured`)
        : (trip.trip_status === 'completed' ? 'Arrived at final destination' : '—');

    return `
        <div class="col-12 col-md-6 col-xl-4">
            <div class="dm-trip-card p-3 h-100 d-flex flex-column" data-trip-id="${escapeHtml(trip.trip_id)}">
                <div class="d-flex justify-content-between align-items-start gap-2 mb-2">
                    <div>
                        <div class="fw-bold text-dark fs-6">${escapeHtml(trip.trip_code)}</div>
                        <div class="small text-muted">${escapeHtml(trip.route_name)}</div>
                    </div>
                    ${renderStatusBadge(trip.trip_status)}
                </div>

                <div class="d-flex flex-wrap align-items-center gap-2 mb-3">
                    <span class="badge text-bg-light border text-dark">
                        <i class="bi bi-bus-front me-1"></i>Bus ${escapeHtml(trip.bus_number)}
                    </span>
                    ${renderBusTypeBadge(trip.bus_type)}
                    <span class="badge text-bg-light border text-muted">${escapeHtml(trip.route_code)}</span>
                    ${trip.is_delayed_submission ? '<span class="badge text-bg-warning text-dark">Delayed Log</span>' : ''}
                </div>

                <div class="small mb-2">
                    <div class="d-flex justify-content-between text-muted">
                        <span>Scheduled Departure</span>
                        <strong class="text-dark">${escapeHtml(formatTime(trip.scheduled_departure))}</strong>
                    </div>
                    <div class="d-flex justify-content-between text-muted">
                        <span>Expected Arrival</span>
                        <span class="text-dark">${trip.expected_arrival ? escapeHtml(formatTime(trip.expected_arrival)) : '<em class="text-muted">Not configured</em>'}</span>
                    </div>
                </div>

                <div class="mb-2">
                    <div class="d-flex justify-content-between small mb-1">
                        <span class="text-muted">Checkpoint Progress</span>
                        <span class="fw-semibold">${currentSeq}/${totalStops}</span>
                    </div>
                    <div class="mini-progress-track">
                        <div class="mini-progress-fill" style="width:${pct}%"></div>
                    </div>
                </div>

                <div class="mt-auto pt-2 border-top small">
                    <div class="text-truncate">
                        <i class="bi bi-geo-alt text-primary me-1"></i><strong>Latest:</strong> ${latestCheckpointText}
                    </div>
                    <div class="text-truncate text-muted">
                        <i class="bi bi-arrow-right-circle me-1"></i><strong>Next:</strong> ${nextEtaText}
                    </div>
                </div>
            </div>
        </div>
    `;
}

async function openTripDetail(tripId) {
    openTripId = tripId;
    els.detailCode.textContent = 'Loading...';
    els.detailSub.textContent = '';
    els.detailBody.innerHTML = '<div class="text-center py-4 text-muted"><div class="spinner-border spinner-border-sm me-2"></div>Loading checkpoint timeline...</div>';
    detailModal.show();

    await refreshOpenTripDetail();
}

async function refreshOpenTripDetail() {
    if (!openTripId) return;

    try {
        const res = await apiRequest(`/public/trips/${encodeURIComponent(openTripId)}`);
        const trip = res.data;

        els.detailCode.innerHTML = `${escapeHtml(trip.trip_code)} <span class="ms-2">${renderStatusBadge(trip.trip_status)}</span>`;
        els.detailSub.textContent = `${trip.route_name} · Bus ${trip.bus_number} (${trip.bus_type === 'ac' ? 'AC' : 'Non-AC'}) · ${trip.operating_date}`;

        const delaysHtml = (trip.active_delays || []).length > 0
            ? `<div class="alert alert-warning py-2 px-3 small mb-3">
                    <div class="fw-bold mb-1"><i class="bi bi-exclamation-triangle-fill me-1"></i>Active Delay Advisory</div>
                    ${trip.active_delays.map((d) => `
                        <div>
                            ${d.terminal_name ? `<strong>${escapeHtml(d.terminal_name)}:</strong> ` : ''}
                            ${escapeHtml(d.reason)}
                            ${d.estimated_delay_minutes ? ` <span class="badge text-bg-dark">+${escapeHtml(d.estimated_delay_minutes)} min</span>` : ''}
                        </div>
                    `).join('')}
               </div>`
            : '';

        const cancelHtml = trip.cancellation_reason
            ? `<div class="alert alert-danger py-2 px-3 small mb-3">
                    <strong><i class="bi bi-x-circle-fill me-1"></i>Cancellation Notice:</strong> ${escapeHtml(trip.cancellation_reason)}
               </div>`
            : '';

        const stops = Array.isArray(trip.eta_snapshot) ? trip.eta_snapshot : [];
        const timelineHtml = stops.length > 0
            ? `<div class="checkpoint-timeline">
                    ${stops.map((s) => `
                        <div class="checkpoint-step step-${escapeHtml(s.status)}">
                            <div class="d-flex justify-content-between align-items-center flex-wrap gap-1">
                                <div>
                                    <span class="badge text-bg-light border text-muted me-1">#${escapeHtml(s.sequence_order)}</span>
                                    <strong>${escapeHtml(s.terminal_name)}</strong>
                                    <small class="text-muted ms-1">(${escapeHtml(s.terminal_code)})</small>
                                </div>
                                <span class="badge text-bg-light border text-capitalize">${escapeHtml(String(s.status || '').replace('_', ' '))}</span>
                            </div>
                            <div class="small text-muted mt-1 d-flex flex-wrap gap-3">
                                ${s.actual_arrival ? `<span><i class="bi bi-box-arrow-in-right text-primary me-1"></i>Arrived: <strong class="text-dark">${escapeHtml(formatTime(s.actual_arrival))}</strong></span>` : ''}
                                ${s.actual_departure ? `<span><i class="bi bi-box-arrow-right text-success me-1"></i>Departed: <strong class="text-dark">${escapeHtml(formatTime(s.actual_departure))}</strong></span>` : ''}
                                ${!s.actual_arrival && !s.actual_departure && s.status === 'upcoming'
                                    ? `<span><i class="bi bi-clock me-1"></i>ETA: ${s.estimated_arrival ? `<strong class="text-dark">${escapeHtml(formatTime(s.estimated_arrival))}</strong>` : '<em>Not configured</em>'}</span>`
                                    : ''}
                                ${s.status === 'skipped' ? '<span class="text-warning"><i class="bi bi-dash-circle me-1"></i>Checkpoint log skipped</span>' : ''}
                            </div>
                        </div>
                    `).join('')}
               </div>`
            : '<p class="text-muted small">Checkpoint timeline is not yet available for this trip.</p>';

        const relatedAnnouncements = (trip.announcements || []).length > 0
            ? `<div class="mt-3 pt-3 border-top">
                    <h6 class="fw-bold small text-uppercase text-muted mb-2">Related Announcements</h6>
                    ${trip.announcements.map((a) => `
                        <div class="p-2 bg-light rounded border small mb-2">
                            <div class="fw-semibold">${escapeHtml(a.title)}</div>
                            <div class="text-secondary">${escapeHtml(a.content)}</div>
                        </div>
                    `).join('')}
               </div>`
            : '';

        els.detailBody.innerHTML = `
            <div class="row g-2 small mb-3">
                <div class="col-6 col-md-4">
                    <div class="p-2 bg-light rounded border">
                        <div class="text-muted">Scheduled Departure</div>
                        <div class="fw-semibold">${escapeHtml(formatDateTime(trip.scheduled_departure))}</div>
                    </div>
                </div>
                <div class="col-6 col-md-4">
                    <div class="p-2 bg-light rounded border">
                        <div class="text-muted">Expected Arrival</div>
                        <div class="fw-semibold">${trip.expected_arrival ? escapeHtml(formatDateTime(trip.expected_arrival)) : '<em>Not configured</em>'}</div>
                    </div>
                </div>
                <div class="col-12 col-md-4">
                    <div class="p-2 bg-light rounded border">
                        <div class="text-muted">Last Recorded Update</div>
                        <div class="fw-semibold">${trip.latest_recorded_at ? escapeHtml(formatDateTime(trip.latest_recorded_at)) : 'None yet'}</div>
                    </div>
                </div>
            </div>
            ${delaysHtml}
            ${cancelHtml}
            <h6 class="fw-bold small text-uppercase text-muted mb-2">Checkpoint Progress</h6>
            ${timelineHtml}
            ${relatedAnnouncements}
        `;
    } catch (err) {
        els.detailBody.innerHTML = `<div class="alert alert-danger small">${escapeHtml(formatErrorDetails(err))}</div>`;
    }
}

/**
 * Merges incoming Supabase Realtime rows from public.public_tracking_feed directly into the UI.
 */
function handleRealtimeUpdate(payload) {
    const eventType = payload?.eventType;
    const row = payload?.new;

    if (eventType === 'DELETE') {
        const deletedId = payload?.old?.trip_id;
        if (deletedId) {
            tripsCache = tripsCache.filter((t) => t.trip_id !== deletedId);
            renderTrips();
        }
        return;
    }

    if (!row || !row.trip_id) {
        loadTrips();
        return;
    }

    // Check if incoming row matches active filters
    const matchesDate = !els.date.value || row.operating_date === els.date.value;
    const matchesRoute = !els.route.value || String(row.route_code).toLowerCase() === els.route.value.toLowerCase();
    const matchesBusType = !els.busType.value || row.bus_type === els.busType.value;
    const matchesStatus = !els.status.value || row.trip_status === els.status.value;
    const term = els.search.value.trim().toLowerCase();
    const matchesSearch = !term || [row.trip_code, row.bus_number, row.route_code, row.route_name, row.latest_terminal_name]
        .some((v) => String(v || '').toLowerCase().includes(term));

    const idx = tripsCache.findIndex((t) => t.trip_id === row.trip_id);
    if (matchesDate && matchesRoute && matchesBusType && matchesStatus && matchesSearch) {
        if (idx >= 0) {
            tripsCache[idx] = row;
        } else {
            tripsCache.unshift(row);
        }
    } else if (idx >= 0) {
        tripsCache.splice(idx, 1);
    }

    renderTrips();
    els.lastRefreshed.textContent = `Live update ${new Date().toLocaleTimeString('en-PH', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;

    if (openTripId && openTripId === row.trip_id) {
        refreshOpenTripDetail();
    }
}
