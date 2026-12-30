/**
 * Admin › Fleet & Network
 * Buses, Drivers, Terminals (incl. timekeeper assignment), Routes & ETAs
 * (segment minutes) and Timekeeper accounts, including approving or declining
 * self-registered timekeepers.
 */

import {
    apiRequest,
    escapeHtml,
    formatDateTime,
    formatDuration,
    formatErrorDetails,
    formatRelative,
    renderBusTypeBadge,
    renderPlate,
    showToast,
} from './api.js';
import { confirmDialog, createTable, emptyState, errorState, skeletonBlock, withBusy } from './ui.js';

const BUS_STATUS = {
    active: { label: 'Active', tone: 'success' },
    maintenance: { label: 'Maintenance', tone: 'warning' },
    inactive: { label: 'Inactive', tone: 'neutral' },
};
/** Statuses an admin can pick; older "maintenance" buses still display correctly. */
const BUS_CHOICES = ['active', 'inactive'];
const activeBadge = (on) => `<span class="rt-badge is-${on ? 'success' : 'neutral'}">${on ? 'Active' : 'Inactive'}</span>`;

/** Every timekeeper, across all pages, so a long list never hides accounts. */
async function fetchAllTimekeepers() {
    const byId = new Map();
    for (let page = 1, pages = 1; page <= pages; page += 1) {
        const res = await apiRequest(`/admin/timekeepers?per_page=100&page=${page}`);
        (res.data || []).forEach((k) => byId.set(k.id, k));
        pages = res.meta?.total_pages || 1;
    }
    return [...byId.values()];
}

