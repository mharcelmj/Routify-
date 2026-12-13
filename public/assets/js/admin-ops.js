/**
 * Admin Operations & Governance Module:
 * - Daily Dispatches & Trip Scheduling (create, cancel, personnel, timeline)
 * - Tracking Governance (correction approvals/rejections, delays, delayed submissions)
 * - Announcements CRUD & Publish/Archive
 * - Reports & Audit Logs
 */

import {
    apiRequest,
    escapeHtml,
    formatCategoryLabel,
    formatDateTime,
    formatErrorDetails,
    formatTime,
    localDateTimeInputToIso,
    renderBusTypeBadge,
    renderStatusBadge,
    showToast,
    todayLocalDate,
    toLocalDateTimeInputValue,
} from './api.js';

export function createAdminOpsModule({ openModal, closeModal, onDataMutated }) {
    // ------------------------------------------------------------------------
    // Dispatches & Trips
    // ------------------------------------------------------------------------
    async function loadDispatchesAndTrips() {
        const date = document.getElementById('ops-date').value || todayLocalDate();
        const [tripsRes, dispatchesRes] = await Promise.all([
            apiRequest(`/admin/trips?operating_date=${encodeURIComponent(date)}&per_page=100`),
            apiRequest(`/admin/dispatches?operating_date=${encodeURIComponent(date)}&per_page=100`),
        ]);

        renderTripsTable(tripsRes.data || []);
        renderDispatchesTable(dispatchesRes.data || []);
    }

    function renderTripsTable(trips) {
        const tbody = document.getElementById('trips-tbody');
        if (trips.length === 0) {
            tbody.innerHTML = '<tr><td colspan="5" class="text-center py-4 text-muted">No trips scheduled for this date.</td></tr>';
            return;
        }

        tbody.innerHTML = trips.map((t) => {
            const isTerminal = ['completed', 'cancelled'].includes(t.status);
            return `
                <tr>
                    <td>
                        <div class="fw-bold">${escapeHtml(t.trip_code)}</div>
                        <div class="small text-muted">${escapeHtml(t.route.name)} (${escapeHtml(t.route.route_code)})</div>
                    </td>
                    <td>
                        <div class="fw-semibold">Bus ${escapeHtml(t.bus.bus_number)} ${renderBusTypeBadge(t.bus.bus_type)}</div>
                        <div class="small text-muted">${t.primary_driver ? escapeHtml(t.primary_driver.full_name) : 'No driver'}</div>
                    </td>
                    <td class="small">
                        <div>Dep: <strong>${escapeHtml(formatTime(t.scheduled_departure))}</strong></div>
                        <div class="text-muted">ETA: ${t.expected_arrival ? escapeHtml(formatTime(t.expected_arrival)) : '<em>Not configured</em>'}</div>
                    </td>
                    <td>
                        ${renderStatusBadge(t.status)}
                        <div class="small text-muted mt-1">${t.latest_terminal ? `At: ${escapeHtml(t.latest_terminal.name)}` : 'Not departed'}</div>
                    </td>
                    <td class="text-end">
                        <div class="d-inline-flex gap-1">
                            <button class="btn btn-sm btn-outline-primary" data-trip-timeline="${escapeHtml(t.id)}" title="Timeline &amp; Log"><i class="bi bi-list-check"></i></button>
                            ${!isTerminal ? `<button class="btn btn-sm btn-outline-danger" data-trip-cancel="${escapeHtml(t.id)}" data-trip-code="${escapeHtml(t.trip_code)}" title="Cancel Trip"><i class="bi bi-x-circle"></i></button>` : ''}
                        </div>
                    </td>
                </tr>
            `;
        }).join('');

        tbody.querySelectorAll('[data-trip-timeline]').forEach((b) =>
            b.addEventListener('click', () => openTripTimelineModal(b.getAttribute('data-trip-timeline')))
        );
        tbody.querySelectorAll('[data-trip-cancel]').forEach((b) =>
            b.addEventListener('click', () => openCancelTripModal(b.getAttribute('data-trip-cancel'), b.getAttribute('data-trip-code')))
        );
    }

    function renderDispatchesTable(dispatches) {
        const tbody = document.getElementById('dispatches-tbody');
        if (dispatches.length === 0) {
            tbody.innerHTML = '<tr><td colspan="6" class="text-center py-4 text-muted">No daily dispatches for this date.</td></tr>';
            return;
        }

        tbody.innerHTML = dispatches.map((d) => `
            <tr>
                <td class="fw-semibold">${escapeHtml(d.operating_date)}</td>
                <td>Bus ${escapeHtml(d.bus.bus_number)} ${renderBusTypeBadge(d.bus.bus_type)}</td>
                <td class="small">${d.default_driver ? escapeHtml(d.default_driver.full_name) : '<span class="text-muted">—</span>'}</td>
                <td class="small">${d.trip_summary.total} total (${d.trip_summary.completed} done, ${d.trip_summary.open} open)</td>
                <td><span class="badge text-bg-${d.status === 'active' ? 'primary' : (d.status === 'completed' ? 'success' : 'danger')}">${escapeHtml(d.status)}</span></td>
                <td class="text-end">
                    ${d.status === 'active' ? `
                        <button class="btn btn-sm btn-outline-success me-1" data-dispatch-status="${escapeHtml(d.id)}" data-next="completed">Complete</button>
                        <button class="btn btn-sm btn-outline-danger" data-dispatch-status="${escapeHtml(d.id)}" data-next="cancelled">Cancel</button>
                    ` : '<span class="small text-muted">—</span>'}
                </td>
            </tr>
        `).join('');

        tbody.querySelectorAll('[data-dispatch-status]').forEach((b) => {
            b.addEventListener('click', async () => {
                try {
                    await apiRequest(`/admin/dispatches/${encodeURIComponent(b.getAttribute('data-dispatch-status'))}/status`, {
                        method: 'PATCH',
                        body: { status: b.getAttribute('data-next') },
                    });
                    showToast('Daily dispatch status updated.');
                    await loadDispatchesAndTrips();
                    onDataMutated();
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    }

    async function openCreateDispatchModal() {
        const [busesRes, driversRes] = await Promise.all([
            apiRequest('/admin/buses?status=active&per_page=100'),
            apiRequest('/admin/drivers?is_active=true&per_page=100'),
        ]);
        const buses = busesRes.data || [];
        const drivers = driversRes.data || [];
        const defaultDate = document.getElementById('ops-date').value || todayLocalDate();

        openModal('Create Daily Bus Dispatch', `
            <form id="form-create-dispatch">
                <div class="row g-3">
                    <div class="col-md-6">
                        <label class="form-label small fw-semibold">Operating Date *</label>
                        <input type="date" name="operating_date" class="form-control" value="${escapeHtml(defaultDate)}" required>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label small fw-semibold">Active Bus *</label>
                        <select name="bus_id" class="form-select" required>
                            <option value="">Select Bus...</option>
                            ${buses.map((b) => `<option value="${escapeHtml(b.id)}">Bus ${escapeHtml(b.bus_number)} (${escapeHtml(b.plate_number)} · ${b.bus_type.toUpperCase()})</option>`).join('')}
                        </select>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label small fw-semibold">Default Driver (optional)</label>
                        <select name="default_driver_id" class="form-select">
                            <option value="">None</option>
                            ${drivers.map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.full_name)} (${escapeHtml(d.license_number)})</option>`).join('')}
                        </select>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label small fw-semibold">Remarks</label>
                        <input type="text" name="remarks" class="form-control" placeholder="Optional dispatch remarks">
                    </div>
                </div>
                <div class="mt-4 text-end">
                    <button type="submit" class="btn btn-primary btn-sm fw-semibold">Create Dispatch</button>
                </div>
            </form>
        `);

        document.getElementById('form-create-dispatch').addEventListener('submit', async (e) => {
            e.preventDefault();
            const fd = new FormData(e.target);
            try {
                await apiRequest('/admin/dispatches', {
                    method: 'POST',
                    body: {
                        operating_date: fd.get('operating_date'),
                        bus_id: fd.get('bus_id'),
                        default_driver_id: fd.get('default_driver_id') || null,
                        remarks: fd.get('remarks') || null,
                    },
                });
                closeModal();
                showToast('Daily dispatch created.');
                await loadDispatchesAndTrips();
                onDataMutated();
            } catch (err) {
                showToast(formatErrorDetails(err), 'danger');
            }
        });
    }

    async function openCreateTripModal() {
        const [busesRes, routesRes, driversRes] = await Promise.all([
            apiRequest('/admin/buses?status=active&per_page=100'),
            apiRequest('/admin/routes?is_active=true&per_page=100'),
            apiRequest('/admin/drivers?is_active=true&per_page=100'),
        ]);
        const buses = busesRes.data || [];
        const routes = routesRes.data || [];
        const drivers = driversRes.data || [];
        const defaultDate = document.getElementById('ops-date').value || todayLocalDate();
        const defaultDep = `${defaultDate}T08:00`;

        openModal('Schedule New Trip', `
            <form id="form-create-trip">
                <div class="alert alert-info small py-2">
                    Automatically reuses or creates the bus's active daily dispatch for the chosen operating date. Multiple trips per bus per day are allowed as long as schedules do not overlap.
                </div>
                <div class="row g-3">
                    <div class="col-md-6">
                        <label class="form-label small fw-semibold">Operating Date *</label>
                        <input type="date" name="operating_date" class="form-control" value="${escapeHtml(defaultDate)}" required>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label small fw-semibold">Active Bus *</label>
                        <select name="bus_id" class="form-select" required>
                            <option value="">Select Bus...</option>
                            ${buses.map((b) => `<option value="${escapeHtml(b.id)}">Bus ${escapeHtml(b.bus_number)} (${escapeHtml(b.plate_number)} · ${b.bus_type.toUpperCase()})</option>`).join('')}
                        </select>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label small fw-semibold">Route *</label>
                        <select name="route_id" class="form-select" required>
                            <option value="">Select Route...</option>
                            ${routes.map((r) => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.name)} (${escapeHtml(r.route_code)})</option>`).join('')}
                        </select>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label small fw-semibold">Primary Driver *</label>
                        <select name="primary_driver_id" class="form-select" required>
                            <option value="">Select Driver...</option>
                            ${drivers.map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.full_name)} (${escapeHtml(d.license_number)})</option>`).join('')}
                        </select>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label small fw-semibold">Scheduled Departure *</label>
                        <input type="datetime-local" name="scheduled_departure" class="form-control" value="${escapeHtml(defaultDep)}" required>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label small fw-semibold">Expected Arrival (optional)</label>
                        <input type="datetime-local" name="expected_arrival" class="form-control">
                        <div class="form-text">Leave blank to auto-calculate from configured route segment durations (or NULL if unconfigured).</div>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label small fw-semibold">Trip Code (optional)</label>
                        <input type="text" name="trip_code" class="form-control" placeholder="Auto-generated if left blank">
                    </div>
                </div>
                <div class="mt-4 text-end">
                    <button type="submit" class="btn btn-primary btn-sm fw-semibold">Schedule Trip</button>
                </div>
            </form>
        `);

        document.getElementById('form-create-trip').addEventListener('submit', async (e) => {
            e.preventDefault();
            const fd = new FormData(e.target);
            try {
                await apiRequest('/admin/trips', {
                    method: 'POST',
                    body: {
                        operating_date: fd.get('operating_date'),
                        bus_id: fd.get('bus_id'),
                        route_id: fd.get('route_id'),
                        primary_driver_id: fd.get('primary_driver_id'),
                        scheduled_departure: localDateTimeInputToIso(fd.get('scheduled_departure')),
                        expected_arrival: fd.get('expected_arrival') ? localDateTimeInputToIso(fd.get('expected_arrival')) : null,
                        trip_code: fd.get('trip_code') || null,
                    },
                });
                closeModal();
                showToast('Trip scheduled and broadcast to public tracking feed.');
                await loadDispatchesAndTrips();
                onDataMutated();
            } catch (err) {
                showToast(formatErrorDetails(err), 'danger');
            }
        });
    }

    function openCancelTripModal(tripId, tripCode) {
        openModal(`Cancel Trip ${tripCode}`, `
            <form id="form-cancel-trip">
                <div class="alert alert-warning small py-2">Cancelling a trip immediately updates its status on the public Realtime feed.</div>
                <div class="mb-3">
                    <label class="form-label small fw-semibold">Cancellation Reason *</label>
                    <textarea name="cancellation_reason" class="form-control" rows="3" required placeholder="e.g. Mechanical breakdown prior to departure"></textarea>
                </div>
                <div class="text-end">
                    <button type="submit" class="btn btn-danger btn-sm fw-semibold">Confirm Cancellation</button>
                </div>
            </form>
        `);

        document.getElementById('form-cancel-trip').addEventListener('submit', async (e) => {
            e.preventDefault();
            const fd = new FormData(e.target);
            try {
                await apiRequest(`/admin/trips/${encodeURIComponent(tripId)}/cancel`, {
                    method: 'POST',
                    body: { cancellation_reason: String(fd.get('cancellation_reason') || '').trim() },
                });
                closeModal();
                showToast(`Trip ${tripCode} cancelled.`);
                await loadDispatchesAndTrips();
                onDataMutated();
            } catch (err) {
                showToast(formatErrorDetails(err), 'danger');
            }
        });
    }

    async function openTripTimelineModal(tripId) {
        openModal('Trip Checkpoint Timeline', '<div class="text-center py-4 text-muted">Loading...</div>');
        try {
            const res = await apiRequest(`/tracking/trips/${encodeURIComponent(tripId)}`);
            const data = res.data;
            const trip = data.trip;

            openModal(`${trip.trip_code} · Checkpoint Timeline`, `
                <div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-3">
                    <div class="small text-muted">
                        Bus <strong>${escapeHtml(trip.bus.bus_number)}</strong> · ${escapeHtml(trip.route.name)} · Sched ${escapeHtml(formatDateTime(trip.scheduled_departure))}
                    </div>
                    ${renderStatusBadge(trip.status)}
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
                                ${cp.arrival ? `<span>Arr: <strong class="text-dark">${escapeHtml(formatTime(cp.arrival.event_time))}</strong></span>` : ''}
                                ${cp.departure ? `<span>Dep: <strong class="text-dark">${escapeHtml(formatTime(cp.departure.event_time))}</strong></span>` : ''}
                                ${!cp.arrival && !cp.departure && cp.estimated_arrival ? `<span>ETA: <strong>${escapeHtml(formatTime(cp.estimated_arrival))}</strong></span>` : ''}
                            </div>
                        </div>
                    `).join('')}
                </div>
            `);
        } catch (err) {
            openModal('Trip Timeline', `<div class="alert alert-danger small">${escapeHtml(formatErrorDetails(err))}</div>`);
        }
    }

    // ------------------------------------------------------------------------
    // Tracking Governance (Corrections, Delays, Delayed Submissions)
    // ------------------------------------------------------------------------
    async function loadGovernance() {
        const [corrRes, delaysRes, delayedSubRes] = await Promise.all([
            apiRequest('/admin/correction-requests?per_page=50'),
            apiRequest('/admin/delays?per_page=50'),
            apiRequest('/admin/tracking/delayed-submissions?per_page=50'),
        ]);

        renderCorrections(corrRes.data || []);
        renderDelays(delaysRes.data || []);
        renderDelayedSubmissions(delayedSubRes.data || []);
    }

    function renderCorrections(items) {
        const tbody = document.getElementById('gov-corr-tbody');
        if (items.length === 0) {
            tbody.innerHTML = '<tr><td colspan="5" class="text-center py-4 text-muted">No correction requests found.</td></tr>';
            return;
        }

        tbody.innerHTML = items.map((c) => `
            <tr>
                <td>
                    <strong>${escapeHtml(c.trip.trip_code)}</strong>
                    <div class="small text-muted">${escapeHtml(c.terminal.name)} · <span class="text-capitalize">${escapeHtml(c.event_type)}</span></div>
                </td>
                <td class="small">
                    <div>Now: ${escapeHtml(formatDateTime(c.current_event_time))}</div>
                    <div class="fw-semibold text-primary">Req: ${escapeHtml(formatDateTime(c.requested_event_time))}</div>
                </td>
                <td class="small">
                    <div>${escapeHtml(c.reason)}</div>
                    <div class="text-muted">By ${escapeHtml(c.requested_by.full_name)}</div>
                </td>
                <td><span class="badge text-bg-${c.status === 'pending' ? 'warning text-dark' : (c.status === 'approved' ? 'success' : 'danger')}">${escapeHtml(c.status)}</span></td>
                <td class="text-end">
                    ${c.status === 'pending' ? `
                        <button class="btn btn-sm btn-success me-1" data-approve-corr="${escapeHtml(c.id)}">Approve</button>
                        <button class="btn btn-sm btn-outline-danger" data-reject-corr="${escapeHtml(c.id)}">Reject</button>
                    ` : `<span class="small text-muted">${escapeHtml(c.review_notes || 'Reviewed')}</span>`}
                </td>
            </tr>
        `).join('');

        tbody.querySelectorAll('[data-approve-corr]').forEach((b) => {
            b.addEventListener('click', async () => {
                const notes = window.prompt('Approval notes (optional):', 'Approved by admin');
                if (notes === null) return;
                try {
                    await apiRequest(`/admin/correction-requests/${encodeURIComponent(b.getAttribute('data-approve-corr'))}/approve`, {
                        method: 'POST',
                        body: { review_notes: notes.trim() || null },
                    });
                    showToast('Correction approved and immutable revision recorded.');
                    await loadGovernance();
                    onDataMutated();
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });

        tbody.querySelectorAll('[data-reject-corr]').forEach((b) => {
            b.addEventListener('click', async () => {
                const notes = window.prompt('Rejection reason (required):', '');
                if (!notes || notes.trim().length < 3) return;
                try {
                    await apiRequest(`/admin/correction-requests/${encodeURIComponent(b.getAttribute('data-reject-corr'))}/reject`, {
                        method: 'POST',
                        body: { review_notes: notes.trim() },
                    });
                    showToast('Correction request rejected.');
                    await loadGovernance();
                    onDataMutated();
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    }

    function renderDelays(items) {
        const tbody = document.getElementById('gov-delays-tbody');
        if (items.length === 0) {
            tbody.innerHTML = '<tr><td colspan="6" class="text-center py-4 text-muted">No delay reports found.</td></tr>';
            return;
        }

        tbody.innerHTML = items.map((d) => `
            <tr>
                <td><strong>${escapeHtml(d.trip.trip_code)}</strong><div>${renderStatusBadge(d.trip.status)}</div></td>
                <td class="small">${d.terminal ? escapeHtml(d.terminal.name) : '—'}</td>
                <td>${d.estimated_delay_minutes ? `+${d.estimated_delay_minutes} min` : '—'}</td>
                <td class="small">${escapeHtml(d.reason)}</td>
                <td><span class="badge text-bg-${d.status === 'active' ? 'warning text-dark' : 'success'}">${escapeHtml(d.status)}</span></td>
                <td class="text-end">
                    ${d.status === 'active'
                        ? `<button class="btn btn-sm btn-outline-success" data-admin-resolve-delay="${escapeHtml(d.id)}">Resolve</button>`
                        : '<span class="small text-muted">—</span>'}
                </td>
            </tr>
        `).join('');

        tbody.querySelectorAll('[data-admin-resolve-delay]').forEach((b) => {
            b.addEventListener('click', async () => {
                try {
                    await apiRequest(`/tracking/delays/${encodeURIComponent(b.getAttribute('data-admin-resolve-delay'))}/resolve`, {
                        method: 'POST',
                    });
                    showToast('Delay resolved and trip state updated.');
                    await loadGovernance();
                    onDataMutated();
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    }

    function renderDelayedSubmissions(items) {
        const tbody = document.getElementById('gov-delayed-sub-tbody');
        if (items.length === 0) {
            tbody.innerHTML = '<tr><td colspan="5" class="text-center py-4 text-muted">No delayed tracking submissions logged.</td></tr>';
            return;
        }

        tbody.innerHTML = items.map((u) => `
            <tr>
                <td><strong>${escapeHtml(u.trip_code)}</strong><div class="small text-muted">${escapeHtml(u.terminal_name)} · ${escapeHtml(u.event_type)}</div></td>
                <td class="small">${escapeHtml(formatDateTime(u.event_time))}</td>
                <td class="small text-muted">${escapeHtml(formatDateTime(u.recorded_at))}</td>
                <td class="small">${escapeHtml(u.delay_reason || '—')}</td>
                <td class="small">${escapeHtml(u.recorded_by.full_name)}</td>
            </tr>
        `).join('');
    }

    // ------------------------------------------------------------------------
    // Announcements
    // ------------------------------------------------------------------------
    async function loadAnnouncements() {
        const res = await apiRequest('/admin/announcements?per_page=50');
        const items = res.data || [];
        const tbody = document.getElementById('announcements-tbody');

        if (items.length === 0) {
            tbody.innerHTML = '<tr><td colspan="5" class="text-center py-4 text-muted">No announcements created yet.</td></tr>';
            return;
        }

        tbody.innerHTML = items.map((a) => `
            <tr>
                <td>
                    <div class="fw-bold">${escapeHtml(a.title)}</div>
                    <div class="small text-muted">${escapeHtml(formatCategoryLabel(a.category))}</div>
                </td>
                <td class="small">${a.route ? escapeHtml(a.route.route_code) : 'All Routes'}${a.trip ? ` · ${escapeHtml(a.trip.trip_code)}` : ''}</td>
                <td><span class="badge text-bg-${a.status === 'published' ? 'success' : (a.status === 'draft' ? 'secondary' : 'dark')}">${escapeHtml(a.status)}</span></td>
                <td class="small text-muted">${a.published_at ? escapeHtml(formatDateTime(a.published_at)) : 'Unpublished'}</td>
                <td class="text-end">
                    ${a.status !== 'published'
                        ? `<button class="btn btn-sm btn-outline-success me-1" data-ann-status="${escapeHtml(a.id)}" data-next="published">Publish</button>`
                        : `<button class="btn btn-sm btn-outline-secondary me-1" data-ann-status="${escapeHtml(a.id)}" data-next="archived">Archive</button>`}
                    ${a.status !== 'published'
                        ? `<button class="btn btn-sm btn-outline-danger" data-ann-del="${escapeHtml(a.id)}"><i class="bi bi-trash"></i></button>`
                        : ''}
                </td>
            </tr>
        `).join('');

        tbody.querySelectorAll('[data-ann-status]').forEach((b) => {
            b.addEventListener('click', async () => {
                try {
                    await apiRequest(`/admin/announcements/${encodeURIComponent(b.getAttribute('data-ann-status'))}/status`, {
                        method: 'PATCH',
                        body: { status: b.getAttribute('data-next') },
                    });
                    showToast('Announcement status updated.');
                    await loadAnnouncements();
                    onDataMutated();
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });

        tbody.querySelectorAll('[data-ann-del]').forEach((b) => {
            b.addEventListener('click', async () => {
                if (!window.confirm('Delete this announcement?')) return;
                try {
                    await apiRequest(`/admin/announcements/${encodeURIComponent(b.getAttribute('data-ann-del'))}`, {
                        method: 'DELETE',
                    });
                    showToast('Announcement deleted.');
                    await loadAnnouncements();
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    }

    async function openCreateAnnouncementModal() {
        const routesRes = await apiRequest('/admin/routes?is_active=true&per_page=50');
        const routes = routesRes.data || [];

        openModal('New Public Announcement', `
            <form id="form-new-ann">
                <div class="mb-3">
                    <label class="form-label small fw-semibold">Title *</label>
                    <input type="text" name="title" class="form-control" required placeholder="e.g. Heavy Rain Advisory Along Maco–Tagum">
                </div>
                <div class="row g-3 mb-3">
                    <div class="col-md-4">
                        <label class="form-label small fw-semibold">Category *</label>
                        <select name="category" class="form-select" required>
                            <option value="general_announcement">General Announcement</option>
                            <option value="service_advisory">Service Advisory</option>
                            <option value="delayed_trip">Delayed Trip</option>
                            <option value="cancelled_trip">Cancelled Trip</option>
                            <option value="schedule_change">Schedule Change</option>
                            <option value="route_change">Route Change</option>
                        </select>
                    </div>
                    <div class="col-md-4">
                        <label class="form-label small fw-semibold">Status *</label>
                        <select name="status" class="form-select" required>
                            <option value="published">Publish Immediately</option>
                            <option value="draft">Save as Draft</option>
                        </select>
                    </div>
                    <div class="col-md-4">
                        <label class="form-label small fw-semibold">Route (optional)</label>
                        <select name="route_id" class="form-select">
                            <option value="">All Routes</option>
                            ${routes.map((r) => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.route_code)}</option>`).join('')}
                        </select>
                    </div>
                </div>
                <div class="mb-3">
                    <label class="form-label small fw-semibold">Message Content *</label>
                    <textarea name="content" class="form-control" rows="4" required></textarea>
                </div>
                <div class="mb-3">
                    <label class="form-label small fw-semibold">Expires At (optional)</label>
                    <input type="datetime-local" name="expires_at" class="form-control">
                </div>
                <div class="text-end">
                    <button type="submit" class="btn btn-primary btn-sm fw-semibold">Save Announcement</button>
                </div>
            </form>
        `);

        document.getElementById('form-new-ann').addEventListener('submit', async (e) => {
            e.preventDefault();
            const fd = new FormData(e.target);
            try {
                await apiRequest('/admin/announcements', {
                    method: 'POST',
                    body: {
                        title: fd.get('title'),
                        category: fd.get('category'),
                        status: fd.get('status'),
                        route_id: fd.get('route_id') || null,
                        content: fd.get('content'),
                        expires_at: fd.get('expires_at') ? localDateTimeInputToIso(fd.get('expires_at')) : null,
                    },
                });
                closeModal();
                showToast('Announcement saved.');
                await loadAnnouncements();
                onDataMutated();
            } catch (err) {
                showToast(formatErrorDetails(err), 'danger');
            }
        });
    }

    // ------------------------------------------------------------------------
    // Reports & Audit Logs
    // ------------------------------------------------------------------------
    async function loadReportsAndLogs() {
        const to = document.getElementById('rep-to').value || todayLocalDate();
        const from = document.getElementById('rep-from').value || to;
        document.getElementById('rep-term-date-label').textContent = to;

        const [dailyRes, delayRes, termRes, logsRes] = await Promise.all([
            apiRequest(`/admin/reports/daily-operations?date_from=${encodeURIComponent(from)}&date_to=${encodeURIComponent(to)}`),
            apiRequest(`/admin/reports/delays?date_from=${encodeURIComponent(from)}&date_to=${encodeURIComponent(to)}`),
            apiRequest(`/admin/reports/terminals?operating_date=${encodeURIComponent(to)}`),
            apiRequest('/admin/activity-logs?per_page=30'),
        ]);

        const ds = dailyRes.data.summary;
        document.getElementById('rep-daily-box').innerHTML = `
            <div class="row g-2 mb-2">
                <div class="col-4"><div class="p-2 bg-light rounded border">Dispatches: <strong>${ds.total_dispatches}</strong></div></div>
                <div class="col-4"><div class="p-2 bg-light rounded border">Trips: <strong>${ds.total_trips}</strong></div></div>
                <div class="col-4"><div class="p-2 bg-light rounded border">Completion: <strong>${ds.completion_rate_percent}%</strong></div></div>
                <div class="col-4"><div class="p-2 bg-light rounded border text-success">Completed: <strong>${ds.completed_trips}</strong></div></div>
                <div class="col-4"><div class="p-2 bg-light rounded border text-danger">Cancelled: <strong>${ds.cancelled_trips}</strong></div></div>
                <div class="col-4"><div class="p-2 bg-light rounded border text-warning">Delayed: <strong>${ds.trips_with_delays}</strong></div></div>
            </div>
        `;

        const dl = delayRes.data.delay_reports;
        document.getElementById('rep-delay-box').innerHTML = `
            <div class="row g-2">
                <div class="col-4"><div class="p-2 bg-light rounded border">Total Reports: <strong>${dl.total}</strong></div></div>
                <div class="col-4"><div class="p-2 bg-light rounded border text-warning">Active: <strong>${dl.active}</strong></div></div>
                <div class="col-4"><div class="p-2 bg-light rounded border text-success">Resolved: <strong>${dl.resolved}</strong></div></div>
                <div class="col-6"><div class="p-2 bg-light rounded border">Avg Est. Delay: <strong>${dl.avg_estimated_delay_minutes !== null ? `${dl.avg_estimated_delay_minutes} min` : '—'}</strong></div></div>
                <div class="col-6"><div class="p-2 bg-light rounded border">Max Est. Delay: <strong>${dl.max_estimated_delay_minutes !== null ? `${dl.max_estimated_delay_minutes} min` : '—'}</strong></div></div>
            </div>
        `;

        const termRows = termRes.data.terminals || [];
        document.getElementById('rep-terminals-tbody').innerHTML = termRows.map((t) => `
            <tr>
                <td><strong>${escapeHtml(t.name)}</strong> <small class="text-muted">(${escapeHtml(t.code)})</small></td>
                <td>${t.assigned_timekeeper ? escapeHtml(t.assigned_timekeeper.full_name) : '<span class="badge text-bg-warning text-dark">Unassigned</span>'}</td>
                <td>${t.arrivals_logged}</td>
                <td>${t.departures_logged}</td>
                <td>${t.delayed_submissions}</td>
                <td>${t.active_delays}</td>
            </tr>
        `).join('');

        const logs = logsRes.data || [];
        document.getElementById('audit-logs-tbody').innerHTML = logs.length === 0
            ? '<tr><td colspan="4" class="text-center py-3 text-muted">No audit logs yet.</td></tr>'
            : logs.map((l) => `
                <tr>
                    <td class="small text-muted">${escapeHtml(formatDateTime(l.created_at))}</td>
                    <td class="small">${l.actor ? `${escapeHtml(l.actor.full_name)} <span class="text-muted">(${escapeHtml(l.actor.role)})</span>` : 'System'}</td>
                    <td><code class="small">${escapeHtml(l.action)}</code></td>
                    <td class="small">${escapeHtml(l.summary)}</td>
                </tr>
            `).join('');
    }

    return {
        loadDispatchesAndTrips,
        openCreateDispatchModal,
        openCreateTripModal,
        loadGovernance,
        loadAnnouncements,
        openCreateAnnouncementModal,
        loadReportsAndLogs,
    };
}
