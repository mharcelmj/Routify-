/**
 * Routify admin console: operations module.
 * - Dispatches & Trips (schedule, dispatch, cancel, trip record drawer with checkpoint log)
 * - Tracking Monitor (report freshness, checkpoint gaps, timekeeper activity,
 *   correction approvals/rejections, delay reports, late entries)
 * - Announcements (draft / published / archived, create, edit, publish, unpublish, archive, delete)
 *
 * Every figure here comes from the REST API. The tracking monitor judges each
 * trip only by its checkpoint records and configured segment durations; there is no GPS.
 */

import {
    apiRequest,
    escapeHtml,
    formatDateLong,
    formatDateTime,
    formatRelative,
    formatTime,
    localDateTimeInputToIso,
    minutesSince,
    parseTimestamp,
    renderStatusBadge,
    showToast,
    todayLocalDate,
    toLocalDateTimeInputValue,
} from './api.js';
import {
    CATEGORY_META,
    DataTable,
    badge,
    busIdentity,
    categoryMeta,
    confirmDialog,
    emptyState,
    errorState,
    fetchAll,
    loadingState,
    stat,
} from './ui.js';
import { describeLastReport, lastKnownPosition, renderJourneyTimeline, renderProgressBar } from './corridor.js';

const STATUS_FILTER = [
    { value: 'scheduled', label: 'Scheduled' },
    { value: 'departed', label: 'Departed' },
    { value: 'in_transit', label: 'In transit' },
    { value: 'arrived', label: 'At terminal' },
    { value: 'delayed', label: 'Delayed' },
    { value: 'completed', label: 'Completed' },
    { value: 'cancelled', label: 'Cancelled' },
];
const FINISHED = ['completed', 'cancelled'];
const STALE_AFTER_ETA_MIN = 15; // next checkpoint ETA passed this long ago with no report
const STALE_NO_ETA_MIN = 90; // no segment time configured: no report for this long
const DEPARTURE_GRACE_MIN = 10;