/** Strict Philippine format rules mirroring src/Core/Validator.php. */
const FORMAT_PATTERNS = {
    busNumber: /^(?:[A-Z]{1,4}-)?\d{1,5}[A-Z]?$/,
    plateNumber: /^[A-Z]{2,3}[\s-]\d{3,4}$/,
    personName: /^[\p{L}][\p{L}\s'.-]{1,149}$/u,
    licenseNumber: /^[A-Z]\d{2}-\d{2}-\d{6}$/,
    phMobile: /^(?:09\d{9}|\+639\d{9})$/,
    terminalCode: /^[A-Z][A-Z0-9_-]{1,19}$/,
    terminalName: /^[\p{L}][\p{L}0-9\s.,'()/-]{1,119}$/u,
    username: /^[a-zA-Z][a-zA-Z0-9._-]{2,31}$/,
    email: /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/,
};

/** Formats typed LTO driver's license text into X00-00-000000 automatically. */
function formatLtoLicense(raw) {
    const clean = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!clean) return '';
    const p1 = clean.slice(0, 3);
    const p2 = clean.slice(3, 5);
    const p3 = clean.slice(5, 11);
    return [p1, p2, p3].filter(Boolean).join('-');
}

/** Validates a modal form against field rules and renders inline invalid feedback. */
function validateFormFields(form, rules) {
    let firstInvalid = null;
    for (const [name, rule] of Object.entries(rules)) {
        const input = form.querySelector(`[name="${name}"]`);
        if (!input) continue;
        const val = String(input.value || '').trim();
        let errorMsg = '';

        if (rule.required && !val) {
            errorMsg = rule.requiredMsg || 'This field is required.';
        } else if (val) {
            const checkVal = rule.transform ? rule.transform(val) : val;
            if (rule.test && !rule.test(checkVal)) {
                errorMsg = rule.message;
            }
        }

        const feedbackEl = input.parentElement?.querySelector('.invalid-feedback');
        if (errorMsg) {
            input.classList.add('is-invalid');
            if (feedbackEl) feedbackEl.textContent = errorMsg;
            if (!firstInvalid) firstInvalid = input;
        } else {
            input.classList.remove('is-invalid');
            if (feedbackEl) feedbackEl.textContent = '';
        }
    }
    if (firstInvalid) {
        firstInvalid.focus();
        return false;
    }
    return true;
}

/** Clears invalid state as the user edits fields. */
function bindClearInvalidOnInput(form) {
    form.querySelectorAll('input, textarea, select').forEach((el) => {
        el.addEventListener('input', () => {
            el.classList.remove('is-invalid');
            const fb = el.parentElement?.querySelector('.invalid-feedback');
            if (fb) fb.textContent = '';
        });
    });
}

export function createFleetModule(ctx) {
    // ======================================================================
    // Buses
    // ======================================================================
    const busTable = createTable(document.getElementById('buses-table'), {
        colspan: 6,
        countNoun: 'buses',
        empty: { icon: 'bi-bus-front', title: 'No buses yet', text: 'Add the first bus to start dispatching.' },
        searchText: (b) => [b.bus_number, b.plate_number, b.notes].join(' '),
        filters: { type: (b, v) => b.bus_type === v, status: (b, v) => b.status === v },
        sorters: {
            number: (b) => b.bus_number,
            plate: (b) => b.plate_number,
            type: (b) => b.bus_type,
            status: (b) => b.status,
        },
        defaultSort: { key: 'number', dir: 'asc' },
        renderRow: (b) => {
            const st = BUS_STATUS[b.status] || BUS_STATUS.inactive;
            const others = BUS_CHOICES.filter((s) => s !== b.status);
            return `
                <tr>
                    <td data-label="Bus"><span class="rt-cell-title">Bus ${escapeHtml(b.bus_number)}</span></td>
                    <td data-label="Plate number">${renderPlate(b.plate_number)}</td>
                    <td data-label="Type">${renderBusTypeBadge(b.bus_type)}</td>
                    <td data-label="Status"><span class="rt-badge is-${st.tone}">${st.label}</span></td>
                    <td data-label="Notes" class="rt-small rt-muted">${b.notes ? `<span class="rt-truncate d-inline-block" style="max-width:220px">${escapeHtml(b.notes)}</span>` : '<span class="rt-subtle">—</span>'}</td>
                    <td class="text-end">
                        <div class="rt-actions">
                            <button class="btn btn-secondary btn-sm" data-edit-bus="${escapeHtml(b.id)}"><i class="bi bi-pencil"></i>Edit</button>
                            <div class="dropdown">
                                <button class="btn btn-icon btn-sm btn-secondary" data-bs-toggle="dropdown" aria-expanded="false" aria-label="Change status of bus ${escapeHtml(b.bus_number)}"><i class="bi bi-three-dots"></i></button>
                                <ul class="dropdown-menu dropdown-menu-end">
                                    <li class="dropdown-header">Set status</li>
                                    ${others.map((s) => `<li><button class="dropdown-item" data-bus-status="${escapeHtml(b.id)}" data-next="${s}">${BUS_STATUS[s].label}</button></li>`).join('')}
                                    <li><hr class="dropdown-divider"></li>
                                    <li><button class="dropdown-item text-danger" data-delete-bus="${escapeHtml(b.id)}"><i class="bi bi-trash3"></i>Delete bus</button></li>
                                </ul>
                            </div>
                        </div>
                    </td>
                </tr>`;
        },
        onRendered: (body) => {
            body.querySelectorAll('[data-edit-bus]').forEach((btn) => btn.addEventListener('click', () => openBusModal(busTable.rows.find((b) => b.id === btn.getAttribute('data-edit-bus')))));
            body.querySelectorAll('[data-bus-status]').forEach((btn) => btn.addEventListener('click', () => setBusStatus(busTable.rows.find((b) => b.id === btn.getAttribute('data-bus-status')), btn.getAttribute('data-next'))));
            body.querySelectorAll('[data-delete-bus]').forEach((btn) => btn.addEventListener('click', () => deleteBus(busTable.rows.find((b) => b.id === btn.getAttribute('data-delete-bus')))));
        },
    });
    document.getElementById('btn-new-bus').addEventListener('click', () => openBusModal(null));

    async function loadBuses({ silent = false } = {}) {
        if (!silent) busTable.setLoading();
        try {
            busTable.setRows((await apiRequest('/admin/buses?per_page=100')).data || []);
        } catch (err) {
            busTable.setError(formatErrorDetails(err));
            throw err;
        }
    }

    async function setBusStatus(bus, status) {
        if (!bus) return;
        const ok = await confirmDialog({
            title: `Set Bus ${bus.bus_number} to ${BUS_STATUS[status].label.toLowerCase()}?`,
            bodyHtml: status === 'active'
                ? '<p class="mb-0">The bus can be dispatched and scheduled again.</p>'
                : '<p class="mb-0">The bus can no longer be dispatched. Trips already scheduled are not changed.</p>',
            confirmLabel: `Set ${BUS_STATUS[status].label.toLowerCase()}`,
            tone: status === 'active' ? 'primary' : 'warning',
        });
        if (!ok) return;
        try {
            await apiRequest(`/admin/buses/${encodeURIComponent(bus.id)}/status`, { method: 'PATCH', body: { status, is_active: status === 'active' } });
            showToast(`Bus ${bus.bus_number} is now ${BUS_STATUS[status].label.toLowerCase()}.`);
            await loadBuses({ silent: true });
            ctx.onDataMutated();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    }

    async function deleteBus(bus) {
        if (!bus) return;
        const ok = await confirmDialog({
            title: `Delete Bus ${bus.bus_number}?`,
            bodyHtml: `<p class="mb-2">This permanently removes <strong>Bus ${escapeHtml(bus.bus_number)}</strong> (${escapeHtml(bus.plate_number)}) from the fleet.</p>
                <p class="mb-0 rt-small rt-muted">A bus that has already been dispatched can't be deleted, because its past trips and reports depend on it. Set it to <strong>Inactive</strong> instead to retire it.</p>`,
            confirmLabel: 'Delete bus',
            tone: 'danger',
        });
        if (!ok) return;
        try {
            await apiRequest(`/admin/buses/${encodeURIComponent(bus.id)}`, { method: 'DELETE' });
            showToast(`Bus ${bus.bus_number} deleted.`);
            await loadBuses({ silent: true });
            ctx.onDataMutated();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    }

    function openBusModal(bus) {
        const isEdit = Boolean(bus);
        const body = ctx.openModal(isEdit ? `Edit Bus ${bus.bus_number}` : 'Add a bus', `
            <form novalidate>
                <div class="rt-form-grid">
                    <div>
                        <label class="form-label" for="bus-number">Bus number</label>
                        <input type="text" id="bus-number" name="bus_number" class="form-control text-uppercase" value="${escapeHtml(bus?.bus_number || '')}" required maxlength="20" placeholder="e.g. 001 or DM-101">
                        <div class="invalid-feedback"></div>
                        <div class="form-text">Digits or short prefix + digits (e.g., 001, DM-101).</div>
                    </div>
                    <div>
                        <label class="form-label" for="bus-plate">Plate number</label>
                        <input type="text" id="bus-plate" name="plate_number" class="form-control text-uppercase" value="${escapeHtml(bus?.plate_number || '')}" required maxlength="10" placeholder="e.g. LAB 1234">
                        <div class="invalid-feedback"></div>
                        <div class="form-text">Philippine LTO format: 2–3 letters + space/hyphen + 3–4 digits.</div>
                    </div>
                    <div>
                        <label class="form-label" for="bus-type">Type</label>
                        <select id="bus-type" name="bus_type" class="form-select" required>
                            <option value="ac" ${bus?.bus_type === 'ac' ? 'selected' : ''}>Aircon</option>
                            <option value="non_ac" ${bus?.bus_type === 'non_ac' ? 'selected' : ''}>Non-aircon</option>
                        </select>
                    </div>
                    <div>
                        <label class="form-label" for="bus-status">Status</label>
                        <select id="bus-status" name="status" class="form-select" required>
                            ${BUS_CHOICES.map((k) => `<option value="${k}" ${(bus?.status === 'active' || !bus ? 'active' : 'inactive') === k ? 'selected' : ''}>${BUS_STATUS[k].label}</option>`).join('')}
                        </select>
                    </div>
                    <div class="is-full">
                        <label class="form-label" for="bus-notes">Notes <span class="rt-optional">(optional)</span></label>
                        <textarea id="bus-notes" name="notes" class="form-control" rows="2" maxlength="1000">${escapeHtml(bus?.notes || '')}</textarea>
                    </div>
                </div>
                <div class="rt-form-actions">
                    <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
                    <button type="submit" class="btn btn-primary">${isEdit ? 'Save changes' : 'Add bus'}</button>
                </div>
            </form>`);
        const busForm = body.querySelector('form');
        bindClearInvalidOnInput(busForm);
        const plateInput = busForm.querySelector('#bus-plate');
        plateInput.addEventListener('input', () => {
            plateInput.value = plateInput.value.toUpperCase().replace(/[^A-Z0-9\s-]/g, '');
        });
        const busNumInput = busForm.querySelector('#bus-number');
        busNumInput.addEventListener('input', () => {
            busNumInput.value = busNumInput.value.toUpperCase().replace(/[^A-Z0-9-]/g, '');
        });
        busForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const valid = validateFormFields(busForm, {
                bus_number: {
                    required: true,
                    requiredMsg: 'Bus number is required.',
                    transform: (v) => v.toUpperCase(),
                    test: (v) => FORMAT_PATTERNS.busNumber.test(v),
                    message: 'Use digits or prefix + digits (e.g., 001, 101, or DM-101).',
                },
                plate_number: {
                    required: true,
                    requiredMsg: 'Plate number is required.',
                    transform: (v) => v.toUpperCase().replace(/\s+/g, ' '),
                    test: (v) => FORMAT_PATTERNS.plateNumber.test(v),
                    message: 'Use Philippine LTO format: e.g. LAB 1234 or LAD-4501.',
                },
            });
            if (!valid || !busForm.reportValidity()) return;
            const fd = new FormData(busForm);
            const status = fd.get('status');
            await withBusy(e.submitter, async () => {
                try {
                    await apiRequest(isEdit ? `/admin/buses/${encodeURIComponent(bus.id)}` : '/admin/buses', {
                        method: isEdit ? 'PUT' : 'POST',
                        body: {
                            bus_number: String(fd.get('bus_number')).trim().toUpperCase(),
                            plate_number: String(fd.get('plate_number')).trim().toUpperCase().replace(/\s+/g, ' '),
                            bus_type: fd.get('bus_type'),
                            // Seats are no longer shown; keep whatever was stored before.
                            seat_capacity: bus?.seat_capacity ?? null,
                            status,
                            is_active: status === 'active',
                            notes: String(fd.get('notes') || '').trim() || null,
                        },
                    });
                    ctx.closeModal();
                    showToast(isEdit ? 'Bus updated.' : 'Bus added.');
                    await loadBuses({ silent: true });
                    ctx.onDataMutated();
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    }

    // ======================================================================
    // Drivers
    // ======================================================================
    const driverTable = createTable(document.getElementById('drivers-table'), {
        colspan: 5,
        countNoun: 'drivers',
        empty: { icon: 'bi-person-vcard', title: 'No drivers yet', text: 'Add drivers so they can be assigned to trips.' },
        searchText: (d) => [d.full_name, d.license_number, d.contact_number].join(' '),
        filters: { status: (d, v) => (v === 'active' ? d.is_active : !d.is_active) },
        sorters: { name: (d) => d.full_name, license: (d) => d.license_number, status: (d) => (d.is_active ? 0 : 1) },
        defaultSort: { key: 'name', dir: 'asc' },
        renderRow: (d) => `
            <tr>
                <td data-label="Driver"><div class="d-flex align-items-center gap-2"><span class="rt-avatar is-sm">${escapeHtml(initialsOf(d.full_name))}</span><span class="rt-cell-title">${escapeHtml(d.full_name)}</span></div></td>
                <td data-label="License number"><span class="rt-code">${escapeHtml(d.license_number)}</span></td>
                <td data-label="Contact" class="rt-small">${d.contact_number ? escapeHtml(d.contact_number) : '<span class="rt-subtle">—</span>'}</td>
                <td data-label="Status">${activeBadge(d.is_active)}</td>
                <td class="text-end">
                    <div class="rt-actions">
                        <button class="btn btn-secondary btn-sm" data-edit-driver="${escapeHtml(d.id)}"><i class="bi bi-pencil"></i>Edit</button>
                        <button class="btn btn-sm ${d.is_active ? 'btn-ghost-danger' : 'btn-ghost'}" data-toggle-driver="${escapeHtml(d.id)}">${d.is_active ? 'Deactivate' : 'Activate'}</button>
                    </div>
                </td>
            </tr>`,
        onRendered: (body) => {
            body.querySelectorAll('[data-edit-driver]').forEach((btn) => btn.addEventListener('click', () => openDriverModal(driverTable.rows.find((d) => d.id === btn.getAttribute('data-edit-driver')))));
            body.querySelectorAll('[data-toggle-driver]').forEach((btn) => btn.addEventListener('click', () => toggleDriver(driverTable.rows.find((d) => d.id === btn.getAttribute('data-toggle-driver')), btn)));
        },
    });
    document.getElementById('btn-new-driver').addEventListener('click', () => openDriverModal(null));

    async function loadDrivers({ silent = false } = {}) {
        if (!silent) driverTable.setLoading();
        try {
            driverTable.setRows((await apiRequest('/admin/drivers?per_page=100')).data || []);
        } catch (err) {
            driverTable.setError(formatErrorDetails(err));
            throw err;
        }
    }

    async function toggleDriver(d, btn) {
        if (!d) return;
        const next = !d.is_active;
        const ok = await confirmDialog({
            title: `${next ? 'Activate' : 'Deactivate'} ${d.full_name}?`,
            bodyHtml: next ? '<p class="mb-0">The driver can be assigned to trips again.</p>' : '<p class="mb-0">The driver can no longer be assigned to new trips. Existing trips are not changed.</p>',
            confirmLabel: next ? 'Activate' : 'Deactivate',
            tone: next ? 'primary' : 'danger',
        });
        if (!ok) return;
        await withBusy(btn, async () => {
            try {
                await apiRequest(`/admin/drivers/${encodeURIComponent(d.id)}/status`, { method: 'PATCH', body: { is_active: next } });
                showToast(`${d.full_name} ${next ? 'activated' : 'deactivated'}.`);
                await loadDrivers({ silent: true });
            } catch (err) {
                showToast(formatErrorDetails(err), 'danger');
            }
        });
    }

    function openDriverModal(driver) {
        const isEdit = Boolean(driver);
        const body = ctx.openModal(isEdit ? 'Edit driver' : 'Add a driver', `
            <form novalidate>
                <div class="rt-form-grid">
                    <div class="is-full">
                        <label class="form-label" for="drv-name">Full name</label>
                        <input type="text" id="drv-name" name="full_name" class="form-control" value="${escapeHtml(driver?.full_name || '')}" required maxlength="150" placeholder="e.g. Juan Dela Cruz">
                        <div class="invalid-feedback"></div>
                        <div class="form-text">Letters only — no numbers or special symbols.</div>
                    </div>
                    <div>
                        <label class="form-label" for="drv-license">License number</label>
                        <input type="text" id="drv-license" name="license_number" class="form-control text-uppercase" value="${escapeHtml(driver?.license_number || '')}" required maxlength="13" placeholder="e.g. L02-18-004512">
                        <div class="invalid-feedback"></div>
                        <div class="form-text">Philippine LTO format: X00-00-000000.</div>
                    </div>
                    <div>
                        <label class="form-label" for="drv-contact">Contact number <span class="rt-optional">(optional)</span></label>
                        <input type="tel" id="drv-contact" name="contact_number" class="form-control" value="${escapeHtml(driver?.contact_number || '')}" maxlength="16" placeholder="e.g. 09171234567">
                        <div class="invalid-feedback"></div>
                        <div class="form-text">PH mobile: 09XXXXXXXXX or +639XXXXXXXXX.</div>
                    </div>
                </div>
                <div class="rt-form-actions">
                    <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
                    <button type="submit" class="btn btn-primary">${isEdit ? 'Save changes' : 'Add driver'}</button>
                </div>
            </form>`);
        const drvForm = body.querySelector('form');
        bindClearInvalidOnInput(drvForm);
        const drvNameInput = drvForm.querySelector('#drv-name');
        drvNameInput.addEventListener('input', () => {
            drvNameInput.value = drvNameInput.value.replace(/[0-9]/g, '');
        });
        const drvLicenseInput = drvForm.querySelector('#drv-license');
        drvLicenseInput.addEventListener('input', () => {
            drvLicenseInput.value = formatLtoLicense(drvLicenseInput.value);
        });
        const drvContactInput = drvForm.querySelector('#drv-contact');
        drvContactInput.addEventListener('input', () => {
            drvContactInput.value = drvContactInput.value.replace(/[^0-9+\s-]/g, '');
        });
        drvForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const valid = validateFormFields(drvForm, {
                full_name: {
                    required: true,
                    requiredMsg: 'Driver full name is required.',
                    test: (v) => FORMAT_PATTERNS.personName.test(v) && (v.match(/\p{L}/gu) || []).length >= 2,
                    message: 'Enter a valid name using letters only (e.g., Juan Dela Cruz).',
                },
                license_number: {
                    required: true,
                    requiredMsg: 'LTO license number is required.',
                    transform: (v) => v.toUpperCase(),
                    test: (v) => FORMAT_PATTERNS.licenseNumber.test(v),
                    message: 'Use Philippine LTO format: X00-00-000000 (e.g., L02-18-004512).',
                },
                contact_number: {
                    required: false,
                    transform: (v) => v.replace(/[\s-]+/g, ''),
                    test: (v) => FORMAT_PATTERNS.phMobile.test(v),
                    message: 'Use a valid PH mobile number: 09XXXXXXXXX or +639XXXXXXXXX.',
                },
            });
            if (!valid || !drvForm.reportValidity()) return;
            const fd = new FormData(drvForm);
            await withBusy(e.submitter, async () => {
                try {
                    await apiRequest(isEdit ? `/admin/drivers/${encodeURIComponent(driver.id)}` : '/admin/drivers', {
                        method: isEdit ? 'PUT' : 'POST',
                        body: {
                            full_name: String(fd.get('full_name')).trim().replace(/\s+/g, ' '),
                            license_number: String(fd.get('license_number')).trim().toUpperCase(),
                            contact_number: String(fd.get('contact_number') || '').trim().replace(/[\s-]+/g, '') || null,
                            is_active: isEdit ? driver.is_active : true,
                        },
                    });
                    ctx.closeModal();
                    showToast(isEdit ? 'Driver updated.' : 'Driver added.');
                    await loadDrivers({ silent: true });
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    }

    // ======================================================================
    // Terminals
    // ======================================================================
    const termTable = createTable(document.getElementById('terminals-table'), {
        colspan: 5,
        countNoun: 'terminals',
        empty: { icon: 'bi-geo-alt', title: 'No terminals yet' },
        searchText: (t) => [t.code, t.name, t.location, t.assigned_timekeeper?.full_name, t.assigned_timekeeper?.username].join(' '),
        filters: {
            coverage: (t, v) => {
                if (v === 'inactive') return !t.is_active;
                if (v === 'assigned') return Boolean(t.assigned_timekeeper);
                return t.is_active && !t.assigned_timekeeper;
            },
        },
        sorters: { code: (t) => t.code, name: (t) => t.name, tk: (t) => t.assigned_timekeeper?.full_name || '', status: (t) => (t.is_active ? 0 : 1) },
        renderRow: (t) => `
            <tr>
                <td data-label="Code"><span class="rt-code">${escapeHtml(t.code)}</span></td>
                <td data-label="Terminal"><div class="rt-cell-title">${escapeHtml(t.name)}</div><div class="rt-cell-sub">${escapeHtml(t.location || '—')}</div></td>
                <td data-label="Timekeeper">${t.assigned_timekeeper
                    ? `<div class="d-flex align-items-center gap-2"><span class="rt-avatar is-sm">${escapeHtml(initialsOf(t.assigned_timekeeper.full_name))}</span><div><div class="rt-small rt-ink rt-fw-600">${escapeHtml(t.assigned_timekeeper.full_name)}</div><div class="rt-cell-sub">@${escapeHtml(t.assigned_timekeeper.username)}</div></div></div>`
                    : `<span class="rt-badge is-${t.is_active ? 'warning' : 'neutral'}">${t.is_active ? 'No timekeeper' : 'Unassigned'}</span>`}</td>
                <td data-label="Status">${activeBadge(t.is_active)}</td>
                <td class="text-end">
                    <div class="rt-actions">
                        ${t.is_active ? `<button class="btn btn-sm ${t.assigned_timekeeper ? 'btn-secondary' : 'btn-primary'}" data-assign-term="${escapeHtml(t.id)}"><i class="bi bi-person-${t.assigned_timekeeper ? 'gear' : 'plus'}"></i>${t.assigned_timekeeper ? 'Change' : 'Assign'} timekeeper</button>` : ''}
                        <div class="dropdown">
                            <button class="btn btn-icon btn-sm btn-secondary" data-bs-toggle="dropdown" aria-expanded="false" aria-label="More actions for ${escapeHtml(t.name)}"><i class="bi bi-three-dots"></i></button>
                            <ul class="dropdown-menu dropdown-menu-end">
                                <li><button class="dropdown-item" data-edit-term="${escapeHtml(t.id)}"><i class="bi bi-pencil"></i>Edit details</button></li>
                                ${t.assigned_timekeeper ? `<li><button class="dropdown-item" data-unassign-term="${escapeHtml(t.id)}"><i class="bi bi-person-dash"></i>Remove timekeeper</button></li>` : ''}
                                <li><hr class="dropdown-divider"></li>
                                <li><button class="dropdown-item ${t.is_active ? 'text-danger' : ''}" data-toggle-term="${escapeHtml(t.id)}"><i class="bi bi-${t.is_active ? 'slash-circle' : 'check-circle'}"></i>${t.is_active ? 'Deactivate' : 'Activate'}</button></li>
                            </ul>
                        </div>
                    </div>
                </td>
            </tr>`,
        onRendered: (body) => {
            const find = (id) => termTable.rows.find((t) => t.id === id);
            body.querySelectorAll('[data-edit-term]').forEach((b) => b.addEventListener('click', () => openTerminalModal(find(b.getAttribute('data-edit-term')))));
            body.querySelectorAll('[data-assign-term]').forEach((b) => b.addEventListener('click', () => openTerminalAssignModal(find(b.getAttribute('data-assign-term')))));
            body.querySelectorAll('[data-unassign-term]').forEach((b) => b.addEventListener('click', () => unassignTerminal(find(b.getAttribute('data-unassign-term')))));
            body.querySelectorAll('[data-toggle-term]').forEach((b) => b.addEventListener('click', () => toggleTerminal(find(b.getAttribute('data-toggle-term')))));
        },
    });

    async function loadTerminals({ silent = false } = {}) {
        if (!silent) termTable.setLoading();
        try {
            termTable.setRows((await apiRequest('/admin/terminals?per_page=100')).data || []);
        } catch (err) {
            termTable.setError(formatErrorDetails(err));
            throw err;
        }
    }

    function openTerminalModal(term) {
        const isEdit = Boolean(term);
        const body = ctx.openModal(isEdit ? `Edit ${term.name}` : 'Add a terminal', `
            <form novalidate>
                <div class="rt-form-grid">
                    <div>
                        <label class="form-label" for="term-code">Code</label>
                        <input type="text" id="term-code" name="code" class="form-control text-uppercase" value="${escapeHtml(term?.code || '')}" required maxlength="20" placeholder="e.g. MATI">
                        <div class="invalid-feedback"></div>
                        <div class="form-text">Starts with a letter (e.g., MATI, TAGUM).</div>
                    </div>
                    <div>
                        <label class="form-label" for="term-name">Name</label>
                        <input type="text" id="term-name" name="name" class="form-control" value="${escapeHtml(term?.name || '')}" required maxlength="120" placeholder="e.g. Mati Bus Terminal">
                        <div class="invalid-feedback"></div>
                    </div>
                    <div class="is-full">
                        <label class="form-label" for="term-loc">Location <span class="rt-optional">(optional)</span></label>
                        <input type="text" id="term-loc" name="location" class="form-control" value="${escapeHtml(term?.location || '')}" maxlength="255" placeholder="e.g. Mati City, Davao Oriental">
                    </div>
                    <div class="is-full">
                        <label class="form-label" for="term-desc">Description <span class="rt-optional">(optional)</span></label>
                        <textarea id="term-desc" name="description" class="form-control" rows="2" maxlength="1000">${escapeHtml(term?.description || '')}</textarea>
                    </div>
                </div>
                ${isEdit ? '' : '<div class="rt-callout is-info mt-3"><i class="bi bi-info-circle"></i><div>A new terminal is not on a route until it is added to the route’s stops.</div></div>'}
                <div class="rt-form-actions">
                    <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
                    <button type="submit" class="btn btn-primary">${isEdit ? 'Save changes' : 'Add terminal'}</button>
                </div>
            </form>`);
        const termForm = body.querySelector('form');
        bindClearInvalidOnInput(termForm);
        const termCodeInput = termForm.querySelector('#term-code');
        termCodeInput.addEventListener('input', () => {
            termCodeInput.value = termCodeInput.value.toUpperCase().replace(/[^A-Z0-9_-]/g, '');
        });
        termForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const valid = validateFormFields(termForm, {
                code: {
                    required: true,
                    requiredMsg: 'Terminal code is required.',
                    transform: (v) => v.toUpperCase(),
                    test: (v) => FORMAT_PATTERNS.terminalCode.test(v),
                    message: 'Start with a letter; use uppercase letters, digits, - or _ (e.g., MATI).',
                },
                name: {
                    required: true,
                    requiredMsg: 'Terminal name is required.',
                    test: (v) => FORMAT_PATTERNS.terminalName.test(v),
                    message: 'Terminal name must start with a letter (e.g., Mati Bus Terminal).',
                },
            });
            if (!valid || !termForm.reportValidity()) return;
            const fd = new FormData(termForm);
            await withBusy(e.submitter, async () => {
                try {
                    await apiRequest(isEdit ? `/admin/terminals/${encodeURIComponent(term.id)}` : '/admin/terminals', {
                        method: isEdit ? 'PUT' : 'POST',
                        body: {
                            code: String(fd.get('code')).trim().toUpperCase(),
                            name: String(fd.get('name')).trim(),
                            location: String(fd.get('location') || '').trim() || null,
                            description: String(fd.get('description') || '').trim() || null,
                            is_active: isEdit ? term.is_active : true,
                        },
                    });
                    ctx.closeModal();
                    showToast(isEdit ? 'Terminal updated.' : 'Terminal added.');
                    await loadTerminals({ silent: true });
                    ctx.onDataMutated();
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    }

    async function toggleTerminal(t) {
        if (!t) return;
        const next = !t.is_active;
        const ok = await confirmDialog({
            title: `${next ? 'Activate' : 'Deactivate'} ${t.name}?`,
            bodyHtml: next
                ? '<p class="mb-0">The terminal can receive a timekeeper and checkpoint reports again.</p>'
                : '<p class="mb-0">The terminal is taken out of service. Timekeepers cannot be assigned to an inactive terminal.</p>',
            confirmLabel: next ? 'Activate' : 'Deactivate',
            tone: next ? 'primary' : 'danger',
        });
        if (!ok) return;
        try {
            await apiRequest(`/admin/terminals/${encodeURIComponent(t.id)}/status`, { method: 'PATCH', body: { is_active: next } });
            showToast(`${t.name} ${next ? 'activated' : 'deactivated'}.`);
            await loadTerminals({ silent: true });
            ctx.onDataMutated();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    }

    async function unassignTerminal(t) {
        if (!t?.assigned_timekeeper) return;
        const ok = await confirmDialog({
            title: `Remove ${t.assigned_timekeeper.full_name} from ${t.name}?`,
            bodyHtml: `<p class="mb-0">${escapeHtml(t.name)} will have no timekeeper, so buses passing it are not logged. The account stays active and can be assigned elsewhere.</p>`,
            confirmLabel: 'Remove timekeeper',
            tone: 'danger',
        });
        if (!ok) return;
        try {
            await apiRequest(`/admin/timekeepers/${encodeURIComponent(t.assigned_timekeeper.id)}/assignment`, { method: 'DELETE' });
            showToast(`${t.name} no longer has a timekeeper.`);
            await loadTerminals({ silent: true });
            ctx.onDataMutated();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    }

    /** Assign or change the single timekeeper of a terminal. */
    async function openTerminalAssignModal(t) {
        if (!t) return;
        let tks;
        try {
            tks = await fetchAllTimekeepers();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
            return;
        }
        const current = t.assigned_timekeeper;
        const options = tks.filter((k) => k.is_active && (k.approval_status || 'approved') === 'approved' && k.id !== current?.id);
        const body = ctx.openModal(`${current ? 'Change' : 'Assign'} timekeeper`, `
            <form novalidate>
                <div class="rt-confirm-summary mb-3">
                    <div class="rt-small rt-muted">Terminal</div>
                    <div><strong>${escapeHtml(t.name)}</strong> <span class="rt-code rt-small">${escapeHtml(t.code)}</span></div>
                    ${current ? `<div class="rt-small mt-1">Currently: ${escapeHtml(current.full_name)} (@${escapeHtml(current.username)})</div>` : ''}
                </div>
                ${options.length ? `
                    <label class="form-label" for="assign-tk">Timekeeper</label>
                    <select id="assign-tk" name="user_id" class="form-select" required>
                        <option value="">Select a timekeeper…</option>
                        ${options.map((k) => `<option value="${escapeHtml(k.id)}">${escapeHtml(k.full_name)} (@${escapeHtml(k.username)})${k.assigned_terminal ? ` · now at ${escapeHtml(k.assigned_terminal.name)}` : ' · unassigned'}</option>`).join('')}
                    </select>
                    <div class="form-text">Each terminal has one timekeeper and each timekeeper one terminal. Choosing someone already at another terminal moves them here.</div>`
                    : emptyState({ icon: 'bi-person-badge', title: 'No other active timekeepers', text: 'Create a timekeeper account first.', compact: true, action: '<a href="#terminals/timekeepers" class="btn btn-secondary btn-sm" data-bs-dismiss="modal">Go to Timekeepers</a>' })}
                <div class="rt-form-actions">
                    <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
                    ${options.length ? `<button type="submit" class="btn btn-primary">${current ? 'Change timekeeper' : 'Assign timekeeper'}</button>` : ''}
                </div>
            </form>`);
        body.querySelector('form').addEventListener('submit', async (e) => {
            e.preventDefault();
            if (!e.target.reportValidity()) return;
            const userId = new FormData(e.target).get('user_id');
            const chosen = tks.find((k) => k.id === userId);
            await withBusy(e.submitter, async () => {
                try {
                    // One timekeeper per terminal: free the terminal first, then assign.
                    if (current) await apiRequest(`/admin/timekeepers/${encodeURIComponent(current.id)}/assignment`, { method: 'DELETE' });
                    try {
                        await apiRequest(`/admin/timekeepers/${encodeURIComponent(userId)}/assignment`, { method: 'PUT', body: { terminal_id: t.id } });
                    } catch (err) {
                        if (current) {
                            await apiRequest(`/admin/timekeepers/${encodeURIComponent(current.id)}/assignment`, { method: 'PUT', body: { terminal_id: t.id } }).catch(() => null);
                        }
                        throw err;
                    }
                    ctx.closeModal();
                    showToast(`${chosen?.full_name || 'Timekeeper'} assigned to ${t.name}.`);
                    await loadTerminals({ silent: true });
                    ctx.onDataMutated();
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    }

    // ======================================================================
    // Routes & ETAs
    // ======================================================================
    const routesEl = document.getElementById('routes-container');
    document.getElementById('btn-routes-refresh').addEventListener('click', () => loadRoutes());
    let routeDetails = [];

    async function loadRoutes({ silent = false } = {}) {
        if (!silent) routesEl.innerHTML = `<div class="rt-card"><div class="rt-card-body">${skeletonBlock(8)}</div></div>`.repeat(2);
        try {
            const list = (await apiRequest('/admin/routes?per_page=50')).data || [];
            routeDetails = (await Promise.all(list.map((r) => apiRequest(`/admin/routes/${encodeURIComponent(r.id)}`)))).map((x) => x.data);
        } catch (err) {
            routesEl.innerHTML = errorState(formatErrorDetails(err));
            throw err;
        }
        if (!routeDetails.length) {
            routesEl.innerHTML = emptyState({ icon: 'bi-signpost-split', title: 'No routes configured' });
            return;
        }
        routesEl.innerHTML = routeDetails.map(routeCardHtml).join('');
        routeDetails.forEach((r) => bindRouteCard(r));
    }

    function reverseOf(r) {
        return routeDetails.find((x) => x.id !== r.id
            && x.origin_terminal?.id === r.destination_terminal?.id
            && x.destination_terminal?.id === r.origin_terminal?.id);
    }

    function routeCardHtml(r) {
        const segs = r.segments || [];
        const stops = r.stops || [];
        const missing = segs.filter((s) => s.estimated_duration_minutes === null).length;
        const rev = reverseOf(r);
        const revConfigured = rev ? (rev.segments || []).filter((s) => s.estimated_duration_minutes !== null).length : 0;
        const segAfter = (stop) => segs.find((s) => s.from_terminal_id === stop.terminal_id);
        return `
            <div class="rt-card" data-route-card="${escapeHtml(r.id)}">
                <div class="rt-card-header">
                    <div>
                        <h2 class="rt-card-title"><i class="bi bi-signpost-split"></i>${escapeHtml(r.name)}</h2>
                        <p class="rt-card-sub"><span class="rt-code">${escapeHtml(r.route_code)}</span> · ${stops.length} stops · <span data-total>${totalLabel(segs.map((s) => s.estimated_duration_minutes))}</span></p>
                    </div>
                    ${r.is_active ? '' : '<span class="rt-badge is-neutral">Inactive</span>'}
                </div>
                <div class="rt-card-body">
                    <div data-missing>${missingCallout(missing, rev, revConfigured)}</div>
                    <ol class="rt-route-steps">
                        ${stops.map((stop, i) => {
                            const seg = segAfter(stop);
                            const end = i === 0 || i === stops.length - 1;
                            return `
                                <li>
                                    <div class="rt-route-stop">
                                        <span class="rt-route-num${end ? ' is-end' : ''}">${stop.sequence_order}</span>
                                        <span class="nm">${escapeHtml(stop.terminal_name)}</span>
                                        ${stop.terminal_is_active === false ? '<span class="rt-tag is-danger">inactive</span>' : ''}
                                    </div>
                                    ${seg ? `
                                        <div class="rt-route-seg${seg.estimated_duration_minutes === null ? ' is-missing' : ''}">
                                            <div class="rt-hm" data-seg-id="${escapeHtml(seg.id)}" data-from="${escapeHtml(seg.from_terminal_id)}" data-to="${escapeHtml(seg.to_terminal_id)}"
                                                data-orig="${seg.estimated_duration_minutes ?? ''}">
                                                <label class="rt-min">
                                                    <span class="rt-sr-only">Hours from ${escapeHtml(seg.from_terminal_name)} to ${escapeHtml(seg.to_terminal_name)}</span>
                                                    <input type="number" class="form-control form-control-sm" min="0" max="23" inputmode="numeric" data-part="h"
                                                        value="${seg.estimated_duration_minutes != null ? Math.floor(seg.estimated_duration_minutes / 60) : ''}" placeholder="0">
                                                    <span aria-hidden="true">hr</span>
                                                </label>
                                                <label class="rt-min">
                                                    <span class="rt-sr-only">Minutes from ${escapeHtml(seg.from_terminal_name)} to ${escapeHtml(seg.to_terminal_name)}</span>
                                                    <input type="number" class="form-control form-control-sm" min="0" max="59" inputmode="numeric" data-part="m"
                                                        value="${seg.estimated_duration_minutes != null ? seg.estimated_duration_minutes % 60 : ''}" placeholder="—">
                                                    <span aria-hidden="true">min</span>
                                                </label>
                                            </div>
                                            <span class="to">to ${escapeHtml(seg.to_terminal_name)}</span>
                                        </div>` : ''}
                                </li>`;
                        }).join('')}
                    </ol>
                </div>
                <div class="rt-card-footer d-flex flex-wrap align-items-center gap-2">
                    <span class="rt-small rt-muted me-auto" data-dirty>No unsaved changes</span>
                    <button class="btn btn-secondary btn-sm" data-reset disabled>Reset</button>
                    <button class="btn btn-primary btn-sm" data-save disabled><i class="bi bi-check2"></i>Save times</button>
                </div>
            </div>`;
    }

    function totalLabel(values) {
        if (values.some((v) => v === null || v === '' || Number.isNaN(v))) {
            const set = values.filter((v) => v !== null && v !== '' && !Number.isNaN(v));
            return `${set.length} of ${values.length} segment times set`;
        }
        return `Total ${formatDuration(values.reduce((a, b) => a + Number(b), 0))}`;
    }

    function missingCallout(missing, rev, revConfigured) {
        if (!missing) return '';
        return `
            <div class="rt-callout is-warning mb-3">
                <i class="bi bi-exclamation-triangle"></i>
                <div>
                    <strong>${missing} segment time${missing === 1 ? '' : 's'} missing.</strong> Arrival estimates stop at the first missing segment, so passengers won’t see an arrival time past it.
                    ${rev && revConfigured ? `<div class="mt-2"><button type="button" class="btn btn-secondary btn-sm" data-copy-reverse><i class="bi bi-arrow-left-right"></i>Fill from ${escapeHtml(rev.name)}</button></div>` : ''}
                </div>
            </div>`;
    }

    function bindRouteCard(r) {
        const card = routesEl.querySelector(`[data-route-card="${CSS.escape(r.id)}"]`);
        if (!card) return;
        // Each segment is an hours + minutes pair; the API stores total minutes.
        const inputs = [...card.querySelectorAll('.rt-hm[data-seg-id]')];
        const hOf = (w) => w.querySelector('[data-part=h]');
        const mOf = (w) => w.querySelector('[data-part=m]');
        const segMinutes = (w) => {
            const h = hOf(w).value.trim();
            const m = mOf(w).value.trim();
            if (h === '' && m === '') return null;
            return (Number(h) || 0) * 60 + (Number(m) || 0);
        };
        const setSeg = (w, minutes) => {
            hOf(w).value = minutes == null || minutes === '' ? '' : Math.floor(Number(minutes) / 60);
            mOf(w).value = minutes == null || minutes === '' ? '' : Number(minutes) % 60;
        };
        const segText = (w) => { const v = segMinutes(w); return v === null ? '' : String(v); };
        const saveBtn = card.querySelector('[data-save]');
        const resetBtn = card.querySelector('[data-reset]');
        const dirtyEl = card.querySelector('[data-dirty]');
        const totalEl = card.querySelector('[data-total]');

        const refresh = () => {
            let changed = 0;
            inputs.forEach((inp) => {
                const isChanged = segText(inp) !== inp.getAttribute('data-orig');
                inp.querySelectorAll('input').forEach((el) => el.classList.toggle('is-changed', isChanged));
                inp.closest('.rt-route-seg').classList.toggle('is-missing', segMinutes(inp) === null);
                if (isChanged) changed += 1;
            });
            dirtyEl.textContent = changed ? `${changed} unsaved change${changed === 1 ? '' : 's'}` : 'No unsaved changes';
            dirtyEl.classList.toggle('text-warning', changed > 0);
            saveBtn.disabled = changed === 0;
            resetBtn.disabled = changed === 0;
            totalEl.textContent = totalLabel(inputs.map((i) => segMinutes(i)));
        };
        inputs.forEach((inp) => inp.addEventListener('input', refresh));

        resetBtn.addEventListener('click', () => {
            inputs.forEach((inp) => setSeg(inp, inp.getAttribute('data-orig') === '' ? null : Number(inp.getAttribute('data-orig'))));
            refresh();
        });

        card.querySelector('[data-copy-reverse]')?.addEventListener('click', () => {
            const rev = reverseOf(r);
            if (!rev) return;
            let filled = 0;
            inputs.forEach((inp) => {
                if (segMinutes(inp) !== null) return;
                const match = (rev.segments || []).find((s) => s.from_terminal_id === inp.getAttribute('data-to') && s.to_terminal_id === inp.getAttribute('data-from'));
                if (match?.estimated_duration_minutes) {
                    setSeg(inp, match.estimated_duration_minutes);
                    filled += 1;
                }
            });
            refresh();
            showToast(filled ? `Filled ${filled} empty segment${filled === 1 ? '' : 's'} from ${rev.name}. Review, then save.` : 'No matching times to copy.', filled ? 'info' : 'warning');
        });

        saveBtn.addEventListener('click', async () => {
            const bad = inputs.find((inp) => {
                const h = hOf(inp).value.trim();
                const m = mOf(inp).value.trim();
                if (h === '' && m === '') return false;
                const okH = h === '' || (Number.isInteger(Number(h)) && Number(h) >= 0 && Number(h) <= 23);
                const okM = m === '' || (Number.isInteger(Number(m)) && Number(m) >= 0 && Number(m) <= 59);
                const total = segMinutes(inp);
                return !okH || !okM || total < 1 || total > 1440;
            });
            if (bad) {
                mOf(bad).focus();
                showToast('Each segment needs whole hours (0–23) and minutes (0–59), at least 1 minute in total.', 'danger');
                return;
            }
            await withBusy(saveBtn, async () => {
                try {
                    await apiRequest(`/admin/routes/${encodeURIComponent(r.id)}/segments`, {
                        method: 'PUT',
                        body: {
                            segments: inputs.map((inp) => ({
                                segment_id: inp.getAttribute('data-seg-id'),
                                estimated_duration_minutes: segMinutes(inp),
                            })),
                        },
                    });
                    showToast(`${r.name} segment times saved. New estimates apply from the next checkpoint report.`);
                    await loadRoutes({ silent: true });
                    ctx.onDataMutated();
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    }

    // ======================================================================
    // Timekeepers
    // ======================================================================
    function tkStatusBadge(k) {
        const approval = k.approval_status || 'approved';
        if (approval === 'pending') {
            return '<span class="rt-badge is-warning"><i class="bi bi-hourglass-split"></i>Pending approval</span>';
        }
        if (approval === 'rejected') {
            return '<span class="rt-badge is-danger"><i class="bi bi-x-circle"></i>Declined</span>';
        }
        return activeBadge(k.is_active);
    }

    function tkStatusRank(k) {
        const approval = k.approval_status || 'approved';
        if (approval === 'pending') return 0;
        if (approval === 'approved' && k.is_active) return 1;
        if (approval === 'approved') return 2;
        return 3;
    }

    const tkTable = createTable(document.getElementById('timekeepers-table'), {
        colspan: 5,
        countNoun: 'accounts',
        empty: { icon: 'bi-person-badge', title: 'No timekeeper accounts', text: 'Timekeepers can sign up on the login page for approval, or you can create an account here.' },
        searchText: (k) => [k.full_name, k.username, k.email, k.assigned_terminal?.name, k.assigned_terminal?.code, k.requested_terminal?.name].join(' '),
        filters: {
            status: (k, v) => {
                const approval = k.approval_status || 'approved';
                if (v === 'pending') return approval === 'pending';
                if (v === 'rejected') return approval === 'rejected';
                if (v === 'active') return approval === 'approved' && k.is_active;
                if (v === 'inactive') return approval === 'approved' && !k.is_active;
                return approval === 'approved' && k.is_active && !k.assigned_terminal;
            },
        },
        sorters: {
            name: (k) => k.full_name,
            terminal: (k) => k.assigned_terminal?.name || k.requested_terminal?.name || '',
            login: (k) => k.last_login_at || '',
            status: (k) => tkStatusRank(k),
        },
        defaultSort: { key: 'status', dir: 'asc' },
        renderRow: (k) => {
            const approval = k.approval_status || 'approved';
            const isPending = approval === 'pending';
            const isRejected = approval === 'rejected';
            const isApproved = approval === 'approved';
            const terminalCell = k.assigned_terminal
                ? `<span class="rt-tag is-navy"><i class="bi bi-geo-alt"></i>${escapeHtml(k.assigned_terminal.name)}</span>`
                : (isPending && k.requested_terminal
                    ? `<span class="rt-tag"><i class="bi bi-pin-angle"></i>Requested: ${escapeHtml(k.requested_terminal.name)}</span>`
                    : (isPending
                        ? '<span class="rt-subtle rt-small">Awaiting approval</span>'
                        : '<span class="rt-badge is-warning">No terminal</span>'));
            return `
            <tr>
                <td data-label="Timekeeper">
                    <div class="d-flex align-items-center gap-2">
                        <span class="rt-avatar is-sm">${escapeHtml(initialsOf(k.full_name))}</span>
                        <div>
                            <div class="rt-cell-title">${escapeHtml(k.full_name)}</div>
                            <div class="rt-cell-sub">@${escapeHtml(k.username)} · ${escapeHtml(k.email)}${k.email_unverified ? ' · <span class="text-warning" title="Nobody has proven they own this email yet">unverified email</span>' : ''}</div>
                        </div>
                    </div>
                </td>
                <td data-label="Terminal">${terminalCell}</td>
                <td data-label="Last sign-in" class="rt-small">${k.last_login_at ? `<span title="${escapeHtml(formatDateTime(k.last_login_at))}">${escapeHtml(formatRelative(k.last_login_at))}</span>` : `<span class="rt-subtle">${isPending ? 'Applied ' + escapeHtml(formatRelative(k.created_at)) : 'Never'}</span>`}${k.must_change_password ? '<div class="rt-cell-sub text-warning">Must change password</div>' : ''}</td>
                <td data-label="Status">${tkStatusBadge(k)}</td>
                <td class="text-end">
                    <div class="rt-actions">
                        ${isPending ? `
                            <button class="btn btn-sm btn-primary" data-tk-approve="${escapeHtml(k.id)}"><i class="bi bi-check-lg"></i>Approve</button>
                            <button class="btn btn-sm btn-outline-danger" data-tk-reject="${escapeHtml(k.id)}"><i class="bi bi-x-lg"></i>Decline</button>
                        ` : (isApproved && k.is_active ? `<button class="btn btn-sm btn-secondary" data-tk-assign="${escapeHtml(k.id)}"><i class="bi bi-geo-alt"></i>${k.assigned_terminal ? 'Change terminal' : 'Assign terminal'}</button>` : '')}
                        <div class="dropdown">
                            <button class="btn btn-icon btn-sm btn-secondary" data-bs-toggle="dropdown" aria-expanded="false" aria-label="More actions for ${escapeHtml(k.full_name)}"><i class="bi bi-three-dots"></i></button>
                            <ul class="dropdown-menu dropdown-menu-end">
                                ${isRejected ? `<li><button class="dropdown-item text-success" data-tk-approve="${escapeHtml(k.id)}"><i class="bi bi-person-check"></i>Approve account</button></li><li><hr class="dropdown-divider"></li>` : ''}
                                <li><button class="dropdown-item" data-tk-edit="${escapeHtml(k.id)}"><i class="bi bi-pencil"></i>Edit account</button></li>
                                ${isApproved ? `<li><button class="dropdown-item" data-tk-reset="${escapeHtml(k.id)}"><i class="bi bi-key"></i>Reset password</button></li>` : ''}
                                ${k.assigned_terminal ? `<li><button class="dropdown-item" data-tk-unassign="${escapeHtml(k.id)}"><i class="bi bi-person-dash"></i>Remove from terminal</button></li>` : ''}
                                ${isApproved ? `<li><hr class="dropdown-divider"></li><li><button class="dropdown-item ${k.is_active ? 'text-danger' : ''}" data-tk-toggle="${escapeHtml(k.id)}"><i class="bi bi-${k.is_active ? 'person-slash' : 'person-check'}"></i>${k.is_active ? 'Deactivate account' : 'Activate account'}</button></li>` : ''}
                            </ul>
                        </div>
                    </div>
                </td>
            </tr>`;
        },
        onRendered: (body) => {
            const find = (id) => tkTable.rows.find((k) => k.id === id);
            body.querySelectorAll('[data-tk-approve]').forEach((b) => b.addEventListener('click', () => openApproveTimekeeperModal(find(b.getAttribute('data-tk-approve')))));
            body.querySelectorAll('[data-tk-reject]').forEach((b) => b.addEventListener('click', () => rejectTimekeeper(find(b.getAttribute('data-tk-reject')))));
            body.querySelectorAll('[data-tk-assign]').forEach((b) => b.addEventListener('click', () => openAssignTerminalModal(find(b.getAttribute('data-tk-assign')))));
            body.querySelectorAll('[data-tk-edit]').forEach((b) => b.addEventListener('click', () => openTimekeeperEditModal(find(b.getAttribute('data-tk-edit')))));
            body.querySelectorAll('[data-tk-reset]').forEach((b) => b.addEventListener('click', () => openResetPasswordModal(find(b.getAttribute('data-tk-reset')))));
            body.querySelectorAll('[data-tk-unassign]').forEach((b) => b.addEventListener('click', () => unassignTimekeeper(find(b.getAttribute('data-tk-unassign')))));
            body.querySelectorAll('[data-tk-toggle]').forEach((b) => b.addEventListener('click', () => toggleTimekeeper(find(b.getAttribute('data-tk-toggle')))));
        },
    });
    document.getElementById('btn-new-timekeeper').addEventListener('click', () => openCreateTimekeeperModal());

    async function loadTimekeepers({ silent = false } = {}) {
        if (!silent) tkTable.setLoading();
        try {
            const rows = await fetchAllTimekeepers();
            tkTable.setRows(rows);
            const pendingCount = rows.filter((k) => (k.approval_status || 'approved') === 'pending').length;
            const badge = document.getElementById('tk-pending-badge');
            if (badge) {
                badge.hidden = pendingCount === 0;
                badge.textContent = String(pendingCount);
            }
        } catch (err) {
            tkTable.setError(formatErrorDetails(err));
            throw err;
        }
    }

    async function openApproveTimekeeperModal(k) {
        if (!k) return;
        let terms;
        try {
            terms = (await apiRequest('/admin/terminals?is_active=true&per_page=100')).data || [];
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
            return;
        }
        const freeTerms = terms.filter((t) => !t.assigned_timekeeper);
        const requestedId = k.requested_terminal?.id || '';
        const requestedIsFree = requestedId && freeTerms.some((t) => t.id === requestedId);

        const body = ctx.openModal('Approve timekeeper account', `
            <form novalidate>
                <div class="rt-confirm-summary mb-3">
                    <div class="rt-small rt-muted">Applicant</div>
                    <div><strong>${escapeHtml(k.full_name)}</strong> <span class="rt-small rt-muted">@${escapeHtml(k.username)}</span></div>
                    <div class="rt-small rt-muted">${escapeHtml(k.email)}</div>
                    ${k.requested_terminal ? `<div class="rt-small mt-1"><i class="bi bi-pin-angle me-1"></i>Requested terminal: <strong>${escapeHtml(k.requested_terminal.name)}</strong>${requestedIsFree ? '' : ' <span class="text-warning">(currently assigned to someone else)</span>'}</div>` : ''}
                </div>
                ${k.email_unverified ? `<div class="alert alert-warning rt-small mb-3"><strong>Email not verified.</strong> Anyone could have typed this address. Confirm with ${escapeHtml(k.full_name)} in person or by phone that they sent this request. If they later sign in with Google using this email, the password chosen at sign-up stops working.</div>` : ''}
                <div class="mb-3">
                    <label class="form-label" for="approve-tk-term">Assign terminal now <span class="rt-optional">(optional)</span></label>
                    <select id="approve-tk-term" name="terminal_id" class="form-select">
                        <option value="">Approve only — assign terminal later</option>
                        ${freeTerms.map((t) => `<option value="${escapeHtml(t.id)}" ${t.id === requestedId && requestedIsFree ? 'selected' : ''}>${escapeHtml(t.name)} (${escapeHtml(t.code)})</option>`).join('')}
                    </select>
                    <div class="form-text">Only unassigned active terminals are shown (strict 1-to-1 rule).</div>
                </div>
                <div class="rt-form-actions">
                    <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
                    <button type="submit" class="btn btn-primary"><i class="bi bi-check-lg me-1"></i>Approve timekeeper</button>
                </div>
            </form>`);

        body.querySelector('form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const terminalId = new FormData(e.target).get('terminal_id') || null;
            await withBusy(e.submitter, async () => {
                try {
                    await apiRequest(`/admin/timekeepers/${encodeURIComponent(k.id)}/approve`, {
                        method: 'POST',
                        body: { terminal_id: terminalId },
                    });
                    ctx.closeModal();
                    showToast(`${k.full_name} approved${terminalId ? ' and assigned to terminal' : ''}. They can now sign in.`);
                    await Promise.all([loadTimekeepers({ silent: true }), loadTerminals({ silent: true })]);
                    ctx.onDataMutated();
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    }

    async function rejectTimekeeper(k) {
        if (!k) return;
        const ok = await confirmDialog({
            title: `Decline registration for ${k.full_name}?`,
            bodyHtml: `<p class="mb-0"><strong>@${escapeHtml(k.username)}</strong> (${escapeHtml(k.email)}) will not be able to sign in. You can still approve them later from the account menu if needed.</p>`,
            confirmLabel: 'Decline registration',
            tone: 'danger',
        });
        if (!ok) return;
        try {
            await apiRequest(`/admin/timekeepers/${encodeURIComponent(k.id)}/reject`, { method: 'POST' });
            showToast(`Declined registration for ${k.full_name}.`, 'warning');
            await loadTimekeepers({ silent: true });
            ctx.onDataMutated();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    }

    async function openCreateTimekeeperModal() {
        let free;
        try {
            free = (await apiRequest('/admin/terminals?is_active=true&has_timekeeper=false&per_page=100')).data || [];
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
            return;
        }
        const body = ctx.openModal('Create timekeeper account', `
            <form novalidate>
                <div class="rt-form-grid">
                    <div class="is-full">
                        <label class="form-label" for="tk-name">Full name</label>
                        <input type="text" id="tk-name" name="full_name" class="form-control" required maxlength="150" placeholder="e.g. Maria Santos">
                        <div class="invalid-feedback"></div>
                    </div>
                    <div>
                        <label class="form-label" for="tk-user">Username</label>
                        <input type="text" id="tk-user" name="username" class="form-control" required maxlength="32" placeholder="e.g. tk_mati" autocomplete="off">
                        <div class="invalid-feedback"></div>
                    </div>
                    <div>
                        <label class="form-label" for="tk-email">Email</label>
                        <input type="email" id="tk-email" name="email" class="form-control" required maxlength="255" placeholder="e.g. tk.mati@gmail.com" autocomplete="off">
                        <div class="invalid-feedback"></div>
                    </div>
                    <div>
                        <label class="form-label" for="tk-pw">Temporary password</label>
                        <input type="password" id="tk-pw" name="password" class="form-control" minlength="8" required autocomplete="new-password">
                        <div class="invalid-feedback"></div>
                        <div class="form-text">At least 8 characters. They must change it at first sign-in.</div>
                    </div>
                    <div>
                        <label class="form-label" for="tk-term">Terminal <span class="rt-optional">(optional)</span></label>
                        <select id="tk-term" name="terminal_id" class="form-select">
                            <option value="">Assign later</option>
                            ${free.map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)} (${escapeHtml(t.code)})</option>`).join('')}
                        </select>
                        <div class="form-text">Only terminals without a timekeeper are listed.</div>
                    </div>
                </div>
                <div class="rt-form-actions">
                    <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
                    <button type="submit" class="btn btn-primary">Create account</button>
                </div>
            </form>`, { subtitle: 'Share the username and temporary password with the timekeeper directly.' });
        const tkForm = body.querySelector('form');
        bindClearInvalidOnInput(tkForm);
        tkForm.querySelector('#tk-name').addEventListener('input', (ev) => {
            ev.target.value = ev.target.value.replace(/[0-9]/g, '');
        });
        tkForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const valid = validateFormFields(tkForm, {
                full_name: {
                    required: true,
                    requiredMsg: 'Full name is required.',
                    test: (v) => FORMAT_PATTERNS.personName.test(v) && (v.match(/\p{L}/gu) || []).length >= 2,
                    message: 'Enter a valid name using letters only (e.g., Maria Santos).',
                },
                username: {
                    required: true,
                    requiredMsg: 'Username is required.',
                    test: (v) => FORMAT_PATTERNS.username.test(v),
                    message: 'Start with a letter (3–32 chars; letters, digits, ., _, - only).',
                },
                email: {
                    required: true,
                    requiredMsg: 'Email address is required.',
                    test: (v) => FORMAT_PATTERNS.email.test(v),
                    message: 'Enter a valid email address (e.g., staff@gmail.com).',
                },
                password: {
                    required: true,
                    requiredMsg: 'Temporary password is required.',
                    test: (v) => v.length >= 8,
                    message: 'Password must be at least 8 characters.',
                },
            });
            if (!valid || !tkForm.reportValidity()) return;
            const fd = new FormData(tkForm);
            await withBusy(e.submitter, async () => {
                try {
                    await apiRequest('/admin/timekeepers', {
                        method: 'POST',
                        body: {
                            full_name: String(fd.get('full_name')).trim(),
                            username: String(fd.get('username')).trim(),
                            email: String(fd.get('email')).trim(),
                            password: fd.get('password'),
                            terminal_id: fd.get('terminal_id') || null,
                            must_change_password: true,
                        },
                    });
                    ctx.closeModal();
                    showToast('Timekeeper account created.');
                    await loadTimekeepers({ silent: true });
                    ctx.onDataMutated();
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    }

    function openTimekeeperEditModal(k) {
        if (!k) return;
        const body = ctx.openModal('Edit timekeeper account', `
            <form novalidate>
                <div class="rt-form-grid">
                    <div class="is-full">
                        <label class="form-label" for="tke-name">Full name</label>
                        <input type="text" id="tke-name" name="full_name" class="form-control" required maxlength="150" value="${escapeHtml(k.full_name)}">
                        <div class="invalid-feedback"></div>
                    </div>
                    <div>
                        <label class="form-label" for="tke-user">Username</label>
                        <input type="text" id="tke-user" name="username" class="form-control" required maxlength="32" value="${escapeHtml(k.username)}" autocomplete="off">
                        <div class="invalid-feedback"></div>
                    </div>
                    <div>
                        <label class="form-label" for="tke-email">Email</label>
                        <input type="email" id="tke-email" name="email" class="form-control" required maxlength="255" value="${escapeHtml(k.email)}" autocomplete="off">
                        <div class="invalid-feedback"></div>
                    </div>
                </div>
                <div class="rt-form-actions">
                    <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
                    <button type="submit" class="btn btn-primary">Save changes</button>
                </div>
            </form>`, { subtitle: `@${k.username}` });
        const tkeForm = body.querySelector('form');
        bindClearInvalidOnInput(tkeForm);
        tkeForm.querySelector('#tke-name').addEventListener('input', (ev) => {
            ev.target.value = ev.target.value.replace(/[0-9]/g, '');
        });
        tkeForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const valid = validateFormFields(tkeForm, {
                full_name: {
                    required: true,
                    requiredMsg: 'Full name is required.',
                    test: (v) => FORMAT_PATTERNS.personName.test(v) && (v.match(/\p{L}/gu) || []).length >= 2,
                    message: 'Enter a valid name using letters only (e.g., Maria Santos).',
                },
                username: {
                    required: true,
                    requiredMsg: 'Username is required.',
                    test: (v) => FORMAT_PATTERNS.username.test(v),
                    message: 'Start with a letter (3–32 chars; letters, digits, ., _, - only).',
                },
                email: {
                    required: true,
                    requiredMsg: 'Email address is required.',
                    test: (v) => FORMAT_PATTERNS.email.test(v),
                    message: 'Enter a valid email address (e.g., staff@gmail.com).',
                },
            });
            if (!valid || !tkeForm.reportValidity()) return;
            const fd = new FormData(tkeForm);
            await withBusy(e.submitter, async () => {
                try {
                    await apiRequest(`/admin/timekeepers/${encodeURIComponent(k.id)}`, {
                        method: 'PUT',
                        body: {
                            full_name: String(fd.get('full_name')).trim(),
                            username: String(fd.get('username')).trim(),
                            email: String(fd.get('email')).trim(),
                            is_active: k.is_active,
                        },
                    });
                    ctx.closeModal();
                    showToast('Account updated.');
                    await loadTimekeepers({ silent: true });
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    }

    async function openAssignTerminalModal(k) {
        if (!k) return;
        let terms;
        try {
            terms = (await apiRequest('/admin/terminals?is_active=true&per_page=100')).data || [];
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
            return;
        }
        const body = ctx.openModal(`${k.assigned_terminal ? 'Change' : 'Assign'} terminal`, `
            <form novalidate>
                <label class="form-label" for="tka-term">Terminal</label>
                <select id="tka-term" name="terminal_id" class="form-select" required>
                    <option value="">Select a terminal…</option>
                    ${terms.map((t) => {
                        const taken = t.assigned_timekeeper && t.assigned_timekeeper.id !== k.id;
                        return `<option value="${escapeHtml(t.id)}" ${taken ? 'disabled' : ''} ${k.assigned_terminal?.id === t.id ? 'selected' : ''}>${escapeHtml(t.name)} (${escapeHtml(t.code)})${taken ? ` · ${escapeHtml(t.assigned_timekeeper.full_name)}` : ''}</option>`;
                    }).join('')}
                </select>
                <div class="form-text">Terminals that already have a timekeeper can’t be chosen. To swap, change it from the Terminals page.</div>
                <div class="rt-form-actions">
                    <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
                    <button type="submit" class="btn btn-primary">Save assignment</button>
                </div>
            </form>`, { subtitle: `${k.full_name} (@${k.username})` });
        body.querySelector('form').addEventListener('submit', async (e) => {
            e.preventDefault();
            if (!e.target.reportValidity()) return;
            const terminalId = new FormData(e.target).get('terminal_id');
            await withBusy(e.submitter, async () => {
                try {
                    await apiRequest(`/admin/timekeepers/${encodeURIComponent(k.id)}/assignment`, { method: 'PUT', body: { terminal_id: terminalId } });
                    ctx.closeModal();
                    showToast('Terminal assignment saved.');
                    await loadTimekeepers({ silent: true });
                    ctx.onDataMutated();
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    }

    async function unassignTimekeeper(k) {
        if (!k?.assigned_terminal) return;
        const ok = await confirmDialog({
            title: `Remove ${k.full_name} from ${k.assigned_terminal.name}?`,
            bodyHtml: '<p class="mb-0">The terminal will have no timekeeper until someone is assigned. The account stays active.</p>',
            confirmLabel: 'Remove from terminal',
            tone: 'danger',
        });
        if (!ok) return;
        try {
            await apiRequest(`/admin/timekeepers/${encodeURIComponent(k.id)}/assignment`, { method: 'DELETE' });
            showToast(`${k.full_name} removed from ${k.assigned_terminal.name}.`);
            await loadTimekeepers({ silent: true });
            ctx.onDataMutated();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    }

    async function toggleTimekeeper(k) {
        if (!k) return;
        const next = !k.is_active;
        const ok = await confirmDialog({
            title: `${next ? 'Activate' : 'Deactivate'} ${k.full_name}?`,
            bodyHtml: next
                ? '<p class="mb-0">They can sign in again. Assign a terminal so they can log checkpoints.</p>'
                : '<p class="mb-0">They can no longer sign in or log checkpoints. Their recorded history is kept.</p>',
            confirmLabel: next ? 'Activate' : 'Deactivate',
            tone: next ? 'primary' : 'danger',
        });
        if (!ok) return;
        try {
            await apiRequest(`/admin/timekeepers/${encodeURIComponent(k.id)}/status`, { method: 'PATCH', body: { is_active: next } });
            showToast(`${k.full_name} ${next ? 'activated' : 'deactivated'}.`);
            await loadTimekeepers({ silent: true });
            ctx.onDataMutated();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    }

    function openResetPasswordModal(k) {
        if (!k) return;
        const body = ctx.openModal('Reset password', `
            <form novalidate>
                <div class="mb-3">
                    <label class="form-label" for="rp-pw">New temporary password</label>
                    <input type="password" id="rp-pw" name="new_password" class="form-control" minlength="8" required autocomplete="new-password">
                    <div class="form-text">At least 8 characters. Share it with the timekeeper directly.</div>
                </div>
                <div class="form-check">
                    <input class="form-check-input" type="checkbox" name="must_change_password" id="rp-must" checked>
                    <label class="form-check-label" for="rp-must">Require a new password at next sign-in</label>
                </div>
                <div class="rt-form-actions">
                    <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
                    <button type="submit" class="btn btn-warning">Reset password</button>
                </div>
            </form>`, { subtitle: `${k.full_name} (@${k.username})` });
        body.querySelector('form').addEventListener('submit', async (e) => {
            e.preventDefault();
            if (!e.target.reportValidity()) return;
            const fd = new FormData(e.target);
            await withBusy(e.submitter, async () => {
                try {
                    await apiRequest(`/admin/timekeepers/${encodeURIComponent(k.id)}/reset-password`, {
                        method: 'POST',
                        body: { new_password: fd.get('new_password'), must_change_password: e.target.querySelector('#rp-must').checked },
                    });
                    ctx.closeModal();
                    showToast(`Password reset for @${k.username}.`);
                    await loadTimekeepers({ silent: true });
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    }

    return { loadBuses, loadDrivers, loadTerminals, loadRoutes, loadTimekeepers };
}

function initialsOf(name) {
    return String(name || '').split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0].toUpperCase()).join('') || '?';
}

