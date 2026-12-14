/**
 * Admin › Dispatches & Trips
 * - Trips table (search, filter, sort, pagination) with live ETA/last report
 *   merged from the public tracking feed
 * - Daily dispatches table (complete / cancel)
 * - Schedule-a-trip and new-dispatch modals
 * - Trip drawer: details, checkpoint timeline, direct time corrections,
 *   delay reports and cancellation
 */

import {
    apiRequest,
    escapeHtml,
    formatDateTime,
    formatDuration,
    formatErrorDetails,
    formatLongDate,
    formatTime,
    localDateTimeInputToIso,
    minutesBetween,
    renderBusTypeBadge,
    renderPlate,
    renderStatusBadge,
    showToast,
    todayLocalDate,
    toLocalDateTimeInputValue,
} from './api.js';
import { bindTabs, confirmDialog, createTable, errorState, skeletonBlock, withBusy } from './ui.js';
import { arrivalEstimate, describeLastReport } from './tracking-model.js';
import { feedIndex, fetchFeed, routeArrow, routeArrowText, setCount, statTile, statusGroup } from './admin-shared.js';

const STATUS_ORDER = { delayed: 0, in_transit: 1, departed: 1, arrived: 2, scheduled: 3, completed: 4, cancelled: 5 };

export function createAdminOpsModule(ctx) {
    const dateInput = document.getElementById('ops-date');
    dateInput.value = todayLocalDate();
    dateInput.addEventListener('change', () => load());
    document.getElementById('btn-new-dispatch').addEventListener('click', () => openCreateDispatchModal());
    document.getElementById('btn-new-trip').addEventListener('click', () => openCreateTripModal());
    document.getElementById('btn-sample-generate').addEventListener('click', () => generateSampleDay());
    document.getElementById('btn-sample-remove').addEventListener('click', () => removeSampleDay());
    bindTabs(document.getElementById('ops-tabs'));

    const drawerEl = document.getElementById('trip-drawer');
    const drawer = window.bootstrap.Offcanvas.getOrCreateInstance(drawerEl);
    let drawerTripId = null;
    drawerEl.addEventListener('hidden.bs.offcanvas', () => { drawerTripId = null; });

    let feedById = new Map();

    const tripsTable = createTable(document.getElementById('ops-pane-trips'), {
        colspan: 7,
        pageSize: 20,
        countNoun: 'trips',
        empty: { icon: 'bi-calendar2-x', title: 'No trips on this date', text: 'Use “Schedule a trip” to add one.' },
        searchText: (t) => [t.trip_code, t.bus.bus_number, t.bus.plate_number, t.primary_driver?.full_name, t.route.name].join(' '),
        filters: {
            route: (t, v) => t.route.route_code === v,
            status: (t, v) => statusGroup(t.status) === v,
        },
        sorters: {
            code: (t) => t.trip_code,
            bus: (t) => t.bus.bus_number,
            departure: (t) => t.actual_departure || t.scheduled_departure,
            arrival: (t) => arrivalFor(t).time,
            status: (t) => STATUS_ORDER[t.status] ?? 9,
        },
        defaultSort: { key: 'departure', dir: 'asc' },
        renderRow: tripRow,
        onRendered: (body) => {
            body.querySelectorAll('tr[data-trip]').forEach((tr) => {
                tr.addEventListener('click', (e) => {
                    if (e.target.closest('button')) return;
                    openTripDrawer(tr.getAttribute('data-trip'));
                });
            });
            body.querySelectorAll('[data-view-trip]').forEach((b) => b.addEventListener('click', () => openTripDrawer(b.getAttribute('data-view-trip'))));
            body.querySelectorAll('[data-cancel-trip]').forEach((b) => b.addEventListener('click', () => {
                const t = tripsTable.rows.find((x) => x.id === b.getAttribute('data-cancel-trip'));
                if (t) cancelTrip(t);
            }));
        },
    });

    const dispatchTable = createTable(document.getElementById('ops-pane-dispatches'), {
        colspan: 6,
        pageSize: 20,
        countNoun: 'dispatches',
        empty: { icon: 'bi-calendar2-week', title: 'No dispatches on this date', text: 'Scheduling a trip creates the bus’s dispatch automatically.' },
        searchText: (d) => [d.bus.bus_number, d.bus.plate_number, d.default_driver?.full_name, d.remarks].join(' '),
        filters: { status: (d, v) => d.status === v },
        sorters: {
            bus: (d) => d.bus.bus_number,
            driver: (d) => d.default_driver?.full_name || '',
            trips: (d) => d.trip_summary?.total || 0,
            status: (d) => d.status,
        },
        defaultSort: { key: 'bus', dir: 'asc' },
        renderRow: dispatchRow,
        onRendered: (body) => {
            body.querySelectorAll('[data-dispatch-status]').forEach((b) => b.addEventListener('click', () => {
                const d = dispatchTable.rows.find((x) => x.id === b.getAttribute('data-dispatch-status'));
                if (d) changeDispatchStatus(d, b.getAttribute('data-next'), b);
            }));
        },
    });

    // ---------------------------------------------------------------- Loading
    async function load({ silent = false } = {}) {
        const date = dateInput.value || todayLocalDate();
        if (!silent) {
            tripsTable.setLoading();
            dispatchTable.setLoading();
        }
        const q = encodeURIComponent(date);
        let trips;
        let dispatches;
        let feed;
        try {
            [trips, dispatches, feed] = await Promise.all([
                apiRequest(`/admin/trips?operating_date=${q}&per_page=100`),
                apiRequest(`/admin/dispatches?operating_date=${q}&per_page=100`),
                fetchFeed(date).catch(() => []),
            ]);
        } catch (err) {
            tripsTable.setError(formatErrorDetails(err));
            dispatchTable.setError(formatErrorDetails(err));
            throw err;
        }
        feedById = feedIndex(feed);
        const tripRows = trips.data || [];
        const dispatchRows = dispatches.data || [];
        tripsTable.setRows(tripRows);
        dispatchTable.setRows(dispatchRows);
        setCount('ops-count-trips', tripRows.length);
        setCount('ops-count-dispatches', dispatchRows.length);
        renderKpis(tripRows, dispatchRows);

        if (drawerTripId && silent) openTripDrawer(drawerTripId, { quiet: true });
    }

    function renderKpis(trips, dispatches) {
        const by = (fn) => trips.filter(fn).length;
        document.getElementById('ops-kpis').innerHTML = [
            statTile({ label: 'Trips', value: trips.length, icon: 'bi-signpost', foot: `${dispatches.length} bus${dispatches.length === 1 ? '' : 'es'} dispatched` }),
            statTile({ label: 'Waiting to depart', value: by((t) => t.status === 'scheduled'), icon: 'bi-hourglass' }),
            statTile({ label: 'On the road', value: by((t) => statusGroup(t.status) === 'active'), icon: 'bi-broadcast', tone: 'success' }),
            statTile({ label: 'Delayed', value: by((t) => t.status === 'delayed'), icon: 'bi-hourglass-split', tone: by((t) => t.status === 'delayed') ? 'warning' : '' }),
            statTile({ label: 'Completed', value: by((t) => t.status === 'completed'), icon: 'bi-flag', foot: `${by((t) => t.status === 'cancelled')} cancelled` }),
        ].join('');
    }

    /** Best arrival time: actual, live estimate (feed), or planned (before departure). */
    function arrivalFor(t) {
        if (t.actual_arrival) return { time: t.actual_arrival, kind: 'actual' };
        const f = feedById.get(String(t.id));
        if (f) return arrivalEstimate(f);
        return t.status === 'scheduled' && t.expected_arrival ? { time: t.expected_arrival, kind: 'planned' } : { time: null, kind: null };
    }

    function tripRow(t) {
        const f = feedById.get(String(t.id));
        const arr = arrivalFor(t);
        const finished = ['completed', 'cancelled'].includes(t.status);
        const arrLbl = { actual: 'arrived', estimate: 'estimated', planned: 'planned' }[arr.kind] || '';
        const last = f ? describeLastReport(f, formatTime) : (t.latest_terminal ? `At ${t.latest_terminal.name}` : 'Not yet departed');
        return `
            <tr class="is-clickable" data-trip="${escapeHtml(t.id)}">
                <td data-label="Trip">
                    <div class="rt-cell-title rt-code">${escapeHtml(t.trip_code)}</div>
                    <div class="rt-cell-sub">${routeArrow(t.route)}</div>
                </td>
                <td data-label="Bus">
                    <div class="rt-cell-title d-flex align-items-center gap-2">Bus ${escapeHtml(t.bus.bus_number)} ${renderPlate(t.bus.plate_number)}</div>
                    <div class="rt-cell-sub">${t.primary_driver ? escapeHtml(t.primary_driver.full_name) : 'No driver assigned'}</div>
                </td>
                <td data-label="Departure">
                    <div class="rt-cell-title">${escapeHtml(formatTime(t.actual_departure || t.scheduled_departure))}</div>
                    <div class="rt-cell-sub">${t.actual_departure ? `Scheduled ${escapeHtml(formatTime(t.scheduled_departure))}` : 'Scheduled'}</div>
                </td>
                <td data-label="Arrival">
                    <div class="rt-cell-title">${arr.time ? escapeHtml(formatTime(arr.time)) : '<span class="rt-subtle">—</span>'}</div>
                    <div class="rt-cell-sub">${arr.time ? arrLbl : (t.status === 'cancelled' ? '' : 'No estimate')}</div>
                </td>
                <td data-label="Status">${renderStatusBadge(t.status)}</td>
                <td data-label="Last report"><span class="rt-small">${escapeHtml(last)}</span></td>
                <td class="text-end">
                    <div class="rt-actions">
                        <button class="btn btn-ghost btn-sm" data-view-trip="${escapeHtml(t.id)}"><i class="bi bi-list-check"></i>Details</button>
                        ${finished ? '' : `<button class="btn btn-icon btn-sm btn-ghost-danger" data-cancel-trip="${escapeHtml(t.id)}" title="Cancel trip" aria-label="Cancel trip ${escapeHtml(t.trip_code)}"><i class="bi bi-x-circle"></i></button>`}
                    </div>
                </td>
            </tr>`;
    }

    function dispatchRow(d) {
        const tone = { active: 'info', completed: 'success', cancelled: 'cancelled' }[d.status] || 'neutral';
        const s = d.trip_summary || { total: 0, completed: 0, open: 0 };
        return `
            <tr>
                <td data-label="Bus">
                    <div class="rt-cell-title d-flex align-items-center gap-2">Bus ${escapeHtml(d.bus.bus_number)} ${renderPlate(d.bus.plate_number)}</div>
                    <div class="rt-cell-sub">${renderBusTypeBadge(d.bus.bus_type)}</div>
                </td>
                <td data-label="Default driver">${d.default_driver ? escapeHtml(d.default_driver.full_name) : '<span class="rt-subtle">—</span>'}</td>
                <td data-label="Trips"><strong>${s.total}</strong> <span class="rt-muted rt-small">· ${s.completed} done · ${s.open} open</span></td>
                <td data-label="Status"><span class="rt-badge is-${tone}">${escapeHtml(d.status.charAt(0).toUpperCase() + d.status.slice(1))}</span></td>
                <td data-label="Remarks" class="rt-small">${d.remarks ? escapeHtml(d.remarks) : '<span class="rt-subtle">—</span>'}</td>
                <td class="text-end">
                    ${d.status === 'active' ? `
                        <div class="rt-actions">
                            <button class="btn btn-secondary btn-sm" data-dispatch-status="${escapeHtml(d.id)}" data-next="completed"><i class="bi bi-check2"></i>Complete</button>
                            <button class="btn btn-ghost-danger btn-sm" data-dispatch-status="${escapeHtml(d.id)}" data-next="cancelled">Cancel</button>
                        </div>` : ''}
                </td>
            </tr>`;
    }

    // ---------------------------------------------------------------- Mutations
    async function changeDispatchStatus(d, next, button) {
        const cancelling = next === 'cancelled';
        const ok = await confirmDialog({
            title: cancelling ? `Cancel Bus ${d.bus.bus_number}'s dispatch?` : `Complete Bus ${d.bus.bus_number}'s dispatch?`,
            bodyHtml: cancelling
                ? '<p class="mb-0">The bus is taken off today’s operation. Open trips on this dispatch must be cancelled separately.</p>'
                : '<p class="mb-0">Mark the bus as done for the day.</p>',
            confirmLabel: cancelling ? 'Cancel dispatch' : 'Complete dispatch',
            tone: cancelling ? 'danger' : 'primary',
        });
        if (!ok) return;
        await withBusy(button, async () => {
            try {
                await apiRequest(`/admin/dispatches/${encodeURIComponent(d.id)}/status`, { method: 'PATCH', body: { status: next } });
                showToast(cancelling ? 'Dispatch cancelled.' : 'Dispatch completed.');
                await load({ silent: true });
                ctx.onDataMutated();
            } catch (err) {
                showToast(formatErrorDetails(err), 'danger');
            }
        });
    }

    async function cancelTrip(t) {
        const res = await confirmDialog({
            title: `Cancel trip ${t.trip_code}?`,
            bodyHtml: `
                <div class="rt-confirm-summary mb-2">
                    <div><strong>Bus ${escapeHtml(t.bus.bus_number)}</strong> · ${escapeHtml(routeArrowText(t.route))}</div>
                    <div class="rt-small rt-muted">Departs ${escapeHtml(formatDateTime(t.scheduled_departure))}</div>
                </div>
                <p class="rt-small rt-muted mb-0">The trip is shown as cancelled on the public site right away, with your reason.</p>`,
            confirmLabel: 'Cancel trip',
            tone: 'danger',
            input: { label: 'Reason for passengers', placeholder: 'e.g. Mechanical issue found before departure', required: true, minLength: 3 },
        });
        if (!res) return;
        try {
            await apiRequest(`/admin/trips/${encodeURIComponent(t.id)}/cancel`, { method: 'POST', body: { cancellation_reason: res.text } });
            showToast(`Trip ${t.trip_code} cancelled.`);
            await load({ silent: true });
            if (drawerTripId === t.id) openTripDrawer(t.id, { quiet: true });
            ctx.onDataMutated();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    }

    // ---------------------------------------------------------------- Sample data
    async function generateSampleDay() {
        const date = dateInput.value || todayLocalDate();
        const ok = await confirmDialog({
            title: `Generate a sample day for ${formatLongDate(date)}?`,
            bodyHtml: `<p class="mb-2">Creates realistic trips on every active route, leaving <strong>every hour from 5:00 AM to 5:00 PM</strong>, using free active buses and drivers.</p>
                <ul class="rt-small mb-2 ps-3">
                    <li>Checkpoint times are filled in up to the current time, so some trips are finished, some are on the road and later ones wait to depart.</li>
                    <li>Events are recorded under each terminal's timekeeper and one trip gets a delay report.</li>
                    <li>Buses that already have a real dispatch that day are left alone.</li>
                </ul>
                <p class="mb-0 rt-small rt-muted">Sample dispatches are labelled <strong>[Sample data]</strong> and can be removed with “Remove sample data”. They are visible on the public site like real trips.</p>`,
            confirmLabel: 'Generate sample day',
            tone: 'primary',
        });
        if (!ok) return;
        let routes = [];
        try {
            routes = ((await apiRequest('/admin/routes?is_active=true&per_page=50')).data || []).filter((r) => r.is_active !== false);
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
            return;
        }
        let made = 0;
        let skipped = 0;
        const errors = [];
        const reasons = [];
        showToast('Generating sample trips…', 'info');
        for (const r of routes) {
            try {
                const res = await apiRequest('/admin/sample-data', { method: 'POST', body: { operating_date: date, route_id: r.id } });
                made += res.data?.created_trips || 0;
                skipped += res.data?.skipped_slots || 0;
                if (res.data?.skip_reason) reasons.push(`${r.route_code}: ${res.data.skip_reason}`);
            } catch (err) {
                errors.push(`${r.route_code}: ${formatErrorDetails(err)}`);
            }
        }
        if (errors.length) showToast(errors.join(' · '), 'danger');
        if (!made && !errors.length) {
            showToast(!routes.length
                ? 'No sample trips were created: there are no active routes.'
                : `No sample trips were created for ${formatLongDate(date)}.${reasons.length ? ` Reason — ${reasons.join(' · ')}` : ''}`, 'warning');
        } else if (made && reasons.length) {
            showToast(`Some hours were left empty. ${reasons.join(' · ')}`, 'warning');
        }
        if (made) showToast(`Created ${made} sample trip${made === 1 ? '' : 's'}${skipped ? `. ${skipped} hourly slot${skipped === 1 ? ' was' : 's were'} left empty because no bus was free` : ''}.`, skipped ? 'warning' : 'success');
        await load({ silent: true });
        ctx.onDataMutated();
    }

    async function removeSampleDay() {
        const date = dateInput.value || todayLocalDate();
        const ok = await confirmDialog({
            title: `Remove sample data on ${formatLongDate(date)}?`,
            bodyHtml: '<p class="mb-0">Deletes every dispatch labelled <strong>[Sample data]</strong> on this date, with all of its trips, checkpoint events and delay reports. Real dispatches are not touched.</p>',
            confirmLabel: 'Remove sample data',
            tone: 'danger',
        });
        if (!ok) return;
        try {
            const res = await apiRequest(`/admin/sample-data?operating_date=${encodeURIComponent(date)}`, { method: 'DELETE' });
            showToast(res.data?.removed_trips ? `Removed ${res.data.removed_trips} sample trip${res.data.removed_trips === 1 ? '' : 's'}.` : 'There was no sample data on this date.', res.data?.removed_trips ? 'success' : 'info');
            await load({ silent: true });
            ctx.onDataMutated();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    }

    // ---------------------------------------------------------------- Availability helpers
    const busLabel = (b) => `Bus ${b.bus_number} · ${b.plate_number} · ${b.bus_type === 'ac' ? 'Aircon' : 'Non-aircon'}`;

    /**
     * Re-renders a <select>'s options. Items that are taken are disabled and greyed out,
     * with the reason in the label. Keeps the current choice if it is still available.
     */
    function fillSelect(select, items, { placeholder, labelOf, takenOf }) {
        const current = select.value;
        select.innerHTML = `<option value="">${escapeHtml(placeholder)}</option>` + items.map((it) => {
            const taken = takenOf(it);
            return `<option value="${escapeHtml(it.id)}"${taken ? ' disabled' : ''}>${escapeHtml(labelOf(it))}${taken ? ` — ${escapeHtml(taken)}` : ''}</option>`;
        }).join('');
        const keep = items.find((it) => it.id === current && !takenOf(it));
        select.value = keep ? current : '';
        select.dispatchEvent(new Event('rt:options'));
    }

    async function fetchDay(date, what) {
        const q = encodeURIComponent(date);
        const res = await apiRequest(`/admin/${what}?operating_date=${q}&per_page=100`);
        return res.data || [];
    }

    async function openCreateDispatchModal() {
        let buses;
        let drivers;
        try {
            [buses, drivers] = await Promise.all([
                apiRequest('/admin/buses?status=active&per_page=100'),
                apiRequest('/admin/drivers?is_active=true&per_page=100'),
            ]);
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
            return;
        }
        const body = ctx.openModal('New daily dispatch', `
            <form novalidate>
                <p class="rt-small rt-muted">Puts a bus into service for a day. Scheduling a trip also creates the dispatch automatically, so this is only needed to plan ahead.</p>
                <div class="rt-form-grid">
                    <div>
                        <label class="form-label" for="dsp-date">Operating date</label>
                        <input type="date" id="dsp-date" name="operating_date" class="form-control" value="${escapeHtml(dateInput.value || todayLocalDate())}" required>
                    </div>
                    <div>
                        <label class="form-label" for="dsp-bus">Bus</label>
                        <select id="dsp-bus" name="bus_id" class="form-select" required></select>
                        <div class="form-text">Buses already dispatched on this date are greyed out.</div>
                    </div>
                    <div>
                        <label class="form-label" for="dsp-driver">Default driver <span class="rt-optional">(optional)</span></label>
                        <select id="dsp-driver" name="default_driver_id" class="form-select"></select>
                    </div>
                    <div>
                        <label class="form-label" for="dsp-remarks">Remarks <span class="rt-optional">(optional)</span></label>
                        <input type="text" id="dsp-remarks" name="remarks" class="form-control" maxlength="500">
                    </div>
                </div>
                <div class="rt-form-actions">
                    <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
                    <button type="submit" class="btn btn-primary">Create dispatch</button>
                </div>
            </form>`);
        const dspBus = body.querySelector('#dsp-bus');
        const dspDriver = body.querySelector('#dsp-driver');
        const dspDate = body.querySelector('#dsp-date');
        const refreshDispatchChoices = async () => {
            let dayDispatches = [];
            try {
                dayDispatches = dspDate.value ? (await fetchDay(dspDate.value, 'dispatches')).filter((d) => d.status !== 'cancelled') : [];
            } catch { /* availability is a hint; the API still validates */ }
            const busTaken = new Map(dayDispatches.map((d) => [d.bus?.id, 'already dispatched']));
            const driverTaken = new Map(dayDispatches.filter((d) => d.default_driver).map((d) => [d.default_driver.id, `driving Bus ${d.bus?.bus_number}`]));
            fillSelect(dspBus, buses.data || [], { placeholder: 'Select a bus…', labelOf: busLabel, takenOf: (b) => busTaken.get(b.id) });
            fillSelect(dspDriver, drivers.data || [], { placeholder: 'None', labelOf: (d) => d.full_name, takenOf: (d) => driverTaken.get(d.id) });
        };
        dspDate.addEventListener('change', refreshDispatchChoices);
        await refreshDispatchChoices();

        body.querySelector('form').addEventListener('submit', async (e) => {
            e.preventDefault();
            if (!e.target.reportValidity()) return;
            const fd = new FormData(e.target);
            await withBusy(e.submitter, async () => {
                try {
                    await apiRequest('/admin/dispatches', {
                        method: 'POST',
                        body: {
                            operating_date: fd.get('operating_date'),
                            bus_id: fd.get('bus_id'),
                            default_driver_id: fd.get('default_driver_id') || null,
                            remarks: String(fd.get('remarks') || '').trim() || null,
                        },
                    });
                    ctx.closeModal();
                    showToast('Dispatch created.');
                    await load({ silent: true });
                    ctx.onDataMutated();
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    }

    async function openCreateTripModal() {
        let buses;
        let routes;
        let drivers;
        try {
            [buses, routes, drivers] = await Promise.all([
                apiRequest('/admin/buses?status=active&per_page=100'),
                apiRequest('/admin/routes?is_active=true&per_page=100'),
                apiRequest('/admin/drivers?is_active=true&per_page=100'),
            ]);
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
            return;
        }
        const routeRows = routes.data || [];
        const date = dateInput.value || todayLocalDate();
        const body = ctx.openModal('Schedule a trip', `
            <form novalidate>
                <div class="mb-3">
                    <span class="form-label d-block">Route</span>
                    <div class="rt-choices">
                        ${routeRows.map((r, i) => `
                            <div class="rt-choice">
                                <input type="radio" name="route_id" id="trip-route-${i}" value="${escapeHtml(r.id)}" ${i === 0 ? 'checked' : ''} required>
                                <label for="trip-route-${i}"><i class="bi bi-signpost-split"></i><span>${escapeHtml(routeArrowText(r))}<span class="d-block rt-xs rt-muted fw-normal" data-route-total="${escapeHtml(r.id)}">${r.total_estimated_duration_minutes ? `About ${escapeHtml(formatDuration(r.total_estimated_duration_minutes))}` : 'Travel time not fully configured'}</span></span></label>
                            </div>`).join('')}
                    </div>
                </div>
                <div class="rt-form-grid">
                    <div>
                        <label class="form-label" for="trip-bus">Bus</label>
                        <select id="trip-bus" name="bus_id" class="form-select" required></select>
                    </div>
                    <div>
                        <label class="form-label" for="trip-driver">Driver</label>
                        <select id="trip-driver" name="primary_driver_id" class="form-select" required></select>
                    </div>
                    <div>
                        <label class="form-label" for="trip-date">Operating date</label>
                        <input type="date" id="trip-date" name="operating_date" class="form-control" value="${escapeHtml(date)}" required>
                    </div>
                    <div>
                        <label class="form-label" for="trip-dep">Departure time</label>
                        <input type="time" id="trip-dep" name="dep_time" class="form-control" value="08:00" required>
                        <div class="form-text" id="trip-dep-hint"></div>
                    </div>
                    <div class="is-full">
                        <div class="rt-panel rt-small" id="trip-arrival-preview"></div>
                    </div>
                    <div>
                        <label class="form-label" for="trip-arr">Arrival override <span class="rt-optional">(optional)</span></label>
                        <input type="datetime-local" id="trip-arr" name="expected_arrival" class="form-control">
                        <div class="form-text">Leave empty to use the route’s segment times.</div>
                    </div>
                    <div>
                        <label class="form-label" for="trip-code">Trip code <span class="rt-optional">(optional)</span></label>
                        <input type="text" id="trip-code" name="trip_code" class="form-control" placeholder="Generated if empty" maxlength="50">
                    </div>
                </div>
                <div class="rt-callout is-info mt-3"><i class="bi bi-info-circle"></i><div>The bus’s dispatch for the day is reused or created. A bus can run several trips a day as long as they don’t overlap; buses and drivers already on a trip at that time are greyed out.</div></div>
                <div class="rt-form-actions">
                    <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
                    <button type="submit" class="btn btn-brand">Schedule trip</button>
                </div>
            </form>`, { size: 'lg', subtitle: 'The trip appears on the public site as soon as it is saved.' });

        const form = body.querySelector('form');
        const preview = body.querySelector('#trip-arrival-preview');
        const updatePreview = () => {
            const fd = new FormData(form);
            const route = routeRows.find((r) => r.id === fd.get('route_id'));
            const depIso = fd.get('operating_date') && fd.get('dep_time') ? localDateTimeInputToIso(`${fd.get('operating_date')}T${fd.get('dep_time')}`) : null;
            if (!route || !depIso) { preview.innerHTML = ''; return; }
            if (route.total_estimated_duration_minutes) {
                const arr = new Date(new Date(depIso).getTime() + route.total_estimated_duration_minutes * 60000).toISOString();
                preview.innerHTML = `<i class="bi bi-clock me-1"></i>Planned arrival <strong>${escapeHtml(formatTime(arr))}</strong> · ${escapeHtml(formatDuration(route.total_estimated_duration_minutes))} from the route’s segment times.`;
            } else {
                preview.innerHTML = `<i class="bi bi-exclamation-triangle text-warning me-1"></i>${escapeHtml(route.route_code)} has ${route.segment_count - route.configured_segment_count} segment time(s) missing, so no arrival time can be planned. <a href="#routes" data-bs-dismiss="modal">Set them in Routes &amp; ETAs</a>.`;
            }
        };
        form.addEventListener('input', updatePreview);
        form.addEventListener('change', updatePreview);
        updatePreview();

        // Availability: a bus or driver on another trip in the same time window is greyed out.
        const tripBus = form.querySelector('#trip-bus');
        const tripDriver = form.querySelector('#trip-driver');
        const depInput = form.querySelector('#trip-dep');
        const depHint = form.querySelector('#trip-dep-hint');
        let dayTrips = [];
        let dayTripsFor = null;
        let depEdited = false;
        depInput.addEventListener('input', () => { depEdited = true; });

        const tripWindow = (startIso, minutes) => {
            const start = new Date(startIso).getTime();
            return [start, start + (minutes || 240) * 60000];
        };
        const fmt = (ms) => formatTime(new Date(ms).toISOString());

        const refreshTripChoices = async () => {
            const fd = new FormData(form);
            const day = fd.get('operating_date');
            const route = routeRows.find((r) => r.id === fd.get('route_id'));
            if (day && day !== dayTripsFor) {
                try { dayTrips = (await fetchDay(day, 'trips')).filter((t) => !['cancelled', 'completed'].includes(t.status)); } catch { dayTrips = []; }
                dayTripsFor = day;
                depEdited = false;
            }

            // Suggest the next departure slot: 1 hour after the last trip on this route that day.
            const sameRoute = dayTrips.filter((t) => t.route?.id === route?.id).map((t) => new Date(t.scheduled_departure).getTime()).sort((a, b) => a - b);
            if (sameRoute.length) {
                const next = sameRoute[sameRoute.length - 1] + 60 * 60000;
                const hhmm = formatTime(new Date(next).toISOString());
                depHint.textContent = `Last ${routeArrowText(route)} trip leaves ${formatTime(new Date(sameRoute[sameRoute.length - 1]).toISOString())}. Trips leave 1 hour apart, so the next slot is ${hhmm}.`;
                if (!depEdited) {
                    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(next));
                    depInput.value = parts;
                }
            } else {
                depHint.textContent = route ? `No ${routeArrowText(route)} trips yet on this date.` : '';
            }

            const depIso = day && depInput.value ? localDateTimeInputToIso(`${day}T${depInput.value}`) : null;
            const [s, e] = depIso ? tripWindow(depIso, route?.total_estimated_duration_minutes) : [0, 0];
            const clashes = depIso ? dayTrips.filter((t) => {
                const [ts, te] = t.expected_arrival
                    ? [new Date(t.scheduled_departure).getTime(), new Date(t.expected_arrival).getTime()]
                    : tripWindow(t.scheduled_departure, 240);
                return ts < e && s < te;
            }) : [];
            const busTaken = new Map(clashes.map((t) => [t.bus?.id, `on ${t.trip_code} (${fmt(new Date(t.scheduled_departure).getTime())})`]));
            const driverTaken = new Map(clashes.filter((t) => t.primary_driver).map((t) => [t.primary_driver.id, `on ${t.trip_code} (${fmt(new Date(t.scheduled_departure).getTime())})`]));
            fillSelect(tripBus, buses.data || [], { placeholder: 'Select a bus…', labelOf: busLabel, takenOf: (b) => busTaken.get(b.id) });
            fillSelect(tripDriver, drivers.data || [], { placeholder: 'Select a driver…', labelOf: (d) => d.full_name, takenOf: (d) => driverTaken.get(d.id) });
            updatePreview();
        };
        form.querySelectorAll('[name=route_id], #trip-date, #trip-dep').forEach((el) => el.addEventListener('change', refreshTripChoices));
        await refreshTripChoices();

        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (!form.reportValidity()) return;
            const fd = new FormData(form);
            await withBusy(e.submitter, async () => {
                try {
                    await apiRequest('/admin/trips', {
                        method: 'POST',
                        body: {
                            operating_date: fd.get('operating_date'),
                            bus_id: fd.get('bus_id'),
                            route_id: fd.get('route_id'),
                            primary_driver_id: fd.get('primary_driver_id'),
                            scheduled_departure: localDateTimeInputToIso(`${fd.get('operating_date')}T${fd.get('dep_time')}`),
                            expected_arrival: fd.get('expected_arrival') ? localDateTimeInputToIso(fd.get('expected_arrival')) : null,
                            trip_code: String(fd.get('trip_code') || '').trim() || null,
                        },
                    });
                    ctx.closeModal();
                    showToast('Trip scheduled. It is now visible on the public site.');
                    if (fd.get('operating_date') !== dateInput.value) dateInput.value = fd.get('operating_date');
                    await load({ silent: true });
                    ctx.onDataMutated();
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    }

    // ---------------------------------------------------------------- Trip drawer
    async function openTripDrawer(tripId, { quiet = false } = {}) {
        drawerTripId = String(tripId);
        const titleEl = document.getElementById('trip-drawer-title');
        const subEl = document.getElementById('trip-drawer-sub');
        const bodyEl = document.getElementById('trip-drawer-body');
        if (!quiet) {
            titleEl.textContent = 'Trip details';
            subEl.textContent = '';
            bodyEl.innerHTML = skeletonBlock(6);
            drawer.show();
        }
        let data;
        let adminTrip = null;
        let feedRow = null;
        try {
            const [timeline, trip, feed] = await Promise.all([
                apiRequest(`/tracking/trips/${encodeURIComponent(tripId)}`),
                apiRequest(`/admin/trips/${encodeURIComponent(tripId)}`).catch(() => null),
                apiRequest(`/public/trips/${encodeURIComponent(tripId)}`).catch(() => null),
            ]);
            data = timeline.data;
            adminTrip = trip?.data || null;
            feedRow = feed?.data || null;
        } catch (err) {
            bodyEl.innerHTML = errorState(formatErrorDetails(err));
            return;
        }
        if (drawerTripId !== String(tripId)) return;
        const t = { ...data.trip, ...(adminTrip || {}) };
        titleEl.innerHTML = `<span class="rt-code">${escapeHtml(t.trip_code)}</span> ${renderStatusBadge(t.status)}`;
        subEl.innerHTML = `${routeArrow(t.route)} · ${escapeHtml(formatLongDate(t.operating_date))}`;
        bodyEl.innerHTML = drawerHtml(t, data, feedRow);
        bindDrawer(bodyEl, t, data);
    }

    function drawerHtml(t, data, feedRow) {
        const arr = feedRow ? arrivalEstimate(feedRow) : (t.actual_arrival ? { time: t.actual_arrival, kind: 'actual' } : { time: t.expected_arrival, kind: 'planned' });
        const arrLabel = { actual: 'Arrived', estimate: 'Estimated arrival', planned: 'Planned arrival' }[arr.kind] || 'Arrival';
        const activeDelays = (data.delay_reports || []).filter((d) => d.status === 'active');
        const finished = ['completed', 'cancelled'].includes(t.status);
        const total = t.actual_departure && arr.time ? minutesBetween(t.actual_departure, arr.time) : null;

        return `
            ${t.status === 'cancelled' ? `<div class="rt-callout is-danger mb-3"><i class="bi bi-x-octagon"></i><div><strong>Cancelled.</strong> ${escapeHtml(t.cancellation?.reason || 'No reason recorded.')}${t.cancellation?.cancelled_by ? `<div class="rt-xs mt-1">By ${escapeHtml(t.cancellation.cancelled_by.full_name)}</div>` : ''}</div></div>` : ''}
            ${activeDelays.map((d) => `<div class="rt-callout is-warning mb-3"><i class="bi bi-hourglass-split"></i><div><strong>Delayed${d.estimated_delay_minutes ? ` about ${d.estimated_delay_minutes} min` : ''}</strong>${d.terminal ? ` at ${escapeHtml(d.terminal.name)}` : ''}. ${escapeHtml(d.reason)}</div></div>`).join('')}

            <div class="rt-leg-boxes">
                <div class="rt-leg-box">
                    <div class="rt-xs rt-muted">${t.actual_departure ? 'Departed' : 'Scheduled departure'}</div>
                    <div class="rt-bus-time">${escapeHtml(formatTime(t.actual_departure || t.scheduled_departure))}</div>
                    <div class="rt-xs rt-subtle">${t.actual_departure ? `Scheduled ${escapeHtml(formatTime(t.scheduled_departure))}` : escapeHtml(t.route.origin_terminal?.name || '')}</div>
                </div>
                <div class="rt-leg-box">
                    <div class="rt-xs rt-muted">${arrLabel}</div>
                    <div class="rt-bus-time">${arr.time ? escapeHtml(formatTime(arr.time)) : '—'}</div>
                    <div class="rt-xs rt-subtle">${total ? `${escapeHtml(formatDuration(total))} travel` : escapeHtml(t.route.destination_terminal?.name || '')}</div>
                </div>
            </div>

            <div class="rt-drawer-section mt-3">
                <div class="rt-drawer-section-title"><span><i class="bi bi-info-circle"></i>Details</span></div>
                <dl class="rt-dl">
                    <dt>Bus</dt><dd class="d-flex align-items-center gap-2 flex-wrap">Bus ${escapeHtml(t.bus.bus_number)} ${renderPlate(t.bus.plate_number)} ${renderBusTypeBadge(t.bus.bus_type)}</dd>
                    <dt>Driver</dt><dd>${t.primary_driver ? escapeHtml(t.primary_driver.full_name) : '<span class="rt-subtle">Not assigned</span>'}</dd>
                    ${t.dispatch_status ? `<dt>Dispatch</dt><dd class="text-capitalize">${escapeHtml(t.dispatch_status)}</dd>` : ''}
                    <dt>Last report</dt><dd>${feedRow ? escapeHtml(describeLastReport(feedRow, formatTime)) : (t.latest_terminal ? escapeHtml(t.latest_terminal.name) : 'Not yet departed')}</dd>
                    <dt>Checkpoint events</dt><dd>${(data.tracking_updates || []).length}</dd>
                </dl>
            </div>

            <div class="rt-drawer-section">
                <div class="rt-drawer-section-title"><span><i class="bi bi-signpost-split"></i>Checkpoints</span><span class="rt-xs rt-muted fw-normal">Times in Philippine time</span></div>
                <ol class="rt-timeline">${(data.checkpoints || []).map((cp) => checkpointHtml(cp, data)).join('')}</ol>
            </div>

            ${(data.delay_reports || []).length ? `
                <div class="rt-drawer-section">
                    <div class="rt-drawer-section-title"><span><i class="bi bi-hourglass-split"></i>Delay reports</span></div>
                    <ul class="list-unstyled mb-0 d-flex flex-column gap-2">
                        ${data.delay_reports.map((d) => `
                            <li class="rt-panel">
                                <div class="d-flex justify-content-between gap-2">
                                    <strong class="rt-small rt-ink">${d.terminal ? escapeHtml(d.terminal.name) : 'Delay'}${d.estimated_delay_minutes ? ` · +${d.estimated_delay_minutes} min` : ''}</strong>
                                    <span class="rt-badge is-${d.status === 'active' ? 'delayed' : 'success'}">${d.status === 'active' ? 'Active' : 'Resolved'}</span>
                                </div>
                                <div class="rt-small mt-1">${escapeHtml(d.reason)}</div>
                                <div class="rt-xs rt-muted mt-1">${escapeHtml(formatDateTime(d.reported_at || d.created_at))}${d.reported_by ? ` · ${escapeHtml(d.reported_by.full_name)}` : ''}</div>
                            </li>`).join('')}
                    </ul>
                </div>` : ''}

            ${finished ? '' : `
                <div class="rt-drawer-section">
                    <button class="btn btn-ghost-danger w-100" data-drawer-cancel><i class="bi bi-x-circle"></i>Cancel this trip</button>
                </div>`}`;
    }

    /** Id of the trip's latest logged event (the only one that can be undone). */
    function latestUpdateId(data) {
        let latest = null;
        (data.checkpoints || []).forEach((cp) => {
            const u = cp.departure || cp.arrival;
            if (u) latest = u.id;
        });
        return latest;
    }

    function checkpointHtml(cp, data) {
        const done = Boolean(cp.arrival || cp.departure);
        const undoId = data.trip.status === 'cancelled' ? null : latestUpdateId(data);
        const skipped = cp.eta_status === 'skipped';
        const cls = ['rt-tl-item', done ? 'is-done' : '', skipped ? 'is-gap' : ''].join(' ');
        const ev = (u, label) => u ? `
            <span>
                ${label} <strong class="rt-ink">${escapeHtml(formatTime(u.event_time))}</strong>
                ${u.is_delayed_submission ? '<span class="rt-tag is-warning">late entry</span>' : ''}
                ${u.has_been_corrected ? '<span class="rt-tag is-navy">corrected</span>' : ''}
                <button type="button" class="btn btn-link btn-sm p-0 ms-1 align-baseline" data-correct="${escapeHtml(u.id)}" data-label="${escapeHtml(`${label} at ${cp.terminal_name}`)}" data-time="${escapeHtml(u.event_time)}">Correct</button>
                ${u.id === undoId ? `<button type="button" class="btn btn-link btn-sm p-0 ms-1 align-baseline text-danger" data-undo="${escapeHtml(u.id)}" data-label="${escapeHtml(`${label === 'Arr' ? 'Arrival' : 'Departure'} at ${cp.terminal_name}`)}">Undo</button>` : ''}
            </span>` : '';
        const recordedBy = cp.arrival?.recorded_by?.full_name || cp.departure?.recorded_by?.full_name;
        let right = '';
        if (cp.departure) right = `${escapeHtml(formatTime(cp.departure.event_time))}<small>departed</small>`;
        else if (cp.arrival) right = `${escapeHtml(formatTime(cp.arrival.event_time))}<small>arrived</small>`;
        else if (skipped) right = '<small>no report</small>';
        else if (cp.estimated_arrival && data.trip.status !== 'cancelled') right = `${escapeHtml(formatTime(cp.estimated_arrival))}<small>${cp.is_origin ? 'scheduled' : 'estimated'}</small>`;
        return `
            <li class="${cls}">
                <span class="rt-tl-node${cp.is_origin || cp.is_destination ? ' is-end' : ''}"></span>
                <div>
                    <div class="rt-tl-name">${escapeHtml(cp.terminal_name)}</div>
                    <div class="rt-tl-meta">${ev(cp.arrival, 'Arr')}${ev(cp.departure, 'Dep')}${recordedBy ? `<span><i class="bi bi-person"></i>${escapeHtml(recordedBy)}</span>` : ''}${skipped ? '<span class="text-warning">Passed without a report</span>' : ''}</div>
                </div>
                <div class="rt-tl-time${done ? '' : ' is-est'}">${right}</div>
            </li>`;
    }

    async function undoEvent(updateId, label, tripId) {
        const res = await confirmDialog({
            title: 'Undo this checkpoint event?',
            bodyHtml: `<div class="rt-confirm-summary mb-2"><span class="rt-fw-600 rt-ink">${escapeHtml(label)}</span></div>
                <p class="mb-0 rt-small rt-muted">Removes an event that was logged by mistake. The trip goes back to its previous checkpoint and estimates are recalculated. The undo is written to the audit log.</p>`,
            confirmLabel: 'Undo event',
            tone: 'danger',
            input: { label: 'Reason', placeholder: 'e.g. Logged for the wrong bus', required: true, minLength: 3 },
        });
        if (!res) return;
        try {
            await apiRequest(`/tracking/updates/${encodeURIComponent(updateId)}/undo`, { method: 'POST', body: { reason: res.text } });
            showToast('Event undone. Estimates were recalculated.');
            openTripDrawer(tripId, { quiet: true });
            if (ctx.isActive('dispatches')) load({ silent: true });
            ctx.onDataMutated();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    }

    function bindDrawer(bodyEl, t) {
        bodyEl.querySelector('[data-drawer-cancel]')?.addEventListener('click', () => cancelTrip(t));
        bodyEl.querySelectorAll('[data-undo]').forEach((b) => b.addEventListener('click', () => undoEvent(b.getAttribute('data-undo'), b.getAttribute('data-label'), t.id)));
        bodyEl.querySelectorAll('[data-correct]').forEach((b) => b.addEventListener('click', () => openCorrectModal({
            updateId: b.getAttribute('data-correct'),
            label: b.getAttribute('data-label'),
            time: b.getAttribute('data-time'),
            tripId: t.id,
        })));
    }

    function openCorrectModal({ updateId, label, time, tripId }) {
        const body = ctx.openModal('Correct a recorded time', `
            <form novalidate>
                <div class="rt-confirm-summary mb-3">
                    <div class="rt-small rt-muted">${escapeHtml(label)}</div>
                    <div><strong>Recorded ${escapeHtml(formatDateTime(time))}</strong></div>
                </div>
                <div class="mb-3">
                    <label class="form-label" for="corr-time">Correct time</label>
                    <input type="datetime-local" id="corr-time" name="corrected_event_time" class="form-control" value="${escapeHtml(toLocalDateTimeInputValue(time))}" required>
                </div>
                <div>
                    <label class="form-label" for="corr-reason">Reason</label>
                    <textarea id="corr-reason" name="correction_reason" class="form-control" rows="2" minlength="3" maxlength="500" required placeholder="e.g. Timekeeper tapped departure late"></textarea>
                </div>
                <div class="rt-callout is-info mt-3"><i class="bi bi-shield-check"></i><div>The original time is kept in the revision history and the change is written to the audit log.</div></div>
                <div class="rt-form-actions">
                    <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
                    <button type="submit" class="btn btn-primary">Save correction</button>
                </div>
            </form>`);
        body.querySelector('form').addEventListener('submit', async (e) => {
            e.preventDefault();
            if (!e.target.reportValidity()) return;
            const fd = new FormData(e.target);
            await withBusy(e.submitter, async () => {
                try {
                    await apiRequest(`/admin/tracking/updates/${encodeURIComponent(updateId)}/correct`, {
                        method: 'POST',
                        body: {
                            corrected_event_time: localDateTimeInputToIso(fd.get('corrected_event_time')),
                            correction_reason: String(fd.get('correction_reason')).trim(),
                        },
                    });
                    ctx.closeModal();
                    showToast('Time corrected. Estimates were recalculated.');
                    openTripDrawer(tripId, { quiet: true });
                    if (ctx.isActive('dispatches')) load({ silent: true });
                    ctx.onDataMutated();
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    }

    return { load, openTripDrawer };
}