export function createOpsModule(ctx) {
    const state = {
        trips: [],
        dispatches: [],
        tripsTable: null,
        dispatchesTable: null,
        drawer: null,
        drawerTripId: null,
        tracking: { feed: [], adminTrips: new Map() },
        freshTable: null,
        termTable: null,
        corrTable: null,
        delayTable: null,
        lateTable: null,
        announcements: [],
        annTab: 'published',
        routesCache: null,
    };

    /* ======================================================================
     * Shared lookups
     * ==================================================================== */
    async function activeRoutes() {
        if (!state.routesCache) state.routesCache = (await apiRequest('/admin/routes?is_active=true&per_page=100')).data || [];
        return state.routesCache;
    }

    function routeArrow(route) {
        if (!route) return '—';
        const o = route.origin_terminal?.name || route.origin_terminal;
        const d = route.destination_terminal?.name || route.destination_terminal;
        return `<span class="text-nowrap">${escapeHtml(o)} <i class="bi bi-arrow-right text-muted small"></i> ${escapeHtml(d)}</span>`;
    }

    /* ======================================================================
     * Dispatches & Trips
     * ==================================================================== */
    function buildTripTables() {
        state.tripsTable = new DataTable(document.getElementById('trips-table'), {
            searchKeys: (t) => [t.trip_code, t.bus?.bus_number, t.bus?.plate_number, t.primary_driver?.full_name, t.route?.name].join(' '),
            searchPlaceholder: 'Search trip, bus, plate or driver',
            filters: [
                { key: 'status', label: 'All statuses', options: STATUS_FILTER, test: (t, v) => t.status === v },
                { key: 'route', label: 'Both directions', options: [], test: (t, v) => t.route?.route_code === v },
                { key: 'type', label: 'All bus types', options: [{ value: 'ac', label: 'Aircon' }, { value: 'non_ac', label: 'Non-aircon' }], test: (t, v) => t.bus?.bus_type === v },
            ],
            defaultSort: { key: 'scheduled_departure', dir: 'asc' },
            pageSize: 15,
            onRowClick: (t) => openTripDrawer(t.id),
            emptyState: { icon: 'bi-calendar2-x', title: 'No trips on this date', text: 'Use “Schedule trip” to add one. Trips appear on the public tracker immediately.' },
            columns: [
                { key: 'trip_code', label: 'Trip', sortable: true, lead: true, render: (t) => `<div class="fw-semibold text-nowrap">${escapeHtml(t.trip_code)}</div><div class="small text-muted">${escapeHtml(t.route?.route_code || '')}</div>` },
                { key: 'bus', label: 'Bus', sortable: true, sortValue: (t) => t.bus?.bus_number, render: (t) => busIdentity(t.bus?.bus_number, t.bus?.plate_number, { compact: true }) },
                { key: 'driver', label: 'Driver', sortable: true, sortValue: (t) => t.primary_driver?.full_name || '', render: (t) => t.primary_driver ? escapeHtml(t.primary_driver.full_name) : '<span class="text-muted">Not assigned</span>' },
                { key: 'route', label: 'Route', render: (t) => routeArrow(t.route) },
                { key: 'scheduled_departure', label: 'Scheduled', sortable: true, sortValue: (t) => parseTimestamp(t.scheduled_departure)?.getTime() ?? null, render: (t) => `<span class="fw-semibold">${escapeHtml(formatTime(t.scheduled_departure))}</span>` },
                { key: 'actual_departure', label: 'Departed', sortable: true, sortValue: (t) => parseTimestamp(t.actual_departure)?.getTime() ?? null, render: (t) => t.actual_departure ? escapeHtml(formatTime(t.actual_departure)) : '<span class="text-muted">—</span>' },
                { key: 'eta', label: 'Arrival', sortable: true, sortValue: (t) => parseTimestamp(t.actual_arrival || t.expected_arrival)?.getTime() ?? null, render: (t) => t.actual_arrival ? `${escapeHtml(formatTime(t.actual_arrival))} <span class="small text-muted">arrived</span>` : (t.expected_arrival ? `${escapeHtml(formatTime(t.expected_arrival))} <span class="small text-muted">est.</span>` : '<span class="small text-muted">Not configured</span>') },
                { key: 'status', label: 'Status', sortable: true, render: (t) => `${renderStatusBadge(t.status)}<div class="small text-muted mt-1 text-truncate" style="max-width:180px">${t.latest_terminal ? `Last: ${escapeHtml(t.latest_terminal.name)}` : (t.status === 'cancelled' ? 'Cancelled' : (t.status === 'scheduled' && minutesSince(t.scheduled_departure) > DEPARTURE_GRACE_MIN ? '<span class="text-warning">Departure not reported</span>' : 'No reports yet'))}</div>` },
                { key: 'actions', label: '', className: 'cell-actions', headClass: 'text-end', render: (t) => `
                    <button class="btn btn-ghost btn-icon btn-sm" data-trip-open="${escapeHtml(t.id)}" title="Open trip record" aria-label="Open trip record"><i class="bi bi-list-check"></i></button>
                    ${!FINISHED.includes(t.status) ? `<button class="btn btn-ghost btn-icon btn-sm text-danger" data-trip-cancel="${escapeHtml(t.id)}" title="Cancel trip" aria-label="Cancel trip"><i class="bi bi-x-circle"></i></button>` : ''}` },
            ],
            afterRender: (el) => {
                el.querySelectorAll('[data-trip-open]').forEach((b) => b.addEventListener('click', () => openTripDrawer(b.dataset.tripOpen)));
                el.querySelectorAll('[data-trip-cancel]').forEach((b) => b.addEventListener('click', () => cancelTrip(state.trips.find((t) => t.id === b.dataset.tripCancel))));
            },
        });

        state.dispatchesTable = new DataTable(document.getElementById('dispatches-table'), {
            searchKeys: (d) => [d.bus?.bus_number, d.bus?.plate_number, d.default_driver?.full_name, d.remarks].join(' '),
            searchPlaceholder: 'Search bus, plate or driver',
            filters: [{ key: 'status', label: 'All statuses', options: [{ value: 'active', label: 'Active' }, { value: 'completed', label: 'Completed' }, { value: 'cancelled', label: 'Cancelled' }], test: (d, v) => d.status === v }],
            defaultSort: { key: 'bus', dir: 'asc' },
            emptyState: { icon: 'bi-calendar2-plus', title: 'No bus dispatches on this date', text: 'A dispatch puts a bus into service for the day. Scheduling a trip creates one automatically.' },
            columns: [
                { key: 'bus', label: 'Bus', sortable: true, lead: true, sortValue: (d) => d.bus?.bus_number, render: (d) => busIdentity(d.bus?.bus_number, d.bus?.plate_number, { busType: d.bus?.bus_type }) },
                { key: 'driver', label: 'Default driver', render: (d) => d.default_driver ? escapeHtml(d.default_driver.full_name) : '<span class="text-muted">—</span>' },
                { key: 'trips', label: 'Trips', sortable: true, sortValue: (d) => d.trip_summary?.total || 0, render: (d) => `<strong>${d.trip_summary.total}</strong> <span class="small text-muted">· ${d.trip_summary.completed} done · ${d.trip_summary.open} open${d.trip_summary.cancelled ? ` · ${d.trip_summary.cancelled} cancelled` : ''}</span>` },
                { key: 'remarks', label: 'Remarks', render: (d) => d.remarks ? escapeHtml(d.remarks) : '<span class="text-muted">—</span>' },
                { key: 'status', label: 'Status', sortable: true, render: (d) => badge(d.status === 'active' ? 'In service' : d.status === 'completed' ? 'Completed' : 'Cancelled', d.status === 'active' ? 'info' : d.status === 'completed' ? 'success' : 'danger', { dot: true }) },
                { key: 'actions', label: '', className: 'cell-actions', headClass: 'text-end', render: (d) => d.status === 'active' ? `
                    <button class="btn btn-light btn-sm" data-dispatch-id="${escapeHtml(d.id)}" data-next="completed"><i class="bi bi-check2"></i>Complete</button>
                    <button class="btn btn-ghost btn-sm text-danger" data-dispatch-id="${escapeHtml(d.id)}" data-next="cancelled">Cancel</button>` : '' },
            ],
            afterRender: (el) => {
                el.querySelectorAll('[data-dispatch-id]').forEach((b) => b.addEventListener('click', () => setDispatchStatus(b.dataset.dispatchId, b.dataset.next)));
            },
        });
    }

    async function loadTrips({ silent = false } = {}) {
        if (!state.tripsTable) buildTripTables();
        const date = document.getElementById('ops-date').value || todayLocalDate();
        if (!silent) document.querySelector('#trips-table [data-dt-body]').innerHTML = `<tr><td colspan="9">${loadingState('Loading trips…')}</td></tr>`;

        const [trips, dispatches, routes] = await Promise.all([
            fetchAll(`/admin/trips?operating_date=${encodeURIComponent(date)}`),
            fetchAll(`/admin/dispatches?operating_date=${encodeURIComponent(date)}`),
            activeRoutes(),
        ]);
        state.trips = trips;
        state.dispatches = dispatches;

        // Fill the direction filter once routes are known
        const routeSel = document.querySelector('#trips-table [data-dt-filter="route"]');
        if (routeSel && routeSel.options.length === 1) {
            routes.forEach((r) => routeSel.add(new Option(`${r.origin_terminal.name} → ${r.destination_terminal.name}`, r.route_code)));
            state.tripsTable.opts.filters[1].options = routes.map((r) => ({ value: r.route_code, label: r.name }));
        }

        state.tripsTable.setRows(trips);
        state.dispatchesTable.setRows(dispatches);
        document.getElementById('count-trips').textContent = trips.length;
        document.getElementById('count-dispatches').textContent = dispatches.length;

        if (state.drawerTripId && document.getElementById('tripDrawer').classList.contains('show')) openTripDrawer(state.drawerTripId, { silent: true });
    }

    async function setDispatchStatus(id, next) {
        const d = state.dispatches.find((x) => x.id === id);
        const busLabel = d ? `Bus ${d.bus.bus_number}` : 'this bus';
        const res = await confirmDialog(next === 'completed'
            ? { title: 'Complete dispatch?', message: `Mark ${busLabel}'s dispatch for ${formatDateLong(d?.operating_date)} as completed.`, confirmText: 'Mark completed', tone: 'primary' }
            : { title: 'Cancel dispatch?', message: `${busLabel} will be taken out of service for ${formatDateLong(d?.operating_date)}.`, confirmText: 'Cancel dispatch', cancelText: 'Keep', tone: 'danger' });
        if (!res.confirmed) return;
        try {
            await apiRequest(`/admin/dispatches/${encodeURIComponent(id)}/status`, { method: 'PATCH', body: { status: next } });
            showToast(next === 'completed' ? 'Dispatch marked as completed.' : 'Dispatch cancelled.');
            await loadTrips();
            ctx.onMutated();
        } catch (err) {
            showToast(err.message || 'Could not update dispatch.', 'danger');
        }
    }

    async function loadFormOptions() {
        const [buses, routes, drivers] = await Promise.all([
            fetchAll('/admin/buses?status=active'),
            activeRoutes(),
            fetchAll('/admin/drivers?is_active=true'),
        ]);
        return { buses, routes, drivers };
    }

    const busOption = (b) => `<option value="${escapeHtml(b.id)}">Bus ${escapeHtml(b.bus_number)} · ${escapeHtml(b.plate_number)} · ${b.bus_type === 'ac' ? 'Aircon' : 'Non-aircon'}</option>`;

    async function openCreateDispatchModal() {
        const { buses, drivers } = await loadFormOptions();
        const defaultDate = document.getElementById('ops-date').value || todayLocalDate();
        ctx.openModal('New daily dispatch', `
            <form id="form-create-dispatch" novalidate>
                <div class="row g-3">
                    <div class="col-md-6">
                        <label class="form-label" for="dp-date">Operating date</label>
                        <input type="date" id="dp-date" name="operating_date" class="form-control" value="${escapeHtml(defaultDate)}" required>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label" for="dp-bus">Bus</label>
                        <select id="dp-bus" name="bus_id" class="form-select" required>
                            <option value="">Select an active bus…</option>${buses.map(busOption).join('')}
                        </select>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label" for="dp-driver">Default driver <span class="text-muted fw-normal">(optional)</span></label>
                        <select id="dp-driver" name="default_driver_id" class="form-select">
                            <option value="">None</option>${drivers.map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.full_name)}</option>`).join('')}
                        </select>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label" for="dp-remarks">Remarks <span class="text-muted fw-normal">(optional)</span></label>
                        <input type="text" id="dp-remarks" name="remarks" class="form-control" maxlength="500">
                    </div>
                </div>
                ${ctx.formFooter('Create dispatch')}
            </form>`, { subtitle: 'Puts a bus into service for one operating day' });

        ctx.bindForm('form-create-dispatch', async (fd) => {
            await apiRequest('/admin/dispatches', {
                method: 'POST',
                body: {
                    operating_date: fd.get('operating_date'),
                    bus_id: fd.get('bus_id'),
                    default_driver_id: fd.get('default_driver_id') || null,
                    remarks: fd.get('remarks') || null,
                },
            });
            ctx.closeModal();
            showToast('Dispatch created.');
            await loadTrips();
            ctx.onMutated();
        });
    }

    async function openCreateTripModal() {
        const { buses, routes, drivers } = await loadFormOptions();
        const defaultDate = document.getElementById('ops-date').value || todayLocalDate();
        ctx.openModal('Schedule a trip', `
            <form id="form-create-trip" novalidate>
                <div class="rt-notice is-info mb-3"><i class="bi bi-info-circle"></i><div>The bus's dispatch for the day is reused or created automatically. A bus can run several trips a day as long as their times don't overlap.</div></div>
                <div class="row g-3">
                    <div class="col-md-6">
                        <label class="form-label" for="tr-route">Route</label>
                        <select id="tr-route" name="route_id" class="form-select" required>
                            <option value="">Select direction…</option>
                            ${routes.map((r) => `<option value="${escapeHtml(r.id)}" data-total="${r.total_estimated_duration_minutes ?? ''}">${escapeHtml(r.origin_terminal.name)} → ${escapeHtml(r.destination_terminal.name)} (${escapeHtml(r.route_code)})</option>`).join('')}
                        </select>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label" for="tr-date">Operating date</label>
                        <input type="date" id="tr-date" name="operating_date" class="form-control" value="${escapeHtml(defaultDate)}" required>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label" for="tr-bus">Bus</label>
                        <select id="tr-bus" name="bus_id" class="form-select" required>
                            <option value="">Select an active bus…</option>${buses.map(busOption).join('')}
                        </select>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label" for="tr-driver">Driver</label>
                        <select id="tr-driver" name="primary_driver_id" class="form-select" required>
                            <option value="">Select a driver…</option>${drivers.map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.full_name)}</option>`).join('')}
                        </select>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label" for="tr-dep">Scheduled departure</label>
                        <input type="datetime-local" id="tr-dep" name="scheduled_departure" class="form-control" value="${escapeHtml(`${defaultDate}T08:00`)}" required>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label" for="tr-arr">Expected arrival <span class="text-muted fw-normal">(optional)</span></label>
                        <input type="datetime-local" id="tr-arr" name="expected_arrival" class="form-control">
                        <div class="form-text" id="tr-arr-help">Leave blank to calculate it from the route's segment times.</div>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label" for="tr-code">Trip code <span class="text-muted fw-normal">(optional)</span></label>
                        <input type="text" id="tr-code" name="trip_code" class="form-control" placeholder="Generated automatically">
                    </div>
                </div>
                ${ctx.formFooter('Schedule trip', { icon: 'bi-plus-lg' })}
            </form>`, { subtitle: 'Published to the public tracker as soon as it is saved' });

        const routeSel = document.getElementById('tr-route');
        routeSel.addEventListener('change', () => {
            const total = routeSel.selectedOptions[0]?.dataset.total;
            document.getElementById('tr-arr-help').textContent = total
                ? `Leave blank to calculate it from the route's segment times (${total} min end to end).`
                : 'This route has no complete segment times yet, so no arrival will be estimated unless you enter one.';
        });

        ctx.bindForm('form-create-trip', async (fd) => {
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
            ctx.closeModal();
            showToast('Trip scheduled and published to the live tracker.');
            await loadTrips();
            ctx.onMutated();
        });
    }

    async function cancelTrip(trip) {
        if (!trip) return;
        const res = await confirmDialog({
            title: `Cancel trip ${trip.trip_code}?`,
            message: 'Passengers will immediately see this trip as cancelled on the public tracker.',
            detailHtml: `<div class="rt-notice mb-3"><i class="bi bi-bus-front"></i><div><strong>Bus ${escapeHtml(trip.bus?.bus_number || '')}</strong> · ${escapeHtml(trip.route?.name || '')} · departs ${escapeHtml(formatTime(trip.scheduled_departure))}</div></div>`,
            input: { label: 'Reason for cancellation', placeholder: 'e.g. Mechanical breakdown before departure', required: true, minLength: 3, error: 'Please give a reason (at least 3 characters).' },
            confirmText: 'Cancel trip',
            cancelText: 'Keep trip',
            tone: 'danger',
        });
        if (!res.confirmed) return;
        try {
            await apiRequest(`/admin/trips/${encodeURIComponent(trip.id)}/cancel`, { method: 'POST', body: { cancellation_reason: res.value } });
            showToast(`Trip ${trip.trip_code} cancelled.`);
            if (ctx.section === 'trips') await loadTrips();
            if (state.drawerTripId === trip.id) openTripDrawer(trip.id, { silent: true });
            ctx.onMutated();
        } catch (err) {
            showToast(err.message || 'Could not cancel trip.', 'danger');
        }
    }

    /* ----------------------------------------------------------------------
     * Trip record drawer
     * -------------------------------------------------------------------- */
    async function openTripDrawer(tripId, { silent = false } = {}) {
        const el = document.getElementById('tripDrawer');
        if (!state.drawer) {
            state.drawer = window.bootstrap.Offcanvas.getOrCreateInstance(el);
            el.addEventListener('hidden.bs.offcanvas', () => { state.drawerTripId = null; });
        }
        state.drawerTripId = tripId;
        const body = document.getElementById('trip-drawer-body');
        if (!silent) {
            document.getElementById('trip-drawer-title').textContent = 'Trip record';
            document.getElementById('trip-drawer-subtitle').textContent = '';
            body.innerHTML = loadingState('Loading trip record…');
            state.drawer.show();
        }
        try {
            const res = await apiRequest(`/tracking/trips/${encodeURIComponent(tripId)}`);
            if (state.drawerTripId !== tripId) return;
            renderTripDrawer(res.data);
        } catch (err) {
            body.innerHTML = errorState(err.message || 'Could not load this trip.');
        }
    }

    function renderTripDrawer(data) {
        const trip = data.trip;
        const updates = (data.tracking_updates || []).slice().sort((a, b) => (parseTimestamp(a.event_time) - parseTimestamp(b.event_time)));
        const latest = updates.reduce((best, u) => {
            const score = Number(u.sequence_order) * 2 + (u.event_type === 'departure' ? 1 : 0);
            return !best || score > best.score ? { score, u } : best;
        }, null)?.u || null;
        const pseudoRow = {
            trip_status: trip.status,
            latest_sequence_order: latest ? latest.sequence_order : 0,
            latest_event_type: latest?.event_type || null,
            latest_event_time: latest?.event_time || null,
            eta_snapshot: data.eta_snapshot || [],
        };
        const stops = data.eta_snapshot || [];
        const gaps = stops.filter((s) => s.status === 'skipped').length;
        const late = updates.filter((u) => u.is_delayed_submission).length;
        const delays = data.delay_reports || [];
        const canCancel = !FINISHED.includes(trip.status);

        document.getElementById('trip-drawer-title').textContent = `Bus ${trip.bus.bus_number} · ${trip.trip_code}`;
        document.getElementById('trip-drawer-subtitle').textContent = `${trip.route.name} · ${formatDateLong(trip.operating_date)}`;

        document.getElementById('trip-drawer-body').innerHTML = `
            <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
                <div class="d-flex align-items-center gap-2 flex-wrap">${renderStatusBadge(trip.status)}<span class="small text-muted">${escapeHtml(stops.length ? describeLastReport(pseudoRow) : '')}${latest ? ` · ${escapeHtml(formatRelative(latest.event_time))}` : ''}</span></div>
                ${canCancel ? '<button class="btn btn-ghost btn-sm text-danger" id="drawer-cancel"><i class="bi bi-x-circle"></i>Cancel trip</button>' : ''}
            </div>
            ${trip.cancellation ? `<div class="rt-notice is-danger mb-3"><i class="bi bi-x-octagon"></i><div><strong>Cancelled</strong>${trip.cancellation.cancelled_at ? ` ${escapeHtml(formatDateTime(trip.cancellation.cancelled_at))}` : ''}${trip.cancellation.reason || trip.cancellation.cancellation_reason ? `<div>${escapeHtml(trip.cancellation.reason || trip.cancellation.cancellation_reason)}</div>` : ''}</div></div>` : ''}
            ${delays.filter((d) => d.status === 'active').map((d) => `<div class="rt-notice is-warning mb-3"><i class="bi bi-hourglass-split"></i><div><strong>Delay reported at ${escapeHtml(d.terminal?.name || 'a checkpoint')}</strong>${d.estimated_delay_minutes ? ` · about ${d.estimated_delay_minutes} min` : ''}<div>${escapeHtml(d.reason)}</div><div class="small text-muted">By ${escapeHtml(d.reported_by?.full_name || 'timekeeper')} · ${escapeHtml(formatRelative(d.reported_at))}</div></div></div>`).join('')}
            <div class="mb-3">${renderProgressBar(pseudoRow)}</div>

            <div class="row g-3 mb-3">
                <div class="col-sm-6">
                    <div class="rt-card h-100"><div class="rt-card-body">
                        <div class="rt-section-title"><i class="bi bi-bus-front"></i>Bus</div>
                        <dl class="rt-kv">
                            <dt>Number</dt><dd>${escapeHtml(trip.bus.bus_number)}</dd>
                            <dt>Plate</dt><dd><span class="rt-plate">${escapeHtml(trip.bus.plate_number)}</span></dd>
                            <dt>Type</dt><dd>${trip.bus.bus_type === 'ac' ? 'Aircon' : 'Non-aircon'}</dd>
                            <dt>Seats</dt><dd>${trip.bus.seat_capacity ?? '—'}</dd>
                        </dl>
                    </div></div>
                </div>
                <div class="col-sm-6">
                    <div class="rt-card h-100"><div class="rt-card-body">
                        <div class="rt-section-title"><i class="bi bi-person-vcard"></i>Driver</div>
                        <dl class="rt-kv">
                            <dt>Name</dt><dd>${trip.primary_driver ? escapeHtml(trip.primary_driver.full_name) : '<span class="text-muted">Not assigned</span>'}</dd>
                            <dt>License</dt><dd>${trip.primary_driver?.license_number ? `<code>${escapeHtml(trip.primary_driver.license_number)}</code>` : '—'}</dd>
                        </dl>
                    </div></div>
                </div>
                <div class="col-12">
                    <div class="rt-card"><div class="rt-card-body">
                        <div class="rt-section-title"><i class="bi bi-clock"></i>Schedule</div>
                        <dl class="rt-kv">
                            <dt>Route</dt><dd>${routeArrow(trip.route)} <span class="small text-muted">${escapeHtml(trip.route.route_code)}</span></dd>
                            <dt>Scheduled departure</dt><dd>${escapeHtml(formatTime(trip.scheduled_departure))}</dd>
                            <dt>Actual departure</dt><dd>${trip.actual_departure ? escapeHtml(formatTime(trip.actual_departure)) : '<span class="text-muted">Not reported</span>'}</dd>
                            <dt>Expected arrival</dt><dd>${trip.expected_arrival ? escapeHtml(formatTime(trip.expected_arrival)) : '<span class="text-muted">No segment times configured</span>'}</dd>
                            <dt>Actual arrival</dt><dd>${trip.actual_arrival ? escapeHtml(formatTime(trip.actual_arrival)) : '<span class="text-muted">—</span>'}</dd>
                        </dl>
                    </div></div>
                </div>
            </div>

            <div class="d-flex align-items-center justify-content-between mb-2">
                <h3 class="rt-section-title mb-0"><i class="bi bi-signpost-split"></i>Checkpoint progress</h3>
                <span class="small text-muted">${gaps ? `<span class="text-warning fw-semibold">${gaps} checkpoint${gaps === 1 ? '' : 's'} without a record</span>` : 'No gaps'}</span>
            </div>
            ${renderJourneyTimeline(stops, { tripStatus: trip.status, latestSeq: pseudoRow.latest_sequence_order, latestEvent: pseudoRow.latest_event_type, scheduledDeparture: trip.scheduled_departure })}

            <h3 class="rt-section-title mt-4 mb-2"><i class="bi bi-journal-check"></i>Checkpoint records <span class="text-muted fw-normal">· ${updates.length}${late ? ` · ${late} logged late` : ''}</span></h3>
            ${updates.length ? `
                <div class="rt-card"><div class="rt-table-scroll"><table class="rt-table is-stacking is-compact">
                    <thead><tr><th>Checkpoint</th><th>Event</th><th>Time</th><th>Recorded by</th></tr></thead>
                    <tbody>${updates.map((u) => `
                        <tr>
                            <td class="cell-lead" data-label=""><span class="text-muted small me-1">#${u.sequence_order}</span>${escapeHtml(u.terminal_name)}</td>
                            <td data-label="Event">${u.event_type === 'arrival' ? '<i class="bi bi-box-arrow-in-right text-primary"></i> Arrival' : '<i class="bi bi-box-arrow-right text-success"></i> Departure'}</td>
                            <td data-label="Time"><div class="rt-cell"><strong>${escapeHtml(formatTime(u.event_time))}</strong>
                                ${u.is_delayed_submission ? `<div class="small text-warning" title="${escapeHtml(u.delay_reason || '')}"><i class="bi bi-clock-history"></i> Logged ${escapeHtml(formatTime(u.recorded_at))}</div>` : ''}
                                ${u.has_been_corrected ? '<div class="small text-primary"><i class="bi bi-pencil"></i> Corrected</div>' : ''}</div></td>
                            <td data-label="Recorded by" class="small">${escapeHtml(u.recorded_by?.full_name || '—')}</td>
                        </tr>`).join('')}
                    </tbody></table></div></div>` : emptyState({ icon: 'bi-journal', title: 'No checkpoint records yet', text: 'Timekeepers record arrivals and departures as the bus passes their terminal.', compact: true })}

            ${delays.length ? `
                <h3 class="rt-section-title mt-4 mb-2"><i class="bi bi-hourglass-split"></i>Delay reports</h3>
                <ul class="rt-alerts rt-card">${delays.map((d) => `
                    <li class="rt-alert-item">
                        <span class="rt-alert-icon is-${d.status === 'active' ? 'warning' : 'success'}"><i class="bi ${d.status === 'active' ? 'bi-hourglass-split' : 'bi-check2'}"></i></span>
                        <div class="flex-grow-1 rt-min-0"><div class="rt-alert-title">${escapeHtml(d.terminal?.name || '—')}${d.estimated_delay_minutes ? ` · +${d.estimated_delay_minutes} min` : ''}</div><div class="rt-alert-text">${escapeHtml(d.reason)} · ${escapeHtml(formatDateTime(d.reported_at))}</div></div>
                        ${d.status === 'active' ? `<button class="btn btn-light btn-sm" data-drawer-resolve="${escapeHtml(d.id)}">Resolve</button>` : badge('Resolved', 'success')}
                    </li>`).join('')}
                </ul>` : ''}`;

        document.getElementById('drawer-cancel')?.addEventListener('click', () => cancelTrip(trip));
        document.querySelectorAll('[data-drawer-resolve]').forEach((b) => b.addEventListener('click', async () => {
            if (await resolveDelay(delays.find((d) => d.id === b.dataset.drawerResolve))) openTripDrawer(trip.id, { silent: true });
        }));
    }

    /* ======================================================================
     * Tracking Monitor
     * ==================================================================== */
    function buildTrackingTables() {
        state.freshTable = new DataTable(document.getElementById('trk-fresh-table'), {
            searchKeys: (r) => [r.row.bus_number, r.plate, r.row.trip_code, r.row.latest_terminal_name].join(' '),
            searchPlaceholder: 'Search bus, plate or trip',
            filters: [{
                key: 'health',
                label: 'All active trips',
                options: [
                    { value: 'attention', label: 'Needs attention' },
                    { value: 'ok', label: 'Reporting normally' },
                    { value: 'gaps', label: 'Has checkpoint gaps' },
                ],
                test: (r, v) => (v === 'attention' ? r.health.tone !== 'success' : v === 'ok' ? r.health.tone === 'success' : r.gaps > 0),
            }],
            defaultSort: { key: 'health', dir: 'asc' },
            rowKey: (r) => r.row.trip_id,
            onRowClick: (r) => openTripDrawer(r.row.trip_id),
            emptyState: { icon: 'bi-broadcast', title: 'No active trips right now', text: 'Trips that are scheduled to depart or on the road today are monitored here.' },
            columns: [
                { key: 'bus', label: 'Bus', lead: true, sortable: true, sortValue: (r) => r.row.bus_number, render: (r) => `${busIdentity(r.row.bus_number, r.plate, { compact: true })}<div class="small text-muted mt-1">${escapeHtml(r.row.trip_code)}</div>` },
                { key: 'route', label: 'Direction', render: (r) => `${escapeHtml(r.row.route_name)}<div class="small text-muted">Departs ${escapeHtml(formatTime(r.row.scheduled_departure))}</div>` },
                { key: 'last', label: 'Last report', sortable: true, sortValue: (r) => (r.lastAgo === null ? 1e9 : r.lastAgo), render: (r) => `${escapeHtml(describeLastReport(r.row))}<div class="small text-muted">${r.row.latest_event_time ? `${escapeHtml(formatRelative(r.row.latest_event_time))}${r.row.is_delayed_submission ? ' · logged late' : ''}` : 'No checkpoint reports yet'}</div>` },
                { key: 'next', label: 'Next checkpoint', render: (r) => r.next ? `${escapeHtml(r.next.terminal_name)}<div class="small text-muted">${r.next.estimated_arrival ? `ETA ${escapeHtml(formatTime(r.next.estimated_arrival))}` : 'No ETA configured'}</div>` : '<span class="text-muted">—</span>' },
                { key: 'gaps', label: 'Gaps', sortable: true, sortValue: (r) => -r.gaps, render: (r) => r.gaps ? badge(`${r.gaps} missing`, 'warning', { icon: 'bi-dash-circle' }) : '<span class="text-muted small">None</span>' },
                { key: 'health', label: 'Reporting', sortable: true, sortValue: (r) => r.health.rank, render: (r) => `${badge(r.health.label, r.health.tone, { dot: true })}<div class="small text-muted mt-1">${escapeHtml(r.health.detail)}</div>` },
            ],
        });

        state.termTable = new DataTable(document.getElementById('trk-terminals-table'), {
            searchKeys: (t) => [t.name, t.code, t.assigned_timekeeper?.full_name].join(' '),
            searchPlaceholder: 'Search terminal or timekeeper',
            filters: [{ key: 'staff', label: 'All terminals', options: [{ value: 'none', label: 'No timekeeper' }, { value: 'idle', label: 'No logs today' }], test: (t, v) => (v === 'none' ? !t.assigned_timekeeper : (t.arrivals_logged + t.departures_logged) === 0) }],
            defaultSort: { key: 'logs', dir: 'desc' },
            rowKey: (t) => t.terminal_id,
            pageSize: 20,
            columns: [
                { key: 'name', label: 'Terminal', lead: true, sortable: true, render: (t) => `<strong>${escapeHtml(t.name)}</strong> <span class="small text-muted">${escapeHtml(t.code)}</span>` },
                { key: 'tk', label: 'Timekeeper', sortable: true, sortValue: (t) => t.assigned_timekeeper?.full_name || '', render: (t) => t.assigned_timekeeper ? `${escapeHtml(t.assigned_timekeeper.full_name)}<div class="small text-muted">@${escapeHtml(t.assigned_timekeeper.username)}</div>` : badge('No timekeeper', 'warning', { icon: 'bi-exclamation-triangle' }) },
                { key: 'logs', label: 'Arrivals / departures', sortable: true, sortValue: (t) => t.arrivals_logged + t.departures_logged, render: (t) => `<strong>${t.arrivals_logged}</strong> / <strong>${t.departures_logged}</strong>` },
                { key: 'delayed_submissions', label: 'Late entries', sortable: true, render: (t) => t.delayed_submissions ? badge(String(t.delayed_submissions), 'info') : '<span class="text-muted">0</span>' },
                { key: 'corrected_updates', label: 'Corrected', sortable: true, render: (t) => String(t.corrected_updates ?? 0) },
                { key: 'active_delays', label: 'Active delays', sortable: true, render: (t) => t.active_delays ? badge(String(t.active_delays), 'warning') : '<span class="text-muted">0</span>' },
            ],
        });

        state.corrTable = new DataTable(document.getElementById('gov-corr-table'), {
            searchKeys: (c) => [c.trip?.trip_code, c.terminal?.name, c.requested_by?.full_name, c.reason].join(' '),
            searchPlaceholder: 'Search trip, terminal or timekeeper',
            filters: [{ key: 'status', label: 'All requests', options: [{ value: 'pending', label: 'Pending' }, { value: 'approved', label: 'Approved' }, { value: 'rejected', label: 'Rejected' }], test: (c, v) => c.status === v }],
            defaultSort: { key: 'status', dir: 'desc' },
            emptyState: { icon: 'bi-pencil-square', title: 'No correction requests', text: 'Timekeepers can ask to change a checkpoint time they recorded incorrectly.' },
            columns: [
                { key: 'trip', label: 'Checkpoint record', lead: true, render: (c) => `<strong>${escapeHtml(c.trip?.trip_code)}</strong><div class="small text-muted">${escapeHtml(c.terminal?.name)} · ${c.event_type === 'arrival' ? 'Arrival' : 'Departure'}</div>` },
                { key: 'change', label: 'Requested change', render: (c) => `<span class="text-decoration-line-through text-muted">${escapeHtml(formatTime(c.current_event_time))}</span> <i class="bi bi-arrow-right small"></i> <strong class="text-primary">${escapeHtml(formatTime(c.requested_event_time))}</strong>` },
                { key: 'reason', label: 'Reason', render: (c) => `${escapeHtml(c.reason)}<div class="small text-muted">${escapeHtml(c.requested_by?.full_name || '')} · ${escapeHtml(formatRelative(c.created_at))}</div>` },
                { key: 'status', label: 'Status', sortable: true, sortValue: (c) => (c.status === 'pending' ? 'z' : c.status), render: (c) => `${badge(c.status === 'pending' ? 'Pending' : c.status === 'approved' ? 'Approved' : 'Rejected', c.status === 'pending' ? 'warning' : c.status === 'approved' ? 'success' : 'danger', { dot: true })}${c.review_notes ? `<div class="small text-muted mt-1">${escapeHtml(c.review_notes)}</div>` : ''}` },
                { key: 'actions', label: '', className: 'cell-actions', headClass: 'text-end', render: (c) => c.status === 'pending' ? `
                    <button class="btn btn-success btn-sm" data-corr-approve="${escapeHtml(c.id)}"><i class="bi bi-check2"></i>Approve</button>
                    <button class="btn btn-ghost btn-sm text-danger" data-corr-reject="${escapeHtml(c.id)}">Reject</button>` : '' },
            ],
            afterRender: (el) => {
                el.querySelectorAll('[data-corr-approve]').forEach((b) => b.addEventListener('click', () => reviewCorrection(b.dataset.corrApprove, 'approve')));
                el.querySelectorAll('[data-corr-reject]').forEach((b) => b.addEventListener('click', () => reviewCorrection(b.dataset.corrReject, 'reject')));
            },
        });

        state.delayTable = new DataTable(document.getElementById('gov-delays-table'), {
            searchKeys: (d) => [d.trip?.trip_code, d.terminal?.name, d.reason, d.reported_by?.full_name].join(' '),
            searchPlaceholder: 'Search trip, terminal or reason',
            filters: [{ key: 'status', label: 'All reports', options: [{ value: 'active', label: 'Active' }, { value: 'resolved', label: 'Resolved' }], test: (d, v) => d.status === v }],
            defaultSort: { key: 'status', dir: 'asc' },
            onRowClick: (d) => openTripDrawer(d.trip.id),
            emptyState: { icon: 'bi-hourglass', title: 'No delay reports', text: 'Timekeepers file a delay report when a bus is held up at or near their terminal.' },
            columns: [
                { key: 'trip', label: 'Trip', lead: true, render: (d) => `<strong>${escapeHtml(d.trip?.trip_code)}</strong><div class="mt-1">${renderStatusBadge(d.trip?.status)}</div>` },
                { key: 'terminal', label: 'Reported at', render: (d) => `${escapeHtml(d.terminal?.name || '—')}<div class="small text-muted">${escapeHtml(d.reported_by?.full_name || '')} · ${escapeHtml(formatRelative(d.reported_at))}</div>` },
                { key: 'minutes', label: 'Est. delay', sortable: true, sortValue: (d) => d.estimated_delay_minutes || 0, render: (d) => (d.estimated_delay_minutes ? `<strong>+${d.estimated_delay_minutes} min</strong>` : '<span class="text-muted">—</span>') },
                { key: 'reason', label: 'Reason', render: (d) => escapeHtml(d.reason) },
                { key: 'status', label: 'Status', sortable: true, render: (d) => (d.status === 'active' ? badge('Active', 'warning', { dot: true }) : `${badge('Resolved', 'success', { dot: true })}${d.resolved_at ? `<div class="small text-muted mt-1">${escapeHtml(formatRelative(d.resolved_at))}</div>` : ''}`) },
                { key: 'actions', label: '', className: 'cell-actions', headClass: 'text-end', render: (d) => (d.status === 'active' ? `<button class="btn btn-light btn-sm" data-delay-resolve="${escapeHtml(d.id)}"><i class="bi bi-check2"></i>Resolve</button>` : '') },
            ],
            afterRender: (el) => {
                el.querySelectorAll('[data-delay-resolve]').forEach((b) => b.addEventListener('click', () => resolveDelay(state.delays.find((d) => d.id === b.dataset.delayResolve))));
            },
        });

        state.lateTable = new DataTable(document.getElementById('gov-late-table'), {
            searchKeys: (u) => [u.trip_code, u.terminal_name, u.recorded_by?.full_name, u.delay_reason].join(' '),
            searchPlaceholder: 'Search trip, terminal or timekeeper',
            defaultSort: { key: 'recorded_at', dir: 'desc' },
            onRowClick: (u) => openTripDrawer(u.trip_id),
            emptyState: { icon: 'bi-clock-history', title: 'No late entries', text: 'All checkpoint events were recorded as they happened.' },
            columns: [
                { key: 'trip', label: 'Checkpoint', lead: true, render: (u) => `<strong>${escapeHtml(u.trip_code)}</strong><div class="small text-muted">${escapeHtml(u.terminal_name)} · ${u.event_type === 'arrival' ? 'Arrival' : 'Departure'}</div>` },
                { key: 'event_time', label: 'Event time', sortable: true, sortValue: (u) => parseTimestamp(u.event_time)?.getTime(), render: (u) => `<strong>${escapeHtml(formatDateTime(u.event_time))}</strong>` },
                { key: 'recorded_at', label: 'Logged at', sortable: true, sortValue: (u) => parseTimestamp(u.recorded_at)?.getTime(), render: (u) => {
                    const lag = Math.round((parseTimestamp(u.recorded_at) - parseTimestamp(u.event_time)) / 60000);
                    return `${escapeHtml(formatDateTime(u.recorded_at))}${lag > 0 ? `<div class="small text-warning">${lag >= 60 ? `${Math.floor(lag / 60)} h ${lag % 60} min` : `${lag} min`} later</div>` : ''}`;
                } },
                { key: 'reason', label: 'Reason', render: (u) => escapeHtml(u.delay_reason || '—') },
                { key: 'by', label: 'Timekeeper', render: (u) => escapeHtml(u.recorded_by?.full_name || '—') },
            ],
        });
    }

    function tripHealth(row) {
        const pos = lastKnownPosition(row);
        const stops = row.eta_snapshot || [];
        const gaps = stops.filter((s) => s.status === 'skipped').length;
        const afterSeq = pos.kind === 'not_started' ? 0 : Number(pos.stop?.sequence_order || 0);
        const next = stops.find((s) => Number(s.sequence_order) > afterSeq && !s.actual_arrival && !s.actual_departure) || null;
        const lastAgo = row.latest_event_time ? minutesSince(row.latest_event_time) : null;

        let health;
        if (pos.kind === 'not_started') {
            const late = minutesSince(row.scheduled_departure);
            health = late > DEPARTURE_GRACE_MIN
                ? { tone: 'warning', label: 'Departure not reported', detail: `Due ${formatRelative(row.scheduled_departure)}`, rank: 1 }
                : { tone: 'neutral', label: 'Waiting to depart', detail: `Departs ${formatTime(row.scheduled_departure)}`, rank: 3 };
        } else if (next?.estimated_arrival) {
            const overdue = minutesSince(next.estimated_arrival);
            health = overdue > STALE_AFTER_ETA_MIN
                ? { tone: 'danger', label: 'Overdue', detail: `Expected at ${next.terminal_name} ${overdue} min ago`, rank: 0 }
                : { tone: 'success', label: 'On track', detail: lastAgo !== null ? `Last report ${lastAgo} min ago` : '', rank: 2 };
        } else if (lastAgo !== null && lastAgo > STALE_NO_ETA_MIN) {
            health = { tone: 'warning', label: 'No recent report', detail: `${lastAgo} min since last report`, rank: 1 };
        } else {
            health = { tone: 'success', label: 'Reporting', detail: next ? 'No segment time to estimate ETA' : '', rank: 2 };
        }
        if (row.trip_status === 'delayed' && health.tone === 'success') health = { ...health, tone: 'warning', label: 'Delayed', detail: 'Active delay report', rank: 1 };
        return { gaps, next, lastAgo, health };
    }

    async function loadTracking({ silent = false, sub = null } = {}) {
        if (!state.freshTable) buildTrackingTables();
        if (sub) showTrackingTab(sub);
        const date = todayLocalDate();
        if (!silent) document.getElementById('trk-summary').innerHTML = loadingState('Checking checkpoint reports…');

        const [feed, adminTrips, termRes, corrections, delays, late] = await Promise.all([
            fetchAll(`/public/trips?operating_date=${encodeURIComponent(date)}`),
            fetchAll(`/admin/trips?operating_date=${encodeURIComponent(date)}`),
            apiRequest(`/admin/reports/terminals?operating_date=${encodeURIComponent(date)}`),
            fetchAll('/admin/correction-requests'),
            fetchAll('/admin/delays'),
            apiRequest('/admin/tracking/delayed-submissions?per_page=100'),
        ]);
        const plates = new Map(adminTrips.map((t) => [t.id, t.bus?.plate_number]));
        const monitored = feed
            .filter((r) => !FINISHED.includes(r.trip_status))
            .map((row) => ({ row, plate: plates.get(row.trip_id) || row.plate_number, ...tripHealth(row) }));
        state.delays = delays;
        state.corrections = corrections;

        const attention = monitored.filter((m) => m.health.tone === 'danger' || m.health.tone === 'warning').length;
        const onRoad = monitored.filter((m) => lastKnownPosition(m.row).kind !== 'not_started').length;
        const gapTrips = monitored.filter((m) => m.gaps > 0).length;
        const pending = corrections.filter((c) => c.status === 'pending').length;
        const activeDelays = delays.filter((d) => d.status === 'active').length;
        const terminals = termRes.data?.terminals || [];
        const silentTerminals = terminals.filter((t) => t.assigned_timekeeper && (t.arrivals_logged + t.departures_logged) === 0).length;

        document.getElementById('trk-summary').innerHTML = [
            stat({ label: 'Trips monitored', value: monitored.length, icon: 'bi-broadcast', meta: `${onRoad} on the road` }),
            stat({ label: 'Need attention', value: attention, icon: 'bi-exclamation-triangle', tone: attention ? 'warning' : 'success', meta: 'Overdue or not reported' }),
            stat({ label: 'Checkpoint gaps', value: gapTrips, icon: 'bi-dash-circle', tone: gapTrips ? 'warning' : '', meta: 'Trips with a missing record' }),
            stat({ label: 'Corrections pending', value: pending, icon: 'bi-pencil-square', tone: pending ? 'info' : '', meta: 'Awaiting your review' }),
            stat({ label: 'Active delays', value: activeDelays, icon: 'bi-hourglass-split', tone: activeDelays ? 'warning' : '', meta: `${silentTerminals} staffed terminal${silentTerminals === 1 ? '' : 's'} with no logs today` }),
        ].join('');

        state.freshTable.setRows(monitored);
        state.termTable.setRows(terminals);
        state.corrTable.setRows(corrections);
        state.delayTable.setRows(delays);
        state.lateTable.setRows(late.data || []);
        document.getElementById('count-fresh').textContent = monitored.length;
        document.getElementById('count-corr').textContent = pending;
        document.getElementById('count-delays').textContent = activeDelays;
        document.getElementById('count-late').textContent = late.meta?.total ?? (late.data || []).length;
    }

    function showTrackingTab(sub) {
        const target = { corrections: '#gov-corr-pane', delays: '#gov-delays-pane', late: '#gov-delayed-sub-pane', terminals: '#trk-terminals-pane', freshness: '#trk-fresh-pane' }[sub];
        const btn = target && document.querySelector(`#sec-tracking [data-bs-target="${target}"]`);
        if (btn) window.bootstrap.Tab.getOrCreateInstance(btn).show();
    }

    async function reviewCorrection(id, action) {
        const c = state.corrections.find((x) => x.id === id);
        if (!c) return;
        const detail = `
            <div class="rt-notice mb-3"><i class="bi bi-pencil-square"></i><div>
                <strong>${escapeHtml(c.trip.trip_code)}</strong> · ${escapeHtml(c.terminal.name)} ${c.event_type}<br>
                <span class="text-decoration-line-through">${escapeHtml(formatDateTime(c.current_event_time))}</span> → <strong>${escapeHtml(formatDateTime(c.requested_event_time))}</strong>
                <div class="small text-muted mt-1">“${escapeHtml(c.reason)}” · ${escapeHtml(c.requested_by.full_name)}</div>
            </div></div>`;
        const res = await confirmDialog(action === 'approve'
            ? { title: 'Approve correction?', message: 'The checkpoint time will be updated. The original time is kept in the revision history.', detailHtml: detail, input: { label: 'Review note (optional)', placeholder: 'e.g. Verified with dispatcher log', required: false }, confirmText: 'Approve', tone: 'success' }
            : { title: 'Reject correction?', message: 'The recorded time stays as it is.', detailHtml: detail, input: { label: 'Reason for rejecting', placeholder: 'Explain why so the timekeeper can follow up', required: true, minLength: 3, error: 'Please give a reason (at least 3 characters).' }, confirmText: 'Reject', tone: 'danger' });
        if (!res.confirmed) return;
        try {
            await apiRequest(`/admin/correction-requests/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: { review_notes: res.value || null } });
            showToast(action === 'approve' ? 'Correction approved. The revision has been recorded.' : 'Correction request rejected.');
            await loadTracking({ silent: true });
            ctx.onMutated();
        } catch (err) {
            showToast(err.message || 'Could not review this request.', 'danger');
        }
    }

    async function resolveDelay(d) {
        if (!d) return false;
        const res = await confirmDialog({
            title: 'Resolve delay report?',
            message: `Mark the delay on ${d.trip?.trip_code} at ${d.terminal?.name || 'this checkpoint'} as resolved. The trip returns to its normal status.`,
            confirmText: 'Resolve delay',
            tone: 'primary',
        });
        if (!res.confirmed) return false;
        try {
            await apiRequest(`/tracking/delays/${encodeURIComponent(d.id)}/resolve`, { method: 'POST' });
            showToast('Delay resolved.');
            if (ctx.section === 'tracking') await loadTracking({ silent: true });
            if (ctx.section === 'trips') await loadTrips({ silent: true });
            ctx.onMutated();
            return true;
        } catch (err) {
            showToast(err.message || 'Could not resolve the delay.', 'danger');
            return false;
        }
    }

    /* ======================================================================
     * Announcements
     * ==================================================================== */
    async function loadAnnouncements() {
        const list = document.getElementById('announcements-list');
        if (!state.announcements.length) list.innerHTML = loadingState('Loading announcements…');
        state.announcements = await fetchAll('/admin/announcements');
        ['published', 'draft', 'archived'].forEach((s) => {
            document.getElementById(`count-ann-${s}`).textContent = state.announcements.filter((a) => a.status === s).length;
        });
        renderAnnouncements();
    }

    function renderAnnouncements() {
        document.querySelectorAll('#ann-tabs [data-ann-tab]').forEach((b) => b.classList.toggle('active', b.dataset.annTab === state.annTab));
        const items = state.announcements
            .filter((a) => a.status === state.annTab)
            .sort((x, y) => String(y.published_at || y.updated_at || y.created_at).localeCompare(String(x.published_at || x.updated_at || x.created_at)));
        const list = document.getElementById('announcements-list');

        if (!items.length) {
            const copy = {
                published: { icon: 'bi-megaphone', title: 'Nothing published', text: 'Published announcements appear as advisories at the top of the public site.' },
                draft: { icon: 'bi-file-earmark-text', title: 'No drafts', text: 'Save an announcement as a draft to finish it later.' },
                archived: { icon: 'bi-archive', title: 'No archived announcements', text: 'Archive announcements that no longer apply. They stay here for reference.' },
            }[state.annTab];
            list.innerHTML = `<div class="rt-card">${emptyState({ ...copy, action: state.annTab !== 'archived' ? '<button class="btn btn-primary btn-sm" data-ann-new><i class="bi bi-plus-lg"></i>New announcement</button>' : '' })}</div>`;
            list.querySelector('[data-ann-new]')?.addEventListener('click', () => openAnnouncementModal(null));
            return;
        }

        list.innerHTML = items.map((a) => {
            const m = categoryMeta(a.category);
            const expired = a.expires_at && parseTimestamp(a.expires_at) < new Date();
            const actions = [];
            actions.push(`<button class="btn btn-light btn-sm" data-ann-edit="${escapeHtml(a.id)}"><i class="bi bi-pencil"></i>Edit</button>`);
            if (a.status === 'draft') actions.push(`<button class="btn btn-primary btn-sm" data-ann-status="${escapeHtml(a.id)}" data-next="published"><i class="bi bi-send"></i>Publish</button>`);
            if (a.status === 'archived') actions.push(`<button class="btn btn-light btn-sm" data-ann-status="${escapeHtml(a.id)}" data-next="published"><i class="bi bi-send"></i>Republish</button>`);
            const more = [];
            if (a.status === 'published') more.push(`<li><button class="dropdown-item" data-ann-status="${escapeHtml(a.id)}" data-next="draft"><i class="bi bi-eye-slash"></i>Unpublish (move to drafts)</button></li>`);
            if (a.status !== 'archived') more.push(`<li><button class="dropdown-item" data-ann-status="${escapeHtml(a.id)}" data-next="archived"><i class="bi bi-archive"></i>Archive</button></li>`);
            if (a.status === 'archived') more.push(`<li><button class="dropdown-item" data-ann-status="${escapeHtml(a.id)}" data-next="draft"><i class="bi bi-file-earmark-text"></i>Move to drafts</button></li>`);
            if (a.status !== 'published') more.push(`<li><hr class="dropdown-divider"></li><li><button class="dropdown-item text-danger" data-ann-del="${escapeHtml(a.id)}"><i class="bi bi-trash"></i>Delete</button></li>`);

            return `
                <article class="rt-ann-card">
                    <span class="ann-icon cat-${escapeHtml(a.category)}"><i class="bi ${m.icon}"></i></span>
                    <div class="rt-min-0">
                        <div class="d-flex flex-wrap align-items-center gap-2 mb-1">
                            <span class="rt-badge cat-${escapeHtml(a.category)}">${escapeHtml(m.label)}</span>
                            ${expired ? badge('Expired', 'danger') : ''}
                        </div>
                        <h3 class="rt-ann-title">${escapeHtml(a.title)}</h3>
                        <p class="rt-ann-body">${escapeHtml(a.content)}</p>
                        <div class="rt-ann-meta">
                            <span><i class="bi bi-signpost-split me-1"></i>${a.route ? escapeHtml(a.route.name || a.route.route_code) : 'All routes'}${a.trip ? ` · ${escapeHtml(a.trip.trip_code)}` : ''}</span>
                            ${a.published_at && a.status === 'published' ? `<span><i class="bi bi-send me-1"></i>Published ${escapeHtml(formatDateTime(a.published_at))}</span>` : ''}
                            ${a.expires_at ? `<span><i class="bi bi-hourglass-bottom me-1"></i>${expired ? 'Expired' : 'Expires'} ${escapeHtml(formatDateTime(a.expires_at))}</span>` : ''}
                            <span><i class="bi bi-person me-1"></i>${escapeHtml(a.updated_by?.full_name || a.created_by?.full_name || '—')} · ${escapeHtml(formatRelative(a.updated_at || a.created_at))}</span>
                        </div>
                    </div>
                    <div class="rt-ann-actions">
                        ${actions.join('')}
                        ${more.length ? `<div class="dropdown"><button class="btn btn-ghost btn-icon btn-sm" data-bs-toggle="dropdown" aria-label="More actions"><i class="bi bi-three-dots"></i></button><ul class="dropdown-menu dropdown-menu-end">${more.join('')}</ul></div>` : ''}
                    </div>
                </article>`;
        }).join('');

        list.querySelectorAll('[data-ann-edit]').forEach((b) => b.addEventListener('click', () => openAnnouncementModal(state.announcements.find((a) => a.id === b.dataset.annEdit))));
        list.querySelectorAll('[data-ann-status]').forEach((b) => b.addEventListener('click', () => setAnnouncementStatus(b.dataset.annStatus, b.dataset.next)));
        list.querySelectorAll('[data-ann-del]').forEach((b) => b.addEventListener('click', () => deleteAnnouncement(b.dataset.annDel)));
    }

    async function setAnnouncementStatus(id, next) {
        const a = state.announcements.find((x) => x.id === id);
        const copy = {
            published: { title: 'Publish announcement?', message: 'It will appear on the public site straight away.', confirmText: 'Publish', tone: 'primary', toast: 'Announcement published.' },
            draft: { title: 'Move to drafts?', message: a?.status === 'published' ? 'It will be removed from the public site.' : 'You can edit and publish it later.', confirmText: 'Move to drafts', tone: 'primary', toast: 'Moved to drafts.' },
            archived: { title: 'Archive announcement?', message: a?.status === 'published' ? 'It will be removed from the public site and kept in the archive.' : 'It will be kept in the archive.', confirmText: 'Archive', tone: 'primary', toast: 'Announcement archived.' },
        }[next];
        const res = await confirmDialog({ ...copy, detailHtml: a ? `<div class="rt-notice mb-0"><i class="bi bi-megaphone"></i><div><strong>${escapeHtml(a.title)}</strong></div></div>` : '' });
        if (!res.confirmed) return;
        try {
            await apiRequest(`/admin/announcements/${encodeURIComponent(id)}/status`, { method: 'PATCH', body: { status: next } });
            showToast(copy.toast);
            state.annTab = next;
            await loadAnnouncements();
            ctx.onMutated();
        } catch (err) {
            showToast(err.message || 'Could not update the announcement.', 'danger');
        }
    }

    async function deleteAnnouncement(id) {
        const a = state.announcements.find((x) => x.id === id);
        const res = await confirmDialog({ title: 'Delete announcement?', message: 'This cannot be undone.', detailHtml: a ? `<div class="rt-notice mb-0"><i class="bi bi-trash"></i><div><strong>${escapeHtml(a.title)}</strong></div></div>` : '', confirmText: 'Delete', tone: 'danger' });
        if (!res.confirmed) return;
        try {
            await apiRequest(`/admin/announcements/${encodeURIComponent(id)}`, { method: 'DELETE' });
            showToast('Announcement deleted.');
            await loadAnnouncements();
        } catch (err) {
            showToast(err.message || 'Could not delete the announcement.', 'danger');
        }
    }

    async function openAnnouncementModal(a) {
        const isEdit = Boolean(a);
        const routes = await activeRoutes();
        ctx.openModal(isEdit ? 'Edit announcement' : 'New announcement', `
            <form id="form-ann" novalidate>
                <div class="mb-3">
                    <label class="form-label" for="ann-title">Title</label>
                    <input type="text" id="ann-title" name="title" class="form-control" maxlength="200" required value="${escapeHtml(a?.title || '')}" placeholder="e.g. Heavy rain advisory along Maco–Tagum">
                </div>
                <div class="mb-3">
                    <label class="form-label" for="ann-content">Message</label>
                    <textarea id="ann-content" name="content" class="form-control" rows="4" required placeholder="What should passengers know?">${escapeHtml(a?.content || '')}</textarea>
                </div>
                <div class="row g-3">
                    <div class="col-md-6">
                        <label class="form-label" for="ann-cat">Category</label>
                        <select id="ann-cat" name="category" class="form-select" required>
                            ${Object.entries(CATEGORY_META).map(([k, m]) => `<option value="${k}" ${a?.category === k ? 'selected' : ''}>${escapeHtml(m.label)}</option>`).join('')}
                        </select>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label" for="ann-route">Applies to</label>
                        <select id="ann-route" name="route_id" class="form-select">
                            <option value="">All routes</option>
                            ${routes.map((r) => `<option value="${escapeHtml(r.id)}" ${a?.route?.id === r.id ? 'selected' : ''}>${escapeHtml(r.origin_terminal.name)} → ${escapeHtml(r.destination_terminal.name)}</option>`).join('')}
                        </select>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label" for="ann-exp">Expires <span class="text-muted fw-normal">(optional)</span></label>
                        <input type="datetime-local" id="ann-exp" name="expires_at" class="form-control" value="${escapeHtml(a?.expires_at ? toLocalDateTimeInputValue(a.expires_at) : '')}">
                        <div class="form-text">Hidden from the public site after this time.</div>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label" for="ann-status">Status</label>
                        <select id="ann-status" name="status" class="form-select" required>
                            <option value="draft" ${a?.status === 'draft' || !a ? 'selected' : ''}>Draft (not visible)</option>
                            <option value="published" ${a?.status === 'published' ? 'selected' : ''}>Published (visible now)</option>
                            ${isEdit ? `<option value="archived" ${a?.status === 'archived' ? 'selected' : ''}>Archived</option>` : ''}
                        </select>
                    </div>
                </div>
                ${a?.trip ? `<div class="form-text mt-2"><i class="bi bi-link-45deg"></i>Linked to trip ${escapeHtml(a.trip.trip_code)}.</div>` : ''}
                ${ctx.formFooter(isEdit ? 'Save changes' : 'Save announcement')}
            </form>`, { subtitle: isEdit ? `Last changed ${formatDateTime(a.updated_at || a.created_at)}` : 'Shown as a service advisory on the public site when published' });

        ctx.bindForm('form-ann', async (fd) => {
            const body = {
                title: fd.get('title'),
                content: fd.get('content'),
                category: fd.get('category'),
                status: fd.get('status'),
                route_id: fd.get('route_id') || null,
                expires_at: fd.get('expires_at') ? localDateTimeInputToIso(fd.get('expires_at')) : null,
            };
            if (isEdit) body.trip_id = a.trip?.id || null;
            await apiRequest(isEdit ? `/admin/announcements/${encodeURIComponent(a.id)}` : '/admin/announcements', { method: isEdit ? 'PUT' : 'POST', body });
            ctx.closeModal();
            showToast(isEdit ? 'Announcement updated.' : body.status === 'published' ? 'Announcement published.' : 'Draft saved.');
            state.annTab = body.status;
            await loadAnnouncements();
            ctx.onMutated();
        });
    }

    /* ======================================================================
     * Wiring
     * ==================================================================== */
    function bind() {
        document.getElementById('ops-date').addEventListener('change', () => loadTrips());
        document.getElementById('btn-new-dispatch').addEventListener('click', (e) => withBusyOpen(e.currentTarget, openCreateDispatchModal));
        document.getElementById('btn-new-trip').addEventListener('click', (e) => withBusyOpen(e.currentTarget, openCreateTripModal));
        document.getElementById('btn-gov-refresh').addEventListener('click', () => loadTracking());
        document.getElementById('btn-new-announcement').addEventListener('click', () => openAnnouncementModal(null));
        document.querySelectorAll('#ann-tabs [data-ann-tab]').forEach((b) => b.addEventListener('click', () => { state.annTab = b.dataset.annTab; renderAnnouncements(); }));
    }

    async function withBusyOpen(btn, fn) {
        btn.disabled = true;
        try { await fn(); } catch (err) { showToast(err.message || 'Could not open the form.', 'danger'); } finally { btn.disabled = false; }
    }

    return { bind, loadTrips, loadTracking, loadAnnouncements, openTripDrawer };
}
