/**
 * Admin › Trips › Default timetable
 * The departures every operating day starts from. Each day's trips are created from the
 * active rows at the start of the day; changes to a single day's trips last only that day.
 */

import { apiRequest, escapeHtml, formatErrorDetails, showToast, todayLocalDate } from './api.js';
import { confirmDialog, createTable, withBusy } from './ui.js';
import { routeArrow, routeArrowText, setCount } from './admin-shared.js';

/** "05:00" → "5:00 AM" */
function clock(hhmm) {
    const [h, m] = String(hhmm).split(':').map(Number);
    const suffix = h < 12 ? 'AM' : 'PM';
    return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${suffix}`;
}

export function createTimetableModule(ctx) {
    const root = document.getElementById('timetable-table');
    const table = createTable(root.querySelector('.rt-table-card'), {
        colspan: 6,
        countNoun: 'departures',
        empty: { icon: 'bi-calendar2-week', title: 'The default timetable is empty', text: 'Add departures; new days are made from them.' },
        searchText: (s) => [s.bus.bus_number, s.bus.plate_number, s.driver.full_name, routeArrowText(s.route)].join(' '),
        filters: { route: (s, v) => s.route.route_code === v },
        sorters: {
            time: (s) => s.departure_time,
            route: (s) => s.route.route_code,
            bus: (s) => s.bus.bus_number,
            driver: (s) => s.driver.full_name,
        },
        defaultSort: { key: 'time', dir: 'asc' },
        renderRow: (s) => {
            const tripBack = isTripBack(s);
            const warnings = [];
            if (!s.bus.is_active) warnings.push('bus is inactive');
            if (!s.driver.is_active) warnings.push('driver is inactive');
            if (!s.route.is_active) warnings.push('route is inactive');
            const status = !s.is_active
                ? '<span class="rt-badge is-neutral">Paused</span>'
                : warnings.length
                    ? `<span class="rt-badge is-warning" title="Skipped until fixed">Skipped: ${escapeHtml(warnings.join(', '))}</span>`
                    : '<span class="rt-badge is-success">Runs daily</span>';
            return `
                <tr>
                    <td data-label="Leaves at"><span class="rt-cell-title">${escapeHtml(clock(s.departure_time))}</span></td>
                    <td data-label="Route">${routeArrow(s.route)}<span class="d-block rt-xs rt-muted">${tripBack ? 'Trip back' : 'Trip out'}</span></td>
                    <td data-label="Bus"><span class="rt-cell-title">Bus ${escapeHtml(s.bus.bus_number)}</span><span class="d-block rt-xs rt-muted">${escapeHtml(s.bus.plate_number)}</span></td>
                    <td data-label="Driver">${escapeHtml(s.driver.full_name)}</td>
                    <td data-label="Status">${status}</td>
                    <td class="text-end">
                        <div class="rt-actions">
                            <button class="btn btn-secondary btn-sm" data-edit-slot="${escapeHtml(s.id)}"><i class="bi bi-pencil"></i>Edit</button>
                            <div class="dropdown">
                                <button class="btn btn-icon btn-sm btn-secondary" data-bs-toggle="dropdown" aria-expanded="false" aria-label="More actions"><i class="bi bi-three-dots"></i></button>
                                <ul class="dropdown-menu dropdown-menu-end">
                                    <li><button class="dropdown-item" data-toggle-slot="${escapeHtml(s.id)}"><i class="bi ${s.is_active ? 'bi-pause-circle' : 'bi-play-circle'}"></i>${s.is_active ? 'Pause (skip daily)' : 'Resume'}</button></li>
                                    <li><hr class="dropdown-divider"></li>
                                    <li><button class="dropdown-item text-danger" data-delete-slot="${escapeHtml(s.id)}"><i class="bi bi-trash3"></i>Remove</button></li>
                                </ul>
                            </div>
                        </div>
                    </td>
                </tr>`;
        },
        onRendered: (body) => {
            const find = (id) => table.rows.find((s) => s.id === id);
            body.querySelectorAll('[data-edit-slot]').forEach((b) => b.addEventListener('click', () => openSlotModal(find(b.getAttribute('data-edit-slot')))));
            body.querySelectorAll('[data-toggle-slot]').forEach((b) => b.addEventListener('click', () => toggleSlot(find(b.getAttribute('data-toggle-slot')))));
            body.querySelectorAll('[data-delete-slot]').forEach((b) => b.addEventListener('click', () => deleteSlot(find(b.getAttribute('data-delete-slot')))));
        },
    });
    document.getElementById('btn-new-slot').addEventListener('click', () => openSlotModal(null));
    document.getElementById('btn-rebuild-tt').addEventListener('click', () => rebuild());
    document.getElementById('btn-new-day').addEventListener('click', () => openNewDayModal());

    async function rebuild() {
        const ok = await confirmDialog({
            title: 'Rebuild the default timetable?',
            bodyHtml: `<p class="mb-2">The timetable is replaced with up to <strong>10 active buses</strong>, each with its own active driver: <strong>5 start in Davao and 5 in Mati</strong>, leaving an hour apart from 3:00 AM. Each bus makes one round trip and its trip back leaves by 7:00 PM.</p>
                <p class="mb-0 rt-small rt-muted">Today's trips are not changed. Use <strong>Start a new day</strong> on Trips by day to run today from the new timetable.</p>`,
            confirmLabel: 'Rebuild timetable',
        });
        if (!ok) return;
        try {
            const res = (await apiRequest('/admin/timetable/rebuild', { method: 'POST', body: {} })).data || {};
            const starts = Object.entries(res.starts || {}).map(([t, l]) => `${t}: ${l.length}`).join(', ');
            showToast(`Timetable rebuilt: ${res.departures} departures (${starts || 'none'}).`);
            if (res.problem) showToast(res.problem, 'warning');
            await load({ silent: true });
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    }

    function openNewDayModal() {
        const body = ctx.openModal('Start a new day', `
            <form novalidate>
                <p>All of today's trips and their check-ins are removed, and today is made again from the <strong>default timetable</strong>. Every bus is back at its starting terminal, and the timekeepers can send it off again. Use this to run through a day in a demo.</p>
                <div class="rt-choices mb-3">
                    <div class="rt-choice">
                        <input type="radio" name="mode" id="nd-now" value="now" checked>
                        <label for="nd-now"><i class="bi bi-lightning-charge"></i><span>Start now<span class="d-block rt-xs rt-muted fw-normal">The whole day moves so the first buses leave in a few minutes. Trips that would run past midnight are left out.</span></span></label>
                    </div>
                    <div class="rt-choice">
                        <input type="radio" name="mode" id="nd-times" value="times">
                        <label for="nd-times"><i class="bi bi-clock"></i><span>Timetable times<span class="d-block rt-xs rt-muted fw-normal">Trips keep their usual times (first buses at 3:00 AM).</span></span></label>
                    </div>
                </div>
                <div class="rt-callout is-warning"><i class="bi bi-exclamation-triangle"></i><div>This can't be undone. Trips with corrections can't be removed; they are cancelled instead.</div></div>
                <div class="rt-form-actions">
                    <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
                    <button type="submit" class="btn btn-brand"><i class="bi bi-sunrise"></i>Start a new day</button>
                </div>
            </form>`, { subtitle: 'Resets today for every bus' });
        body.querySelector('form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const startNow = new FormData(e.target).get('mode') === 'now';
            await withBusy(e.submitter, async () => {
                try {
                    const res = (await apiRequest('/admin/timetable/new-day', { method: 'POST', body: { start_now: startNow } })).data || {};
                    ctx.closeModal();
                    const dateInput = document.getElementById('ops-date');
                    if (dateInput) dateInput.value = todayLocalDate();
                    showToast(`New day started: ${res.created} trips ready${res.skipped ? ` (${res.skipped} left out: past midnight)` : ''}.`);
                    await ctx.reloadSection();
                    ctx.onDataMutated();
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    }

    /** A bus's later departure in the timetable is its trip back. */
    function isTripBack(slot) {
        return table.rows.some((o) => o.id !== slot.id && o.is_active && o.bus.id === slot.bus.id && o.departure_time < slot.departure_time);
    }

    async function load({ silent = false } = {}) {
        if (!silent) table.setLoading();
        try {
            const rows = (await apiRequest('/admin/timetable')).data || [];
            table.setRows(rows);
            setCount('tt-count', rows.filter((s) => s.is_active).length);
        } catch (err) {
            table.setError(formatErrorDetails(err));
            throw err;
        }
    }

    function payload(slot, overrides = {}) {
        return {
            route_id: slot.route.id,
            departure_time: slot.departure_time,
            bus_id: slot.bus.id,
            driver_id: slot.driver.id,
            is_active: slot.is_active,
            ...overrides,
        };
    }

    async function toggleSlot(slot) {
        if (!slot) return;
        try {
            await apiRequest(`/admin/timetable/${encodeURIComponent(slot.id)}`, { method: 'PUT', body: payload(slot, { is_active: !slot.is_active }) });
            showToast(slot.is_active ? `Paused: Bus ${slot.bus.bus_number} at ${clock(slot.departure_time)} is skipped from the next day on.` : `Resumed: Bus ${slot.bus.bus_number} at ${clock(slot.departure_time)}.`);
            await load({ silent: true });
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    }

    async function deleteSlot(slot) {
        if (!slot) return;
        const ok = await confirmDialog({
            title: 'Remove this departure?',
            bodyHtml: `<p class="mb-2"><strong>Bus ${escapeHtml(slot.bus.bus_number)}</strong>, ${escapeHtml(routeArrowText(slot.route))} at ${escapeHtml(clock(slot.departure_time))}, will no longer be created each day.</p>
                <p class="mb-0 rt-small rt-muted">Trips already created for today are not changed; cancel them on <strong>Trips by day</strong> if needed. To skip it for a while instead, use <strong>Pause</strong>.</p>`,
            confirmLabel: 'Remove',
            tone: 'danger',
        });
        if (!ok) return;
        try {
            await apiRequest(`/admin/timetable/${encodeURIComponent(slot.id)}`, { method: 'DELETE' });
            showToast('Departure removed from the default timetable.');
            await load({ silent: true });
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    }

    async function openSlotModal(slot) {
        let buses;
        let routes;
        let drivers;
        try {
            [buses, routes, drivers] = await Promise.all([
                apiRequest('/admin/buses?per_page=100'),
                apiRequest('/admin/routes?is_active=true&per_page=100'),
                apiRequest('/admin/drivers?per_page=100'),
            ]);
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
            return;
        }
        const isEdit = Boolean(slot);
        const routeRows = routes.data || [];
        const busRows = (buses.data || []).filter((b) => b.status === 'active' || b.id === slot?.bus.id);
        const driverRows = (drivers.data || []).filter((d) => d.is_active || d.id === slot?.driver.id);
        const others = table.rows.filter((s) => s.id !== slot?.id && s.is_active);
        const routeId = slot?.route.id || routeRows[0]?.id;

        const body = ctx.openModal(isEdit ? 'Edit departure' : 'Add a departure', `
            <form novalidate>
                <div class="mb-3">
                    <span class="form-label d-block">Route</span>
                    <div class="rt-choices">
                        ${routeRows.map((r, i) => `
                            <div class="rt-choice">
                                <input type="radio" name="route_id" id="tt-route-${i}" value="${escapeHtml(r.id)}" ${r.id === routeId ? 'checked' : ''} required>
                                <label for="tt-route-${i}"><i class="bi bi-signpost-split"></i><span>${escapeHtml(routeArrowText(r))}</span></label>
                            </div>`).join('')}
                    </div>
                </div>
                <div class="rt-form-grid">
                    <div>
                        <label class="form-label" for="tt-time">Leaves at</label>
                        <input type="time" id="tt-time" name="departure_time" class="form-control" value="${escapeHtml(slot?.departure_time || '08:00')}" required>
                    </div>
                    <div>
                        <label class="form-label" for="tt-status">Status</label>
                        <select id="tt-status" name="is_active" class="form-select">
                            <option value="1" ${slot?.is_active !== false ? 'selected' : ''}>Runs daily</option>
                            <option value="0" ${slot?.is_active === false ? 'selected' : ''}>Paused</option>
                        </select>
                    </div>
                    <div>
                        <label class="form-label" for="tt-bus">Bus</label>
                        <select id="tt-bus" name="bus_id" class="form-select" required>
                            ${busRows.map((b) => {
                                const taken = others.filter((s) => s.bus.id === b.id);
                                const note = taken.length >= 2 ? ' · round trip already set' : taken.length === 1 ? ` · ${routeArrowText(taken[0].route)} at ${clock(taken[0].departure_time)}` : '';
                                return `<option value="${escapeHtml(b.id)}" ${b.id === slot?.bus.id ? 'selected' : ''} ${taken.length >= 2 ? 'disabled' : ''}>Bus ${escapeHtml(b.bus_number)} (${escapeHtml(b.plate_number)})${escapeHtml(note)}</option>`;
                            }).join('')}
                        </select>
                    </div>
                    <div>
                        <label class="form-label" for="tt-driver">Driver</label>
                        <select id="tt-driver" name="driver_id" class="form-select" required>
                            ${driverRows.map((d) => {
                                const on = others.find((s) => s.driver.id === d.id);
                                return `<option value="${escapeHtml(d.id)}" ${d.id === slot?.driver.id ? 'selected' : ''}>${escapeHtml(d.full_name)}${on ? ` · drives Bus ${escapeHtml(on.bus.bus_number)}` : ''}</option>`;
                            }).join('')}
                        </select>
                    </div>
                </div>
                <div class="rt-callout is-info mt-3"><i class="bi bi-info-circle"></i><div>A bus makes one round trip a day: its second departure must be the trip back, from where the first one ends. Choosing a bus that already has a trip out picks its driver too. This applies from the next day that hasn't started yet; today's trips are not changed.</div></div>
                <div class="rt-form-actions">
                    <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
                    <button type="submit" class="btn btn-brand">${isEdit ? 'Save changes' : 'Add departure'}</button>
                </div>
            </form>`, { size: 'lg', subtitle: 'Default timetable · used for every new day' });

        const form = body.querySelector('form');
        // A bus that already has its trip out: suggest the trip back with the same driver.
        form.querySelector('#tt-bus').addEventListener('change', (e) => {
            const out = others.find((s) => s.bus.id === e.target.value);
            if (!out) return;
            const back = routeRows.find((r) => r.id !== out.route.id);
            const radio = back && form.querySelector(`input[name="route_id"][value="${CSS.escape(back.id)}"]`);
            if (radio) radio.checked = true;
            const drv = form.querySelector('#tt-driver');
            if ([...drv.options].some((o) => o.value === out.driver.id)) drv.value = out.driver.id;
            drv.dispatchEvent(new Event('change', { bubbles: true }));
        });
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (!form.reportValidity()) return;
            const fd = new FormData(form);
            await withBusy(e.submitter, async () => {
                try {
                    await apiRequest(isEdit ? `/admin/timetable/${encodeURIComponent(slot.id)}` : '/admin/timetable', {
                        method: isEdit ? 'PUT' : 'POST',
                        body: {
                            route_id: fd.get('route_id'),
                            departure_time: String(fd.get('departure_time')).slice(0, 5),
                            bus_id: fd.get('bus_id'),
                            driver_id: fd.get('driver_id'),
                            is_active: fd.get('is_active') === '1',
                        },
                    });
                    ctx.closeModal();
                    showToast(isEdit ? 'Default timetable updated. It applies from the next new day.' : 'Departure added. It runs from the next new day.');
                    await load({ silent: true });
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    }

    return { load };
}
