/**
 * Routify admin console: fleet & network module.
 * Buses, drivers (license numbers are shown here only), terminals with their
 * single assigned timekeeper, routes & segment ETA settings, and timekeeper accounts.
 * Timekeeper accounts are created by administrators only (no self-registration).
 */

import { apiRequest, escapeHtml, formatDateTime, formatRelative, showToast } from './api.js';
import { DataTable, activeBadge, badge, busIdentity, confirmDialog, emptyState, fetchAll, loadingState, stat } from './ui.js';

const BUS_STATUS = {
    active: { label: 'In service', tone: 'success' },
    maintenance: { label: 'Maintenance', tone: 'warning' },
    inactive: { label: 'Inactive', tone: '' },
};

export function createFleetModule(ctx) {
    const state = { buses: [], drivers: [], terminals: [], timekeepers: [], tables: {} };

    /* ======================================================================
     * Buses
     * ==================================================================== */
    function busesTable() {
        if (state.tables.buses) return state.tables.buses;
        state.tables.buses = new DataTable(document.getElementById('buses-table'), {
            searchKeys: (b) => [b.bus_number, b.plate_number, b.notes].join(' '),
            searchPlaceholder: 'Search bus or plate number',
            filters: [
                { key: 'status', label: 'All statuses', options: Object.entries(BUS_STATUS).map(([value, m]) => ({ value, label: m.label })), test: (b, v) => b.status === v },
                { key: 'type', label: 'All types', options: [{ value: 'ac', label: 'Aircon' }, { value: 'non_ac', label: 'Non-aircon' }], test: (b, v) => b.bus_type === v },
            ],
            defaultSort: { key: 'bus_number', dir: 'asc' },
            emptyState: { icon: 'bi-bus-front', title: 'No buses yet', text: 'Add the fleet to start scheduling trips.' },
            columns: [
                { key: 'bus_number', label: 'Bus', sortable: true, lead: true, render: (b) => `<strong>Bus ${escapeHtml(b.bus_number)}</strong>` },
                { key: 'plate_number', label: 'Plate number', sortable: true, render: (b) => `<span class="rt-plate">${escapeHtml(b.plate_number)}</span>` },
                { key: 'bus_type', label: 'Type', sortable: true, render: (b) => `<span class="rt-type">${b.bus_type === 'ac' ? 'Aircon' : 'Non-aircon'}</span>` },
                { key: 'seat_capacity', label: 'Seats', sortable: true, render: (b) => (b.seat_capacity ?? '—') },
                { key: 'status', label: 'Status', sortable: true, render: (b) => badge(BUS_STATUS[b.status]?.label || b.status, BUS_STATUS[b.status]?.tone || '', { dot: true }) },
                { key: 'notes', label: 'Notes', render: (b) => (b.notes ? `<span class="small text-muted">${escapeHtml(b.notes)}</span>` : '<span class="text-muted">—</span>') },
                { key: 'actions', label: '', className: 'cell-actions', headClass: 'text-end', render: (b) => `
                    <button class="btn btn-light btn-sm" data-bus-edit="${escapeHtml(b.id)}"><i class="bi bi-pencil"></i>Edit</button>
                    <div class="dropdown d-inline-block">
                        <button class="btn btn-ghost btn-icon btn-sm" data-bs-toggle="dropdown" aria-label="Change status"><i class="bi bi-three-dots"></i></button>
                        <ul class="dropdown-menu dropdown-menu-end">
                            <li><h6 class="dropdown-header">Set status</h6></li>
                            ${Object.entries(BUS_STATUS).map(([s, m]) => `<li><button class="dropdown-item" data-bus-status="${escapeHtml(b.id)}" data-next="${s}" ${b.status === s ? 'disabled' : ''}><span class="rt-dot ${m.tone ? `is-${m.tone}` : ''}"></span>${m.label}</button></li>`).join('')}
                        </ul>
                    </div>` },
            ],
            afterRender: (el) => {
                el.querySelectorAll('[data-bus-edit]').forEach((x) => x.addEventListener('click', () => openBusModal(state.buses.find((b) => b.id === x.dataset.busEdit))));
                el.querySelectorAll('[data-bus-status]').forEach((x) => x.addEventListener('click', () => setBusStatus(x.dataset.busStatus, x.dataset.next)));
            },
        });
        return state.tables.buses;
    }

    async function loadBuses() {
        const table = busesTable();
        state.buses = await fetchAll('/admin/buses');
        const count = (s) => state.buses.filter((b) => b.status === s).length;
        document.getElementById('bus-stats').innerHTML = [
            stat({ label: 'Fleet size', value: state.buses.length, icon: 'bi-bus-front' }),
            stat({ label: 'In service', value: count('active'), icon: 'bi-check2-circle', tone: 'success' }),
            stat({ label: 'Maintenance', value: count('maintenance'), icon: 'bi-wrench', tone: count('maintenance') ? 'warning' : '' }),
            stat({ label: 'Aircon / non-aircon', value: state.buses.filter((b) => b.bus_type === 'ac').length, sub: `/ ${state.buses.filter((b) => b.bus_type !== 'ac').length}`, icon: 'bi-snow' }),
        ].join('');
        table.setRows(state.buses);
    }

    async function setBusStatus(id, next) {
        const b = state.buses.find((x) => x.id === id);
        const res = await confirmDialog({
            title: `Set Bus ${b?.bus_number} to “${BUS_STATUS[next].label}”?`,
            message: next === 'active' ? 'The bus becomes available for dispatch.' : 'The bus will not be offered when scheduling new trips. Trips already scheduled are not changed.',
            confirmText: 'Update status',
            tone: next === 'active' ? 'primary' : 'warning',
        });
        if (!res.confirmed) return;
        try {
            await apiRequest(`/admin/buses/${encodeURIComponent(id)}/status`, { method: 'PATCH', body: { status: next, is_active: next === 'active' } });
            showToast('Bus status updated.');
            await loadBuses();
            ctx.onMutated();
        } catch (err) {
            showToast(err.message || 'Could not update the bus.', 'danger');
        }
    }

    function openBusModal(bus) {
        const isEdit = Boolean(bus);
        ctx.openModal(isEdit ? `Edit Bus ${bus.bus_number}` : 'Add a bus', `
            <form id="form-bus" novalidate>
                <div class="row g-3">
                    <div class="col-md-6">
                        <label class="form-label" for="bus-no">Bus number</label>
                        <input type="text" id="bus-no" name="bus_number" class="form-control" value="${escapeHtml(bus?.bus_number || '')}" required>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label" for="bus-plate">Plate number</label>
                        <input type="text" id="bus-plate" name="plate_number" class="form-control text-uppercase" value="${escapeHtml(bus?.plate_number || '')}" required>
                        <div class="form-text">Shown to passengers so they can identify the bus.</div>
                    </div>
                    <div class="col-md-4">
                        <label class="form-label" for="bus-type">Type</label>
                        <select id="bus-type" name="bus_type" class="form-select" required>
                            <option value="ac" ${bus?.bus_type === 'ac' ? 'selected' : ''}>Aircon</option>
                            <option value="non_ac" ${bus?.bus_type === 'non_ac' ? 'selected' : ''}>Non-aircon</option>
                        </select>
                    </div>
                    <div class="col-md-4">
                        <label class="form-label" for="bus-seats">Seats</label>
                        <input type="number" id="bus-seats" name="seat_capacity" class="form-control" min="1" max="150" value="${escapeHtml(bus?.seat_capacity ?? '')}">
                    </div>
                    <div class="col-md-4">
                        <label class="form-label" for="bus-status">Status</label>
                        <select id="bus-status" name="status" class="form-select" required>
                            ${Object.entries(BUS_STATUS).map(([s, m]) => `<option value="${s}" ${(bus?.status || 'active') === s ? 'selected' : ''}>${m.label}</option>`).join('')}
                        </select>
                    </div>
                    <div class="col-12">
                        <label class="form-label" for="bus-notes">Notes <span class="text-muted fw-normal">(internal)</span></label>
                        <textarea id="bus-notes" name="notes" class="form-control" rows="2">${escapeHtml(bus?.notes || '')}</textarea>
                    </div>
                </div>
                ${ctx.formFooter(isEdit ? 'Save changes' : 'Add bus')}
            </form>`);

        ctx.bindForm('form-bus', async (fd) => {
            const cap = String(fd.get('seat_capacity') || '').trim();
            const status = fd.get('status');
            await apiRequest(isEdit ? `/admin/buses/${encodeURIComponent(bus.id)}` : '/admin/buses', {
                method: isEdit ? 'PUT' : 'POST',
                body: {
                    bus_number: fd.get('bus_number'),
                    plate_number: fd.get('plate_number'),
                    bus_type: fd.get('bus_type'),
                    seat_capacity: cap ? Number(cap) : null,
                    status,
                    is_active: status === 'active',
                    notes: fd.get('notes') || null,
                },
            });
            ctx.closeModal();
            showToast(isEdit ? 'Bus updated.' : 'Bus added.');
            await loadBuses();
            ctx.onMutated();
        });
    }

    /* ======================================================================
     * Drivers (license numbers: admin area only)
     * ==================================================================== */
    function driversTable() {
        if (state.tables.drivers) return state.tables.drivers;
        state.tables.drivers = new DataTable(document.getElementById('drivers-table'), {
            searchKeys: (d) => [d.full_name, d.license_number, d.contact_number].join(' '),
            searchPlaceholder: 'Search name, license or contact',
            filters: [{ key: 'active', label: 'All drivers', options: [{ value: '1', label: 'Active' }, { value: '0', label: 'Inactive' }], test: (d, v) => String(Number(d.is_active)) === v }],
            defaultSort: { key: 'full_name', dir: 'asc' },
            emptyState: { icon: 'bi-person-vcard', title: 'No drivers yet', text: 'Add drivers to assign them to trips.' },
            columns: [
                { key: 'full_name', label: 'Driver', sortable: true, lead: true, render: (d) => `<strong>${escapeHtml(d.full_name)}</strong>` },
                { key: 'license_number', label: 'License number', sortable: true, render: (d) => `<code>${escapeHtml(d.license_number)}</code>` },
                { key: 'contact_number', label: 'Contact', render: (d) => escapeHtml(d.contact_number || '—') },
                { key: 'is_active', label: 'Status', sortable: true, sortValue: (d) => (d.is_active ? 0 : 1), render: (d) => activeBadge(d.is_active) },
                { key: 'actions', label: '', className: 'cell-actions', headClass: 'text-end', render: (d) => `
                    <button class="btn btn-light btn-sm" data-drv-edit="${escapeHtml(d.id)}"><i class="bi bi-pencil"></i>Edit</button>
                    <button class="btn btn-ghost btn-sm ${d.is_active ? 'text-danger' : 'text-success'}" data-drv-toggle="${escapeHtml(d.id)}">${d.is_active ? 'Deactivate' : 'Activate'}</button>` },
            ],
            afterRender: (el) => {
                el.querySelectorAll('[data-drv-edit]').forEach((x) => x.addEventListener('click', () => openDriverModal(state.drivers.find((d) => d.id === x.dataset.drvEdit))));
                el.querySelectorAll('[data-drv-toggle]').forEach((x) => x.addEventListener('click', () => toggleDriver(state.drivers.find((d) => d.id === x.dataset.drvToggle))));
            },
        });
        return state.tables.drivers;
    }

    async function loadDrivers() {
        const table = driversTable();
        state.drivers = await fetchAll('/admin/drivers');
        table.setRows(state.drivers);
    }

    async function toggleDriver(d) {
        if (!d) return;
        const res = await confirmDialog({
            title: d.is_active ? `Deactivate ${d.full_name}?` : `Activate ${d.full_name}?`,
            message: d.is_active ? 'They will no longer be offered when scheduling trips. Existing trips keep their driver.' : 'They can be assigned to trips again.',
            confirmText: d.is_active ? 'Deactivate' : 'Activate',
            tone: d.is_active ? 'danger' : 'primary',
        });
        if (!res.confirmed) return;
        try {
            await apiRequest(`/admin/drivers/${encodeURIComponent(d.id)}/status`, { method: 'PATCH', body: { is_active: !d.is_active } });
            showToast('Driver status updated.');
            await loadDrivers();
        } catch (err) {
            showToast(err.message || 'Could not update the driver.', 'danger');
        }
    }

    function openDriverModal(driver) {
        const isEdit = Boolean(driver);
        ctx.openModal(isEdit ? 'Edit driver' : 'Add a driver', `
            <form id="form-driver" novalidate>
                <div class="row g-3">
                    <div class="col-md-6">
                        <label class="form-label" for="drv-name">Full name</label>
                        <input type="text" id="drv-name" name="full_name" class="form-control" value="${escapeHtml(driver?.full_name || '')}" required>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label" for="drv-lic">License number</label>
                        <input type="text" id="drv-lic" name="license_number" class="form-control" value="${escapeHtml(driver?.license_number || '')}" required>
                        <div class="form-text"><i class="bi bi-shield-lock"></i> Visible to administrators only.</div>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label" for="drv-contact">Contact number <span class="text-muted fw-normal">(optional)</span></label>
                        <input type="text" id="drv-contact" name="contact_number" class="form-control" value="${escapeHtml(driver?.contact_number || '')}">
                    </div>
                </div>
                ${ctx.formFooter(isEdit ? 'Save changes' : 'Add driver')}
            </form>`, { size: 'md' });

        ctx.bindForm('form-driver', async (fd) => {
            await apiRequest(isEdit ? `/admin/drivers/${encodeURIComponent(driver.id)}` : '/admin/drivers', {
                method: isEdit ? 'PUT' : 'POST',
                body: {
                    full_name: fd.get('full_name'),
                    license_number: fd.get('license_number'),
                    contact_number: fd.get('contact_number') || null,
                    is_active: isEdit ? driver.is_active : true,
                },
            });
            ctx.closeModal();
            showToast(isEdit ? 'Driver updated.' : 'Driver added.');
            await loadDrivers();
        });
    }

    /* ======================================================================
     * Terminals (one timekeeper per terminal)
     * ==================================================================== */
    function terminalsTable() {
        if (state.tables.terminals) return state.tables.terminals;
        state.tables.terminals = new DataTable(document.getElementById('terminals-table'), {
            searchKeys: (t) => [t.code, t.name, t.location, t.assigned_timekeeper?.full_name].join(' '),
            searchPlaceholder: 'Search terminal or timekeeper',
            filters: [
                { key: 'staff', label: 'All terminals', options: [{ value: 'yes', label: 'Has timekeeper' }, { value: 'no', label: 'No timekeeper' }], test: (t, v) => (v === 'yes' ? Boolean(t.assigned_timekeeper) : !t.assigned_timekeeper) },
                { key: 'active', label: 'Any status', options: [{ value: '1', label: 'Active' }, { value: '0', label: 'Inactive' }], test: (t, v) => String(Number(t.is_active)) === v },
            ],
            defaultSort: { key: 'order', dir: 'asc' },
            pageSize: 20,
            emptyState: { icon: 'bi-geo-alt', title: 'No terminals yet' },
            columns: [
                { key: 'order', label: '#', sortable: true, hidden: true, sortValue: (t) => t._order ?? 99 },
                { key: 'name', label: 'Terminal', sortable: true, lead: true, render: (t) => `<strong>${escapeHtml(t.name)}</strong> <span class="small text-muted">${escapeHtml(t.code)}</span><div class="small text-muted">${escapeHtml(t.location || '')}</div>` },
                { key: 'tk', label: 'Timekeeper', sortable: true, sortValue: (t) => t.assigned_timekeeper?.full_name || '', render: (t) => (t.assigned_timekeeper
                    ? `<div class="fw-semibold">${escapeHtml(t.assigned_timekeeper.full_name)}</div><div class="small text-muted">@${escapeHtml(t.assigned_timekeeper.username)} · since ${escapeHtml(formatDateTime(t.assigned_timekeeper.assigned_at))}</div>`
                    : (t.is_active ? badge('No timekeeper', 'warning', { icon: 'bi-exclamation-triangle' }) : '<span class="text-muted">—</span>')) },
                { key: 'is_active', label: 'Status', sortable: true, sortValue: (t) => (t.is_active ? 0 : 1), render: (t) => activeBadge(t.is_active) },
                { key: 'actions', label: '', className: 'cell-actions', headClass: 'text-end', render: (t) => `
                    <button class="btn btn-light btn-sm" data-term-assign="${escapeHtml(t.id)}" ${t.is_active ? '' : 'disabled title="Activate the terminal first"'}><i class="bi bi-person-badge"></i>${t.assigned_timekeeper ? 'Change' : 'Assign'}</button>
                    <div class="dropdown d-inline-block">
                        <button class="btn btn-ghost btn-icon btn-sm" data-bs-toggle="dropdown" aria-label="More actions"><i class="bi bi-three-dots"></i></button>
                        <ul class="dropdown-menu dropdown-menu-end">
                            <li><button class="dropdown-item" data-term-edit="${escapeHtml(t.id)}"><i class="bi bi-pencil"></i>Edit details</button></li>
                            ${t.assigned_timekeeper ? `<li><button class="dropdown-item" data-term-unassign="${escapeHtml(t.id)}"><i class="bi bi-person-dash"></i>Remove timekeeper</button></li>` : ''}
                            <li><hr class="dropdown-divider"></li>
                            <li><button class="dropdown-item ${t.is_active ? 'text-danger' : ''}" data-term-toggle="${escapeHtml(t.id)}"><i class="bi ${t.is_active ? 'bi-slash-circle' : 'bi-check2-circle'}"></i>${t.is_active ? 'Deactivate' : 'Activate'}</button></li>
                        </ul>
                    </div>` },
            ],
            afterRender: (el) => {
                const find = (id) => state.terminals.find((t) => t.id === id);
                el.querySelectorAll('[data-term-edit]').forEach((x) => x.addEventListener('click', () => openTerminalModal(find(x.dataset.termEdit))));
                el.querySelectorAll('[data-term-assign]').forEach((x) => x.addEventListener('click', () => openTerminalAssignModal(find(x.dataset.termAssign))));
                el.querySelectorAll('[data-term-unassign]').forEach((x) => x.addEventListener('click', () => unassignTerminal(find(x.dataset.termUnassign))));
                el.querySelectorAll('[data-term-toggle]').forEach((x) => x.addEventListener('click', () => toggleTerminal(find(x.dataset.termToggle))));
            },
        });
        return state.tables.terminals;
    }

    async function loadTerminals() {
        const table = terminalsTable();
        const [terminals, routeRes] = await Promise.all([
            fetchAll('/admin/terminals'),
            apiRequest('/public/routes').catch(() => ({ data: [] })),
        ]);
        // Order terminals along the corridor (Mati → Davao) where possible
        const corridor = (routeRes.data || []).find((r) => r.route_code === 'MATI-DAVAO') || (routeRes.data || [])[0];
        const order = new Map((corridor?.stops || []).map((s, i) => [s.code, i]));
        state.terminals = terminals.map((t) => ({ ...t, _order: order.has(t.code) ? order.get(t.code) : 99 }));
        table.setRows(state.terminals);
    }

    async function toggleTerminal(t) {
        if (!t) return;
        const res = await confirmDialog({
            title: t.is_active ? `Deactivate ${t.name}?` : `Activate ${t.name}?`,
            message: t.is_active
                ? 'An inactive terminal is not available for new timekeeper assignments. Route checkpoints and existing records are not changed.'
                : 'The terminal becomes available for timekeeper assignment again.',
            confirmText: t.is_active ? 'Deactivate' : 'Activate',
            tone: t.is_active ? 'danger' : 'primary',
        });
        if (!res.confirmed) return;
        try {
            await apiRequest(`/admin/terminals/${encodeURIComponent(t.id)}/status`, { method: 'PATCH', body: { is_active: !t.is_active } });
            showToast(`Terminal ${t.is_active ? 'deactivated' : 'activated'}.`);
            await loadTerminals();
            ctx.onMutated();
        } catch (err) {
            showToast(err.message || 'Could not update the terminal.', 'danger');
        }
    }

    async function unassignTerminal(t) {
        if (!t?.assigned_timekeeper) return;
        const res = await confirmDialog({
            title: `Remove ${t.assigned_timekeeper.full_name} from ${t.name}?`,
            message: 'Until someone else is assigned, no one can record arrivals and departures at this terminal. The account stays active.',
            confirmText: 'Remove timekeeper',
            tone: 'danger',
        });
        if (!res.confirmed) return;
        try {
            await apiRequest(`/admin/timekeepers/${encodeURIComponent(t.assigned_timekeeper.id)}/assignment`, { method: 'DELETE' });
            showToast('Timekeeper removed from terminal.');
            await loadTerminals();
            ctx.onMutated();
        } catch (err) {
            showToast(err.message || 'Could not remove the timekeeper.', 'danger');
        }
    }

    async function openTerminalAssignModal(t) {
        if (!t) return;
        const tks = (await fetchAll('/admin/timekeepers')).filter((k) => k.is_active);
        const current = t.assigned_timekeeper;
        ctx.openModal(current ? `Change timekeeper · ${t.name}` : `Assign timekeeper · ${t.name}`, `
            <form id="form-term-assign" novalidate>
                <p class="text-muted small">Each terminal has one timekeeper, and each timekeeper covers one terminal. Picking someone who already covers another terminal moves them here and leaves that terminal without a timekeeper.</p>
                ${current ? `<div class="rt-notice mb-3"><i class="bi bi-person-badge"></i><div>Currently assigned: <strong>${escapeHtml(current.full_name)}</strong> (@${escapeHtml(current.username)})</div></div>` : ''}
                <label class="form-label" for="ta-tk">Timekeeper</label>
                <select id="ta-tk" name="timekeeper_id" class="form-select" required>
                    <option value="">Select a timekeeper…</option>
                    <optgroup label="Available">
                        ${tks.filter((k) => !k.assigned_terminal).map((k) => `<option value="${escapeHtml(k.id)}">${escapeHtml(k.full_name)} (@${escapeHtml(k.username)})</option>`).join('') || '<option disabled>No unassigned timekeepers</option>'}
                    </optgroup>
                    <optgroup label="Covering another terminal (will be moved)">
                        ${tks.filter((k) => k.assigned_terminal && k.assigned_terminal.id !== t.id).map((k) => `<option value="${escapeHtml(k.id)}" data-from="${escapeHtml(k.assigned_terminal.name)}">${escapeHtml(k.full_name)} · now at ${escapeHtml(k.assigned_terminal.name)}</option>`).join('')}
                    </optgroup>
                </select>
                <div class="form-text" id="ta-warn"></div>
                <p class="small text-muted mt-3 mb-0">Need a new account? <a href="#timekeepers" data-bs-dismiss="modal">Create one under Timekeepers</a>.</p>
                ${ctx.formFooter(current ? 'Change timekeeper' : 'Assign timekeeper')}
            </form>`, { size: 'md', subtitle: `${t.code} · ${t.location || ''}` });

        const sel = document.getElementById('ta-tk');
        sel.addEventListener('change', () => {
            const from = sel.selectedOptions[0]?.dataset.from;
            document.getElementById('ta-warn').innerHTML = from ? `<span class="text-warning"><i class="bi bi-exclamation-triangle"></i> ${escapeHtml(from)} will be left without a timekeeper.</span>` : '';
        });

        ctx.bindForm('form-term-assign', async (fd) => {
            const tkId = fd.get('timekeeper_id');
            // The terminal must be free before another timekeeper can take it
            if (current && current.id !== tkId) {
                await apiRequest(`/admin/timekeepers/${encodeURIComponent(current.id)}/assignment`, { method: 'DELETE' });
            }
            try {
                await apiRequest(`/admin/timekeepers/${encodeURIComponent(tkId)}/assignment`, { method: 'PUT', body: { terminal_id: t.id } });
            } catch (err) {
                // Restore the previous assignment so the terminal is not left uncovered
                if (current && current.id !== tkId) {
                    await apiRequest(`/admin/timekeepers/${encodeURIComponent(current.id)}/assignment`, { method: 'PUT', body: { terminal_id: t.id } }).catch(() => {});
                }
                throw err;
            }
            ctx.closeModal();
            showToast(`Timekeeper assigned to ${t.name}.`);
            await loadTerminals();
            ctx.onMutated();
        });
    }

    function openTerminalModal(term) {
        const isEdit = Boolean(term);
        ctx.openModal(isEdit ? `Edit ${term.name}` : 'Add a terminal', `
            <form id="form-terminal" novalidate>
                <div class="row g-3">
                    <div class="col-md-4">
                        <label class="form-label" for="term-code">Code</label>
                        <input type="text" id="term-code" name="code" class="form-control text-uppercase" value="${escapeHtml(term?.code || '')}" required>
                    </div>
                    <div class="col-md-8">
                        <label class="form-label" for="term-name">Name</label>
                        <input type="text" id="term-name" name="name" class="form-control" value="${escapeHtml(term?.name || '')}" required>
                    </div>
                    <div class="col-12">
                        <label class="form-label" for="term-loc">Location</label>
                        <input type="text" id="term-loc" name="location" class="form-control" value="${escapeHtml(term?.location || '')}" placeholder="e.g. Lupon, Davao Oriental">
                    </div>
                    <div class="col-12">
                        <label class="form-label" for="term-desc">Description <span class="text-muted fw-normal">(optional)</span></label>
                        <textarea id="term-desc" name="description" class="form-control" rows="2">${escapeHtml(term?.description || '')}</textarea>
                    </div>
                </div>
                ${!isEdit ? '<div class="form-text mt-2">New terminals become route checkpoints only once they are added to a route sequence.</div>' : ''}
                ${ctx.formFooter(isEdit ? 'Save changes' : 'Add terminal')}
            </form>`, { size: 'md' });

        ctx.bindForm('form-terminal', async (fd) => {
            await apiRequest(isEdit ? `/admin/terminals/${encodeURIComponent(term.id)}` : '/admin/terminals', {
                method: isEdit ? 'PUT' : 'POST',
                body: {
                    code: fd.get('code'),
                    name: fd.get('name'),
                    location: fd.get('location') || null,
                    description: fd.get('description') || null,
                    is_active: isEdit ? term.is_active : true,
                },
            });
            ctx.closeModal();
            showToast(isEdit ? 'Terminal updated.' : 'Terminal added.');
            await loadTerminals();
        });
    }

    /* ======================================================================
     * Routes & segment ETA settings
     * ==================================================================== */
    async function loadRoutes() {
        const container = document.getElementById('routes-container');
        container.innerHTML = `<div class="col-12">${loadingState('Loading routes…')}</div>`;
        const summaries = await fetchAll('/admin/routes');
        const detailed = (await Promise.all(summaries.map((r) => apiRequest(`/admin/routes/${encodeURIComponent(r.id)}`)))).map((x) => x.data);
        if (!detailed.length) {
            container.innerHTML = `<div class="col-12"><div class="rt-card">${emptyState({ icon: 'bi-signpost-split', title: 'No routes configured' })}</div></div>`;
            return;
        }
        container.innerHTML = detailed.map(routeCard).join('');
        detailed.forEach((r) => wireRouteCard(r));
    }

    function routeCard(r) {
        const stops = r.stops || [];
        const segs = r.segments || [];
        const segAfter = (stop) => segs.find((s) => s.from_terminal_id === stop.terminal_id) || segs.find((s) => s.from_terminal_name === stop.terminal_name);
        const missing = r.segment_count - r.configured_segment_count;
        return `
            <div class="col-12 col-xl-6">
                <div class="rt-card h-100" data-route-card="${escapeHtml(r.id)}">
                    <div class="rt-card-header">
                        <div>
                            <h3 class="rt-card-title"><i class="bi bi-signpost-split"></i>${escapeHtml(r.origin_terminal?.name)} → ${escapeHtml(r.destination_terminal?.name)}</h3>
                            <p class="rt-card-subtitle">${escapeHtml(r.route_code)} · ${r.stop_count} checkpoints · ${r.is_active ? 'Active' : 'Inactive'}</p>
                        </div>
                        <div class="text-end">
                            <div class="fw-bold fs-5" data-route-total>${r.total_estimated_duration_minutes ? formatMinutes(r.total_estimated_duration_minutes) : '—'}</div>
                            <div class="small text-muted">end to end</div>
                        </div>
                    </div>
                    <div class="rt-card-body">
                        <div data-route-warning>${routeWarning(missing, r.segment_count)}</div>
                        <ol class="rt-seq">
                            ${stops.map((s, i) => {
                                const seg = i < stops.length - 1 ? segAfter(s) : null;
                                return `
                                    <li class="rt-seq-stop ${i === 0 || i === stops.length - 1 ? 'is-endpoint' : ''}">
                                        <span class="rt-seq-num">${s.sequence_order}</span>
                                        <div><strong>${escapeHtml(s.terminal_name)}</strong> <span class="small text-muted">${escapeHtml(s.terminal_location || '')}</span>${s.terminal_is_active === false ? ` ${badge('Inactive', '')}` : ''}</div>
                                    </li>
                                    ${seg ? `
                                    <li class="rt-seq-seg">
                                        <span class="rt-seq-line ${seg.estimated_duration_minutes ? '' : 'is-missing'}"></span>
                                        <div class="rt-seq-seg-body">
                                            <label class="visually-hidden" for="seg-${escapeHtml(seg.id)}">Minutes from ${escapeHtml(s.terminal_name)} to ${escapeHtml(stops[i + 1].terminal_name)}</label>
                                            <span class="rt-minutes"><input type="number" id="seg-${escapeHtml(seg.id)}" class="form-control form-control-sm" min="1" max="1440" data-seg-id="${escapeHtml(seg.id)}" value="${seg.estimated_duration_minutes ?? ''}" placeholder="—"><span>min</span></span>
                                            <span class="small text-muted">to ${escapeHtml(stops[i + 1].terminal_name)}</span>
                                        </div>
                                    </li>` : ''}`;
                            }).join('')}
                        </ol>
                    </div>
                    <div class="rt-card-footer d-flex justify-content-between align-items-center gap-2 flex-wrap">
                        <span class="small text-muted" data-route-dirty>Times are used to estimate arrival at each checkpoint.</span>
                        <div class="d-flex gap-2">
                            <button class="btn btn-light btn-sm" data-route-reset disabled>Reset</button>
                            <button class="btn btn-primary btn-sm" data-route-save disabled><i class="bi bi-check2"></i>Save times</button>
                        </div>
                    </div>
                </div>
            </div>`;
    }

    function routeWarning(missing, total) {
        if (!missing) return '<div class="rt-notice is-success mb-3"><i class="bi bi-check2-circle"></i><div>All segment times are set. ETAs are shown to passengers for every checkpoint.</div></div>';
        return `<div class="rt-notice is-warning mb-3"><i class="bi bi-exclamation-triangle"></i><div><strong>${missing} of ${total} segment time${total === 1 ? '' : 's'} missing.</strong> Passengers won't see an ETA for checkpoints beyond a missing segment. Nothing is guessed.</div></div>`;
    }

    function formatMinutes(m) {
        const h = Math.floor(m / 60);
        return h ? `${h} h ${m % 60 ? `${m % 60} min` : ''}`.trim() : `${m} min`;
    }

    function wireRouteCard(r) {
        const card = document.querySelector(`[data-route-card="${CSS.escape(r.id)}"]`);
        const inputs = [...card.querySelectorAll('input[data-seg-id]')];
        const original = new Map(inputs.map((i) => [i.dataset.segId, i.value]));
        const saveBtn = card.querySelector('[data-route-save]');
        const resetBtn = card.querySelector('[data-route-reset]');

        const refresh = () => {
            const vals = inputs.map((i) => i.value.trim());
            const filled = vals.filter((v) => v !== '' && Number(v) > 0);
            const dirty = inputs.some((i) => i.value !== original.get(i.dataset.segId));
            saveBtn.disabled = !dirty;
            resetBtn.disabled = !dirty;
            card.querySelector('[data-route-total]').textContent = filled.length === inputs.length ? formatMinutes(filled.reduce((n, v) => n + Number(v), 0)) : '—';
            card.querySelector('[data-route-warning]').innerHTML = routeWarning(inputs.length - filled.length, inputs.length);
            card.querySelector('[data-route-dirty]').innerHTML = dirty ? '<span class="text-warning fw-semibold"><i class="bi bi-pencil"></i> Unsaved changes</span>' : 'Times are used to estimate arrival at each checkpoint.';
            inputs.forEach((i) => i.closest('.rt-seq-seg').querySelector('.rt-seq-line').classList.toggle('is-missing', !(Number(i.value) > 0)));
        };
        inputs.forEach((i) => i.addEventListener('input', refresh));
        resetBtn.addEventListener('click', () => { inputs.forEach((i) => { i.value = original.get(i.dataset.segId); }); refresh(); });
        saveBtn.addEventListener('click', async () => {
            const segments = inputs.map((i) => ({ segment_id: i.dataset.segId, estimated_duration_minutes: i.value.trim() === '' ? null : Number(i.value.trim()) }));
            if (segments.some((s) => s.estimated_duration_minutes !== null && (!Number.isInteger(s.estimated_duration_minutes) || s.estimated_duration_minutes < 1 || s.estimated_duration_minutes > 1440))) {
                showToast('Each segment time must be a whole number of minutes between 1 and 1440.', 'warning');
                return;
            }
            saveBtn.disabled = true;
            try {
                await apiRequest(`/admin/routes/${encodeURIComponent(r.id)}/segments`, { method: 'PUT', body: { segments } });
                showToast(`Segment times saved for ${r.origin_terminal?.name} → ${r.destination_terminal?.name}.`);
                await loadRoutes();
            } catch (err) {
                showToast(err.message || 'Could not save segment times.', 'danger');
                saveBtn.disabled = false;
            }
        });
    }

    /* ======================================================================
     * Timekeepers (admin-created accounts; one terminal each)
     * ==================================================================== */
    function timekeepersTable() {
        if (state.tables.timekeepers) return state.tables.timekeepers;
        state.tables.timekeepers = new DataTable(document.getElementById('timekeepers-table'), {
            searchKeys: (k) => [k.full_name, k.username, k.email, k.assigned_terminal?.name].join(' '),
            searchPlaceholder: 'Search name, username, email or terminal',
            filters: [
                { key: 'assign', label: 'All timekeepers', options: [{ value: 'yes', label: 'Assigned' }, { value: 'no', label: 'Not assigned' }], test: (k, v) => (v === 'yes' ? Boolean(k.assigned_terminal) : !k.assigned_terminal) },
                { key: 'active', label: 'Any status', options: [{ value: '1', label: 'Active' }, { value: '0', label: 'Inactive' }], test: (k, v) => String(Number(k.is_active)) === v },
            ],
            defaultSort: { key: 'full_name', dir: 'asc' },
            emptyState: { icon: 'bi-person-badge', title: 'No timekeeper accounts', text: 'Create an account for each terminal timekeeper.' },
            columns: [
                { key: 'full_name', label: 'Timekeeper', sortable: true, lead: true, render: (k) => `<strong>${escapeHtml(k.full_name)}</strong><div class="small text-muted">@${escapeHtml(k.username)} · ${escapeHtml(k.email)}</div>` },
                { key: 'terminal', label: 'Terminal', sortable: true, sortValue: (k) => k.assigned_terminal?.name || '', render: (k) => (k.assigned_terminal ? `<span class="fw-semibold">${escapeHtml(k.assigned_terminal.name)}</span> <span class="small text-muted">${escapeHtml(k.assigned_terminal.code)}</span>` : badge('Not assigned', 'warning')) },
                { key: 'last_login_at', label: 'Last sign-in', sortable: true, render: (k) => (k.last_login_at ? `<span title="${escapeHtml(formatDateTime(k.last_login_at))}">${escapeHtml(formatRelative(k.last_login_at))}</span>` : '<span class="text-muted">Never</span>') },
                { key: 'is_active', label: 'Account', sortable: true, sortValue: (k) => (k.is_active ? 0 : 1), render: (k) => `${activeBadge(k.is_active)}${k.must_change_password ? `<div class="small text-muted mt-1"><i class="bi bi-key"></i> Must change password</div>` : ''}` },
                { key: 'actions', label: '', className: 'cell-actions', headClass: 'text-end', render: (k) => `
                    <button class="btn btn-light btn-sm" data-tk-assign="${escapeHtml(k.id)}" ${k.is_active ? '' : 'disabled title="Activate the account first"'}><i class="bi bi-geo-alt"></i>${k.assigned_terminal ? 'Reassign' : 'Assign'}</button>
                    <div class="dropdown d-inline-block">
                        <button class="btn btn-ghost btn-icon btn-sm" data-bs-toggle="dropdown" aria-label="More actions"><i class="bi bi-three-dots"></i></button>
                        <ul class="dropdown-menu dropdown-menu-end">
                            <li><button class="dropdown-item" data-tk-edit="${escapeHtml(k.id)}"><i class="bi bi-pencil"></i>Edit account</button></li>
                            <li><button class="dropdown-item" data-tk-reset="${escapeHtml(k.id)}"><i class="bi bi-key"></i>Reset password</button></li>
                            ${k.assigned_terminal ? `<li><button class="dropdown-item" data-tk-unassign="${escapeHtml(k.id)}"><i class="bi bi-person-dash"></i>Remove from ${escapeHtml(k.assigned_terminal.name)}</button></li>` : ''}
                            <li><hr class="dropdown-divider"></li>
                            <li><button class="dropdown-item ${k.is_active ? 'text-danger' : ''}" data-tk-toggle="${escapeHtml(k.id)}"><i class="bi ${k.is_active ? 'bi-slash-circle' : 'bi-check2-circle'}"></i>${k.is_active ? 'Deactivate account' : 'Activate account'}</button></li>
                        </ul>
                    </div>` },
            ],
            afterRender: (el) => {
                const find = (id) => state.timekeepers.find((k) => k.id === id);
                el.querySelectorAll('[data-tk-assign]').forEach((x) => x.addEventListener('click', () => openAssignModal(find(x.dataset.tkAssign))));
                el.querySelectorAll('[data-tk-edit]').forEach((x) => x.addEventListener('click', () => openEditTimekeeperModal(find(x.dataset.tkEdit))));
                el.querySelectorAll('[data-tk-reset]').forEach((x) => x.addEventListener('click', () => openResetPasswordModal(find(x.dataset.tkReset))));
                el.querySelectorAll('[data-tk-unassign]').forEach((x) => x.addEventListener('click', () => unassignTimekeeper(find(x.dataset.tkUnassign))));
                el.querySelectorAll('[data-tk-toggle]').forEach((x) => x.addEventListener('click', () => toggleTimekeeper(find(x.dataset.tkToggle))));
            },
        });
        return state.tables.timekeepers;
    }

    async function loadTimekeepers() {
        const table = timekeepersTable();
        state.timekeepers = await fetchAll('/admin/timekeepers');
        table.setRows(state.timekeepers);
    }

    async function terminalOptions(tk = null) {
        const terms = (await fetchAll('/admin/terminals?is_active=true'));
        return terms.map((t) => {
            const taken = t.assigned_timekeeper && t.assigned_timekeeper.id !== tk?.id;
            return `<option value="${escapeHtml(t.id)}" ${taken ? 'disabled' : ''} ${tk?.assigned_terminal?.id === t.id ? 'selected' : ''}>${escapeHtml(t.name)} (${escapeHtml(t.code)})${taken ? ` · ${escapeHtml(t.assigned_timekeeper.full_name)}` : ''}</option>`;
        }).join('');
    }

    async function openCreateTimekeeperModal() {
        const opts = await terminalOptions();
        ctx.openModal('Create timekeeper account', `
            <form id="form-new-tk" novalidate autocomplete="off">
                <div class="row g-3">
                    <div class="col-md-6">
                        <label class="form-label" for="tk-name">Full name</label>
                        <input type="text" id="tk-name" name="full_name" class="form-control" required>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label" for="tk-user">Username</label>
                        <input type="text" id="tk-user" name="username" class="form-control" required placeholder="e.g. tk_lupon" autocomplete="off">
                    </div>
                    <div class="col-md-6">
                        <label class="form-label" for="tk-email">Email</label>
                        <input type="email" id="tk-email" name="email" class="form-control" required>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label" for="tk-pass">Temporary password</label>
                        <input type="password" id="tk-pass" name="password" class="form-control" minlength="8" required autocomplete="new-password">
                        <div class="form-text">At least 8 characters. They must change it at first sign-in.</div>
                    </div>
                    <div class="col-12">
                        <label class="form-label" for="tk-term">Terminal <span class="text-muted fw-normal">(optional)</span></label>
                        <select id="tk-term" name="terminal_id" class="form-select">
                            <option value="">Assign later</option>${opts}
                        </select>
                        <div class="form-text">Terminals that already have a timekeeper can't be selected.</div>
                    </div>
                </div>
                ${ctx.formFooter('Create account', { icon: 'bi-person-plus' })}
            </form>`, { subtitle: 'Accounts are created by administrators. There is no self-registration.' });

        ctx.bindForm('form-new-tk', async (fd) => {
            await apiRequest('/admin/timekeepers', {
                method: 'POST',
                body: {
                    full_name: fd.get('full_name'),
                    username: fd.get('username'),
                    email: fd.get('email'),
                    password: fd.get('password'),
                    terminal_id: fd.get('terminal_id') || null,
                    must_change_password: true,
                },
            });
            ctx.closeModal();
            showToast('Timekeeper account created.');
            await loadTimekeepers();
            ctx.onMutated();
        });
    }

    function openEditTimekeeperModal(tk) {
        if (!tk) return;
        ctx.openModal('Edit timekeeper account', `
            <form id="form-edit-tk" novalidate>
                <div class="row g-3">
                    <div class="col-12">
                        <label class="form-label" for="etk-name">Full name</label>
                        <input type="text" id="etk-name" name="full_name" class="form-control" value="${escapeHtml(tk.full_name)}" required>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label" for="etk-user">Username</label>
                        <input type="text" id="etk-user" name="username" class="form-control" value="${escapeHtml(tk.username)}" required>
                    </div>
                    <div class="col-md-6">
                        <label class="form-label" for="etk-email">Email</label>
                        <input type="email" id="etk-email" name="email" class="form-control" value="${escapeHtml(tk.email)}" required>
                    </div>
                </div>
                <div class="form-text mt-2">Role and password are not changed here. Use “Reset password” for a new temporary password.</div>
                ${ctx.formFooter('Save changes')}
            </form>`, { size: 'md', subtitle: `@${tk.username}` });

        ctx.bindForm('form-edit-tk', async (fd) => {
            await apiRequest(`/admin/timekeepers/${encodeURIComponent(tk.id)}`, {
                method: 'PUT',
                body: { full_name: fd.get('full_name'), username: fd.get('username'), email: fd.get('email'), is_active: tk.is_active },
            });
            ctx.closeModal();
            showToast('Timekeeper account updated.');
            await loadTimekeepers();
        });
    }

    async function openAssignModal(tk) {
        if (!tk) return;
        const opts = await terminalOptions(tk);
        ctx.openModal(`${tk.assigned_terminal ? 'Reassign' : 'Assign'} terminal · ${tk.full_name}`, `
            <form id="form-assign-tk" novalidate>
                <p class="small text-muted">One timekeeper per terminal. Terminals already covered by someone else are disabled.${tk.assigned_terminal ? ` Moving ${escapeHtml(tk.full_name)} leaves ${escapeHtml(tk.assigned_terminal.name)} without a timekeeper.` : ''}</p>
                <label class="form-label" for="as-term">Terminal</label>
                <select id="as-term" name="terminal_id" class="form-select" required>
                    <option value="">Select a terminal…</option>${opts}
                </select>
                ${ctx.formFooter('Save assignment')}
            </form>`, { size: 'md', subtitle: `@${tk.username}` });

        ctx.bindForm('form-assign-tk', async (fd) => {
            await apiRequest(`/admin/timekeepers/${encodeURIComponent(tk.id)}/assignment`, { method: 'PUT', body: { terminal_id: fd.get('terminal_id') } });
            ctx.closeModal();
            showToast('Terminal assignment saved.');
            await loadTimekeepers();
            ctx.onMutated();
        });
    }

    async function unassignTimekeeper(tk) {
        if (!tk?.assigned_terminal) return;
        const res = await confirmDialog({
            title: `Remove ${tk.full_name} from ${tk.assigned_terminal.name}?`,
            message: 'The terminal will have no timekeeper until someone is assigned. The account stays active.',
            confirmText: 'Remove',
            tone: 'danger',
        });
        if (!res.confirmed) return;
        try {
            await apiRequest(`/admin/timekeepers/${encodeURIComponent(tk.id)}/assignment`, { method: 'DELETE' });
            showToast('Timekeeper removed from terminal.');
            await loadTimekeepers();
            ctx.onMutated();
        } catch (err) {
            showToast(err.message || 'Could not remove the assignment.', 'danger');
        }
    }

    async function toggleTimekeeper(tk) {
        if (!tk) return;
        const res = await confirmDialog({
            title: tk.is_active ? `Deactivate ${tk.full_name}?` : `Activate ${tk.full_name}?`,
            message: tk.is_active ? 'They will no longer be able to sign in or record checkpoints.' : 'They will be able to sign in again.',
            confirmText: tk.is_active ? 'Deactivate' : 'Activate',
            tone: tk.is_active ? 'danger' : 'primary',
        });
        if (!res.confirmed) return;
        try {
            await apiRequest(`/admin/timekeepers/${encodeURIComponent(tk.id)}/status`, { method: 'PATCH', body: { is_active: !tk.is_active } });
            showToast('Account status updated.');
            await loadTimekeepers();
            ctx.onMutated();
        } catch (err) {
            showToast(err.message || 'Could not update the account.', 'danger');
        }
    }

    function openResetPasswordModal(tk) {
        if (!tk) return;
        ctx.openModal('Reset password', `
            <form id="form-reset-tk-pw" novalidate autocomplete="off">
                <label class="form-label" for="rp-pass">New temporary password</label>
                <input type="password" id="rp-pass" name="new_password" class="form-control" minlength="8" required autocomplete="new-password">
                <div class="form-text">At least 8 characters. Share it with the timekeeper securely.</div>
                <div class="form-check mt-3">
                    <input class="form-check-input" type="checkbox" name="must_change_password" id="chk-must-change" checked>
                    <label class="form-check-label" for="chk-must-change">Require a new password at next sign-in</label>
                </div>
                ${ctx.formFooter('Reset password', { tone: 'warning' })}
            </form>`, { size: 'md', subtitle: `${tk.full_name} · @${tk.username}` });

        ctx.bindForm('form-reset-tk-pw', async (fd, form) => {
            await apiRequest(`/admin/timekeepers/${encodeURIComponent(tk.id)}/reset-password`, {
                method: 'POST',
                body: { new_password: fd.get('new_password'), must_change_password: form.querySelector('#chk-must-change').checked },
            });
            ctx.closeModal();
            showToast(`Password reset for @${tk.username}.`);
            await loadTimekeepers();
        });
    }

    /* ======================================================================
     * Wiring
     * ==================================================================== */
    function bind() {
        document.getElementById('btn-new-bus').addEventListener('click', () => openBusModal(null));
        document.getElementById('btn-new-driver').addEventListener('click', () => openDriverModal(null));
        document.getElementById('btn-new-terminal').addEventListener('click', () => openTerminalModal(null));
        document.getElementById('btn-routes-refresh').addEventListener('click', () => loadRoutes());
        document.getElementById('btn-new-timekeeper').addEventListener('click', async (e) => {
            const b = e.currentTarget;
            b.disabled = true;
            try { await openCreateTimekeeperModal(); } catch (err) { showToast(err.message, 'danger'); } finally { b.disabled = false; }
        });
    }

    return { bind, loadBuses, loadDrivers, loadTerminals, loadRoutes, loadTimekeepers };
}
