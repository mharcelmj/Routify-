/**
 * Admin Dashboard Main Controller:
 * - Auth guard & navigation
 * - Live Supabase Realtime listener triggering authenticated PHP REST API refreshes
 * - Overview KPIs + Master Data CRUD (Buses, Drivers, Terminals, Routes & Segment ETAs, Timekeepers 1-to-1)
 */

import {
    apiRequest,
    escapeHtml,
    fetchCurrentUser,
    formatDateTime,
    formatErrorDetails,
    logoutUser,
    renderBusTypeBadge,
    renderStatusBadge,
    setCsrfToken,
    showToast,
    todayLocalDate,
} from './api.js';
import { subscribeToPublicTrackingFeed } from './realtime.js';
import { createAdminOpsModule } from './admin-ops.js';

let currentUser = null;
let currentSection = 'dashboard';
let adminModal = null;
let ops = null;
let realtimeDebounce = null;

document.addEventListener('DOMContentLoaded', async () => {
    try {
        currentUser = await fetchCurrentUser();
    } catch {
        window.location.href = 'login.html';
        return;
    }

    if (currentUser.role === 'timekeeper') {
        window.location.href = 'timekeeper.html';
        return;
    }

    if (currentUser.role !== 'admin') {
        window.location.href = 'login.html';
        return;
    }

    adminModal = new window.bootstrap.Modal(document.getElementById('adminModal'));
    document.getElementById('admin-user-label').textContent = `${currentUser.full_name} (@${currentUser.username})`;

    const today = todayLocalDate();
    document.getElementById('dash-date').value = today;
    document.getElementById('ops-date').value = today;
    document.getElementById('rep-to').value = today;
    const weekAgo = new Date();
    weekAgo.setDate(weekAgo.getDate() - 6);
    document.getElementById('rep-from').value = `${weekAgo.getFullYear()}-${String(weekAgo.getMonth() + 1).padStart(2, '0')}-${String(weekAgo.getDate()).padStart(2, '0')}`;

    ops = createAdminOpsModule({
        openModal,
        closeModal: () => adminModal.hide(),
        onDataMutated: () => loadDashboard(),
    });

    bindNavigationAndActions();
    await loadSection('dashboard');

    // Locked architecture: Realtime listens on public_tracking_feed; Admin refreshes privileged data via authenticated PHP REST API
    await subscribeToPublicTrackingFeed({
        onChange: () => {
            clearTimeout(realtimeDebounce);
            realtimeDebounce = setTimeout(() => {
                if (['dashboard', 'dispatches', 'governance'].includes(currentSection)) {
                    loadSection(currentSection);
                }
            }, 500);
        },
    });
});

function openModal(title, bodyHtml) {
    document.getElementById('admin-modal-title').textContent = title;
    document.getElementById('admin-modal-body').innerHTML = bodyHtml;
    adminModal.show();
}

function bindNavigationAndActions() {
    document.getElementById('btn-admin-logout').addEventListener('click', () => logoutUser());
    document.getElementById('btn-admin-pw').addEventListener('click', () => openChangePasswordModal());

    document.querySelectorAll('.admin-sidebar .nav-link[data-section]').forEach((link) => {
        link.addEventListener('click', () => {
            const sec = link.getAttribute('data-section');
            document.querySelectorAll('.admin-sidebar .nav-link').forEach((l) => l.classList.remove('active'));
            link.classList.add('active');
            loadSection(sec);
        });
    });

    // Section action buttons
    document.getElementById('btn-dash-refresh').addEventListener('click', () => loadDashboard());
    document.getElementById('dash-date').addEventListener('change', () => loadDashboard());
    document.getElementById('ops-date').addEventListener('change', () => ops.loadDispatchesAndTrips());
    document.getElementById('btn-new-dispatch').addEventListener('click', () => ops.openCreateDispatchModal());
    document.getElementById('btn-new-trip').addEventListener('click', () => ops.openCreateTripModal());
    document.getElementById('btn-gov-refresh').addEventListener('click', () => ops.loadGovernance());
    document.getElementById('btn-new-announcement').addEventListener('click', () => ops.openCreateAnnouncementModal());
    document.getElementById('btn-new-bus').addEventListener('click', () => openBusModal(null));
    document.getElementById('btn-new-driver').addEventListener('click', () => openDriverModal(null));
    document.getElementById('btn-new-terminal').addEventListener('click', () => openTerminalModal(null));
    document.getElementById('btn-routes-refresh').addEventListener('click', () => loadRoutes());
    document.getElementById('btn-new-timekeeper').addEventListener('click', () => openTimekeeperModal(null));
    document.getElementById('btn-run-reports').addEventListener('click', () => ops.loadReportsAndLogs());
}

async function loadSection(section) {
    currentSection = section;
    document.querySelectorAll('.admin-section').forEach((el) => el.classList.add('d-none'));
    const target = document.getElementById(`sec-${section}`);
    if (target) target.classList.remove('d-none');

    try {
        switch (section) {
            case 'dashboard': await loadDashboard(); break;
            case 'dispatches': await ops.loadDispatchesAndTrips(); break;
            case 'governance': await ops.loadGovernance(); break;
            case 'announcements': await ops.loadAnnouncements(); break;
            case 'buses': await loadBuses(); break;
            case 'drivers': await loadDrivers(); break;
            case 'terminals': await loadTerminals(); break;
            case 'routes': await loadRoutes(); break;
            case 'timekeepers': await loadTimekeepers(); break;
            case 'reports': await ops.loadReportsAndLogs(); break;
        }
    } catch (err) {
        showToast(formatErrorDetails(err), 'danger');
    }
}

// ============================================================================
// 1. Overview Dashboard
// ============================================================================
async function loadDashboard() {
    const date = document.getElementById('dash-date').value || todayLocalDate();
    const res = await apiRequest(`/admin/dashboard?operating_date=${encodeURIComponent(date)}`);
    const d = res.data;
    const f = d.fleet_and_network;
    const a = d.alerts;

    document.getElementById('dash-kpis').innerHTML = `
        <div class="col-6 col-md-3"><div class="dm-kpi-card"><div class="dm-kpi-label">Active Buses</div><div class="dm-kpi-value">${f.active_buses} <small class="fs-6 text-muted">/ ${f.total_buses}</small></div></div></div>
        <div class="col-6 col-md-3"><div class="dm-kpi-card"><div class="dm-kpi-label">Terminal Coverage</div><div class="dm-kpi-value">${f.assigned_terminals} <small class="fs-6 text-muted">/ ${f.active_terminals}</small></div></div></div>
        <div class="col-6 col-md-3"><div class="dm-kpi-card"><div class="dm-kpi-label">Trips (${escapeHtml(d.operating_date)})</div><div class="dm-kpi-value text-primary">${d.trips_by_status.total}</div></div></div>
        <div class="col-6 col-md-3"><div class="dm-kpi-card"><div class="dm-kpi-label">Alerts (Delays / Corr.)</div><div class="dm-kpi-value text-warning">${a.active_delay_reports} / ${a.pending_correction_requests}</div></div></div>
    `;

    const statuses = ['scheduled', 'departed', 'in_transit', 'arrived', 'delayed', 'completed', 'cancelled'];
    document.getElementById('dash-status-breakdown').innerHTML = statuses.map((st) => `
        <div class="d-flex justify-content-between align-items-center py-1 border-bottom">
            ${renderStatusBadge(st)}
            <strong>${d.trips_by_status[st] ?? 0}</strong>
        </div>
    `).join('');

    const logs = d.recent_activity || [];
    document.getElementById('dash-recent-activity').innerHTML = logs.length === 0
        ? '<p class="text-muted mb-0">No activity recorded yet.</p>'
        : logs.map((l) => `
            <div class="py-2 border-bottom">
                <div class="d-flex justify-content-between">
                    <span class="fw-semibold">${escapeHtml(l.summary)}</span>
                    <span class="text-muted ms-2 text-nowrap">${escapeHtml(formatDateTime(l.created_at))}</span>
                </div>
                <div class="text-muted"><code>${escapeHtml(l.action)}</code> · ${l.actor ? escapeHtml(l.actor.full_name) : 'System'}</div>
            </div>
        `).join('');
}

// ============================================================================
// 2. Buses Management
// ============================================================================
async function loadBuses() {
    const res = await apiRequest('/admin/buses?per_page=100');
    const items = res.data || [];
    const tbody = document.getElementById('buses-tbody');

    if (items.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" class="text-center py-4 text-muted">No buses registered yet.</td></tr>';
        return;
    }

    tbody.innerHTML = items.map((b) => `
        <tr>
            <td class="fw-bold">${escapeHtml(b.bus_number)}</td>
            <td>${escapeHtml(b.plate_number)}</td>
            <td>${renderBusTypeBadge(b.bus_type)}</td>
            <td>${b.seat_capacity ?? '—'}</td>
            <td><span class="badge text-bg-${b.status === 'active' ? 'success' : (b.status === 'maintenance' ? 'warning text-dark' : 'secondary')}">${escapeHtml(b.status)}</span></td>
            <td class="text-end">
                <button class="btn btn-sm btn-outline-primary" data-edit-bus='${escapeHtml(JSON.stringify(b))}'>Edit</button>
            </td>
        </tr>
    `).join('');

    tbody.querySelectorAll('[data-edit-bus]').forEach((btn) =>
        btn.addEventListener('click', () => openBusModal(JSON.parse(btn.getAttribute('data-edit-bus'))))
    );
}

function openBusModal(bus) {
    const isEdit = bus !== null;
    openModal(isEdit ? `Edit Bus ${bus.bus_number}` : 'Add New Bus', `
        <form id="form-bus">
            <div class="row g-3">
                <div class="col-md-6">
                    <label class="form-label small fw-semibold">Bus Number *</label>
                    <input type="text" name="bus_number" class="form-control" value="${escapeHtml(bus?.bus_number || '')}" required>
                </div>
                <div class="col-md-6">
                    <label class="form-label small fw-semibold">Plate Number *</label>
                    <input type="text" name="plate_number" class="form-control" value="${escapeHtml(bus?.plate_number || '')}" required>
                </div>
                <div class="col-md-4">
                    <label class="form-label small fw-semibold">Bus Type *</label>
                    <select name="bus_type" class="form-select" required>
                        <option value="ac" ${bus?.bus_type === 'ac' ? 'selected' : ''}>AC</option>
                        <option value="non_ac" ${bus?.bus_type === 'non_ac' ? 'selected' : ''}>Non-AC</option>
                    </select>
                </div>
                <div class="col-md-4">
                    <label class="form-label small fw-semibold">Seat Capacity</label>
                    <input type="number" name="seat_capacity" class="form-control" min="1" max="150" value="${escapeHtml(bus?.seat_capacity ?? '')}">
                </div>
                <div class="col-md-4">
                    <label class="form-label small fw-semibold">Status *</label>
                    <select name="status" class="form-select" required>
                        <option value="active" ${(!bus || bus.status === 'active') ? 'selected' : ''}>Active</option>
                        <option value="maintenance" ${bus?.status === 'maintenance' ? 'selected' : ''}>Maintenance</option>
                        <option value="inactive" ${bus?.status === 'inactive' ? 'selected' : ''}>Inactive</option>
                    </select>
                </div>
                <div class="col-12">
                    <label class="form-label small fw-semibold">Notes</label>
                    <textarea name="notes" class="form-control" rows="2">${escapeHtml(bus?.notes || '')}</textarea>
                </div>
            </div>
            <div class="mt-4 text-end"><button type="submit" class="btn btn-primary btn-sm fw-semibold">${isEdit ? 'Save Changes' : 'Create Bus'}</button></div>
        </form>
    `);

    document.getElementById('form-bus').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const cap = String(fd.get('seat_capacity') || '').trim();
        const status = fd.get('status');
        try {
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
            adminModal.hide();
            showToast(isEdit ? 'Bus updated.' : 'Bus added.');
            await loadBuses();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    });
}

// ============================================================================
// 3. Drivers Management
// ============================================================================
async function loadDrivers() {
    const res = await apiRequest('/admin/drivers?per_page=100');
    const items = res.data || [];
    const tbody = document.getElementById('drivers-tbody');

    if (items.length === 0) {
        tbody.innerHTML = '<tr><td colspan="5" class="text-center py-4 text-muted">No drivers registered yet.</td></tr>';
        return;
    }

    tbody.innerHTML = items.map((d) => `
        <tr>
            <td class="fw-bold">${escapeHtml(d.full_name)}</td>
            <td><code>${escapeHtml(d.license_number)}</code></td>
            <td class="small">${escapeHtml(d.contact_number || '—')}</td>
            <td><span class="badge text-bg-${d.is_active ? 'success' : 'secondary'}">${d.is_active ? 'Active' : 'Inactive'}</span></td>
            <td class="text-end">
                <button class="btn btn-sm btn-outline-primary me-1" data-edit-driver='${escapeHtml(JSON.stringify(d))}'>Edit</button>
                <button class="btn btn-sm btn-outline-${d.is_active ? 'danger' : 'success'}" data-toggle-driver="${escapeHtml(d.id)}" data-active="${d.is_active ? '0' : '1'}">${d.is_active ? 'Deactivate' : 'Activate'}</button>
            </td>
        </tr>
    `).join('');

    tbody.querySelectorAll('[data-edit-driver]').forEach((b) =>
        b.addEventListener('click', () => openDriverModal(JSON.parse(b.getAttribute('data-edit-driver'))))
    );
    tbody.querySelectorAll('[data-toggle-driver]').forEach((b) => {
        b.addEventListener('click', async () => {
            try {
                await apiRequest(`/admin/drivers/${encodeURIComponent(b.getAttribute('data-toggle-driver'))}/status`, {
                    method: 'PATCH',
                    body: { is_active: b.getAttribute('data-active') === '1' },
                });
                showToast('Driver status updated.');
                await loadDrivers();
            } catch (err) {
                showToast(formatErrorDetails(err), 'danger');
            }
        });
    });
}

function openDriverModal(driver) {
    const isEdit = driver !== null;
    openModal(isEdit ? `Edit Driver` : 'Add New Driver', `
        <form id="form-driver">
            <div class="row g-3">
                <div class="col-md-6">
                    <label class="form-label small fw-semibold">Full Name *</label>
                    <input type="text" name="full_name" class="form-control" value="${escapeHtml(driver?.full_name || '')}" required>
                </div>
                <div class="col-md-6">
                    <label class="form-label small fw-semibold">License Number *</label>
                    <input type="text" name="license_number" class="form-control" value="${escapeHtml(driver?.license_number || '')}" required>
                </div>
                <div class="col-md-6">
                    <label class="form-label small fw-semibold">Contact Number</label>
                    <input type="text" name="contact_number" class="form-control" value="${escapeHtml(driver?.contact_number || '')}">
                </div>
            </div>
            <div class="mt-4 text-end"><button type="submit" class="btn btn-primary btn-sm fw-semibold">${isEdit ? 'Save Changes' : 'Add Driver'}</button></div>
        </form>
    `);

    document.getElementById('form-driver').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        try {
            await apiRequest(isEdit ? `/admin/drivers/${encodeURIComponent(driver.id)}` : '/admin/drivers', {
                method: isEdit ? 'PUT' : 'POST',
                body: {
                    full_name: fd.get('full_name'),
                    license_number: fd.get('license_number'),
                    contact_number: fd.get('contact_number') || null,
                    is_active: isEdit ? driver.is_active : true,
                },
            });
            adminModal.hide();
            showToast(isEdit ? 'Driver updated.' : 'Driver added.');
            await loadDrivers();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    });
}

// ============================================================================
// 4. Terminals Management
// ============================================================================
async function loadTerminals() {
    const res = await apiRequest('/admin/terminals?per_page=100');
    const items = res.data || [];
    const tbody = document.getElementById('terminals-tbody');

    tbody.innerHTML = items.map((t) => `
        <tr>
            <td><code>${escapeHtml(t.code)}</code></td>
            <td>
                <div class="fw-bold">${escapeHtml(t.name)}</div>
                <div class="small text-muted">${escapeHtml(t.location || '—')}</div>
            </td>
            <td class="small">
                ${t.assigned_timekeeper
                    ? `<strong>${escapeHtml(t.assigned_timekeeper.full_name)}</strong> <span class="text-muted">(@${escapeHtml(t.assigned_timekeeper.username)})</span>`
                    : '<span class="badge text-bg-warning text-dark">Unassigned</span>'}
            </td>
            <td><span class="badge text-bg-${t.is_active ? 'success' : 'secondary'}">${t.is_active ? 'Active' : 'Inactive'}</span></td>
            <td class="text-end">
                <button class="btn btn-sm btn-outline-primary" data-edit-terminal='${escapeHtml(JSON.stringify(t))}'>Edit</button>
            </td>
        </tr>
    `).join('');

    tbody.querySelectorAll('[data-edit-terminal]').forEach((b) =>
        b.addEventListener('click', () => openTerminalModal(JSON.parse(b.getAttribute('data-edit-terminal'))))
    );
}

function openTerminalModal(term) {
    const isEdit = term !== null;
    openModal(isEdit ? `Edit Terminal ${term.code}` : 'Add New Terminal', `
        <form id="form-terminal">
            <div class="row g-3">
                <div class="col-md-4">
                    <label class="form-label small fw-semibold">Code *</label>
                    <input type="text" name="code" class="form-control" value="${escapeHtml(term?.code || '')}" required>
                </div>
                <div class="col-md-8">
                    <label class="form-label small fw-semibold">Terminal / Checkpoint Name *</label>
                    <input type="text" name="name" class="form-control" value="${escapeHtml(term?.name || '')}" required>
                </div>
                <div class="col-12">
                    <label class="form-label small fw-semibold">Location</label>
                    <input type="text" name="location" class="form-control" value="${escapeHtml(term?.location || '')}">
                </div>
                <div class="col-12">
                    <label class="form-label small fw-semibold">Description</label>
                    <textarea name="description" class="form-control" rows="2">${escapeHtml(term?.description || '')}</textarea>
                </div>
            </div>
            <div class="mt-4 text-end"><button type="submit" class="btn btn-primary btn-sm fw-semibold">${isEdit ? 'Save Changes' : 'Create Terminal'}</button></div>
        </form>
    `);

    document.getElementById('form-terminal').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        try {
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
            adminModal.hide();
            showToast(isEdit ? 'Terminal updated.' : 'Terminal added.');
            await loadTerminals();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    });
}

// ============================================================================
// 5. Routes & Configurable Segment ETA Durations
// ============================================================================
async function loadRoutes() {
    const res = await apiRequest('/admin/routes?per_page=50');
    const summaries = res.data || [];
    const detailed = await Promise.all(summaries.map((r) => apiRequest(`/admin/routes/${encodeURIComponent(r.id)}`)));
    const container = document.getElementById('routes-container');

    container.innerHTML = detailed.map(({ data: r }) => `
        <div class="dm-card p-3 p-md-4">
            <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
                <div>
                    <h5 class="fw-bold mb-0">${escapeHtml(r.name)} <span class="badge text-bg-primary ms-1">${escapeHtml(r.route_code)}</span></h5>
                    <div class="small text-muted">${escapeHtml(r.direction)} · ${r.stop_count} Checkpoints · ${r.configured_segment_count}/${r.segment_count} Segment ETAs Configured ${r.total_estimated_duration_minutes ? `(Total: ${r.total_estimated_duration_minutes} min)` : '(Total ETA pending)'}</div>
                </div>
                <button class="btn btn-sm btn-primary" data-save-route-segs="${escapeHtml(r.id)}"><i class="bi bi-save me-1"></i>Save Segment Durations</button>
            </div>
            <div class="table-responsive">
                <table class="table table-sm mb-0">
                    <thead class="table-light">
                        <tr>
                            <th>#</th>
                            <th>From Checkpoint</th>
                            <th>To Checkpoint</th>
                            <th style="width: 210px;">Est. Duration (Minutes)</th>
                        </tr>
                    </thead>
                    <tbody data-route-seg-body="${escapeHtml(r.id)}">
                        ${(r.segments || []).map((s) => `
                            <tr>
                                <td class="text-muted">${s.segment_order}</td>
                                <td class="fw-semibold">${escapeHtml(s.from_terminal_name)}</td>
                                <td class="fw-semibold">${escapeHtml(s.to_terminal_name)}</td>
                                <td>
                                    <input type="number" class="form-control form-control-sm" min="1" max="1440"
                                        data-seg-id="${escapeHtml(s.id)}"
                                        value="${s.estimated_duration_minutes ?? ''}"
                                        placeholder="NULL (unconfigured)">
                                </td>
                            </tr>
                        `).join('')}
                    </tbody>
                </table>
            </div>
        </div>
    `).join('');

    container.querySelectorAll('[data-save-route-segs]').forEach((btn) => {
        btn.addEventListener('click', async () => {
            const routeId = btn.getAttribute('data-save-route-segs');
            const inputs = container.querySelectorAll(`[data-route-seg-body="${routeId}"] input[data-seg-id]`);
            const segments = Array.from(inputs).map((inp) => ({
                segment_id: inp.getAttribute('data-seg-id'),
                estimated_duration_minutes: inp.value.trim() === '' ? null : Number(inp.value.trim()),
            }));

            try {
                await apiRequest(`/admin/routes/${encodeURIComponent(routeId)}/segments`, {
                    method: 'PUT',
                    body: { segments },
                });
                showToast('Route segment durations saved.');
                await loadRoutes();
            } catch (err) {
                showToast(formatErrorDetails(err), 'danger');
            }
        });
    });
}

// ============================================================================
// 6. Timekeepers & Strict 1-to-1 Terminal Assignments
// ============================================================================
async function loadTimekeepers() {
    const res = await apiRequest('/admin/timekeepers?per_page=100');
    const items = res.data || [];
    const tbody = document.getElementById('timekeepers-tbody');

    if (items.length === 0) {
        tbody.innerHTML = '<tr><td colspan="5" class="text-center py-4 text-muted">No timekeeper accounts created yet.</td></tr>';
        return;
    }

    tbody.innerHTML = items.map((tk) => `
        <tr>
            <td>
                <div class="fw-bold">${escapeHtml(tk.full_name)}</div>
                <div class="small text-muted">@${escapeHtml(tk.username)}</div>
            </td>
            <td class="small">${escapeHtml(tk.email)}</td>
            <td class="small">
                ${tk.assigned_terminal
                    ? `<span class="badge text-bg-info text-dark">${escapeHtml(tk.assigned_terminal.name)} (${escapeHtml(tk.assigned_terminal.code)})</span>`
                    : '<span class="text-muted">Unassigned</span>'}
            </td>
            <td><span class="badge text-bg-${tk.is_active ? 'success' : 'secondary'}">${tk.is_active ? 'Active' : 'Inactive'}</span></td>
            <td class="text-end">
                <div class="d-inline-flex flex-wrap gap-1 justify-content-end">
                    <button class="btn btn-sm btn-outline-primary" data-assign-tk='${escapeHtml(JSON.stringify(tk))}'>Assign Terminal</button>
                    ${tk.assigned_terminal ? `<button class="btn btn-sm btn-outline-warning text-dark" data-unassign-tk="${escapeHtml(tk.id)}">Unassign</button>` : ''}
                    <button class="btn btn-sm btn-outline-secondary" data-reset-tk="${escapeHtml(tk.id)}" data-tk-user="${escapeHtml(tk.username)}">Reset PW</button>
                    <button class="btn btn-sm btn-outline-${tk.is_active ? 'danger' : 'success'}" data-toggle-tk="${escapeHtml(tk.id)}" data-active="${tk.is_active ? '0' : '1'}">${tk.is_active ? 'Deactivate' : 'Activate'}</button>
                </div>
            </td>
        </tr>
    `).join('');

    tbody.querySelectorAll('[data-assign-tk]').forEach((b) =>
        b.addEventListener('click', () => openAssignTerminalModal(JSON.parse(b.getAttribute('data-assign-tk'))))
    );
    tbody.querySelectorAll('[data-unassign-tk]').forEach((b) => {
        b.addEventListener('click', async () => {
            try {
                await apiRequest(`/admin/timekeepers/${encodeURIComponent(b.getAttribute('data-unassign-tk'))}/assignment`, { method: 'DELETE' });
                showToast('Timekeeper unassigned from terminal.');
                await loadTimekeepers();
            } catch (err) {
                showToast(formatErrorDetails(err), 'danger');
            }
        });
    });
    tbody.querySelectorAll('[data-reset-tk]').forEach((b) => {
        b.addEventListener('click', () => openResetTkPasswordModal(b.getAttribute('data-reset-tk'), b.getAttribute('data-tk-user')));
    });
    tbody.querySelectorAll('[data-toggle-tk]').forEach((b) => {
        b.addEventListener('click', async () => {
            try {
                await apiRequest(`/admin/timekeepers/${encodeURIComponent(b.getAttribute('data-toggle-tk'))}/status`, {
                    method: 'PATCH',
                    body: { is_active: b.getAttribute('data-active') === '1' },
                });
                showToast('Timekeeper status updated.');
                await loadTimekeepers();
            } catch (err) {
                showToast(formatErrorDetails(err), 'danger');
            }
        });
    });
}

async function openTimekeeperModal() {
    const termsRes = await apiRequest('/admin/terminals?is_active=true&has_timekeeper=false&per_page=100');
    const freeTerms = termsRes.data || [];

    openModal('Create Timekeeper Account', `
        <form id="form-new-tk">
            <div class="row g-3">
                <div class="col-md-6">
                    <label class="form-label small fw-semibold">Full Name *</label>
                    <input type="text" name="full_name" class="form-control" required>
                </div>
                <div class="col-md-6">
                    <label class="form-label small fw-semibold">Username *</label>
                    <input type="text" name="username" class="form-control" required placeholder="e.g. tk_mati">
                </div>
                <div class="col-md-6">
                    <label class="form-label small fw-semibold">Email *</label>
                    <input type="email" name="email" class="form-control" required>
                </div>
                <div class="col-md-6">
                    <label class="form-label small fw-semibold">Temporary Password (min 8 chars) *</label>
                    <input type="password" name="password" class="form-control" minlength="8" required>
                </div>
                <div class="col-12">
                    <label class="form-label small fw-semibold">Assign Available Terminal (optional, 1-to-1)</label>
                    <select name="terminal_id" class="form-select">
                        <option value="">Leave unassigned for now</option>
                        ${freeTerms.map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)} (${escapeHtml(t.code)})</option>`).join('')}
                    </select>
                </div>
            </div>
            <div class="mt-4 text-end"><button type="submit" class="btn btn-primary btn-sm fw-semibold">Create Timekeeper</button></div>
        </form>
    `);

    document.getElementById('form-new-tk').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        try {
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
            adminModal.hide();
            showToast('Timekeeper created.');
            await loadTimekeepers();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    });
}

async function openAssignTerminalModal(tk) {
    const termsRes = await apiRequest('/admin/terminals?is_active=true&per_page=100');
    const terms = termsRes.data || [];

    openModal(`Assign Terminal · ${tk.full_name}`, `
        <form id="form-assign-tk">
            <p class="small text-muted">Strict 1-to-1 rule: only unassigned active terminals (or this timekeeper's current terminal) can be selected.</p>
            <div class="mb-3">
                <label class="form-label small fw-semibold">Target Terminal *</label>
                <select name="terminal_id" class="form-select" required>
                    <option value="">Select terminal...</option>
                    ${terms.map((t) => {
                        const takenByOther = t.assigned_timekeeper && t.assigned_timekeeper.id !== tk.id;
                        return `<option value="${escapeHtml(t.id)}" ${takenByOther ? 'disabled' : ''} ${tk.assigned_terminal?.id === t.id ? 'selected' : ''}>
                            ${escapeHtml(t.name)} (${escapeHtml(t.code)})${takenByOther ? ` — Assigned to ${escapeHtml(t.assigned_timekeeper.full_name)}` : ''}
                        </option>`;
                    }).join('')}
                </select>
            </div>
            <div class="text-end"><button type="submit" class="btn btn-primary btn-sm fw-semibold">Save Assignment</button></div>
        </form>
    `);

    document.getElementById('form-assign-tk').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        try {
            await apiRequest(`/admin/timekeepers/${encodeURIComponent(tk.id)}/assignment`, {
                method: 'PUT',
                body: { terminal_id: fd.get('terminal_id') },
            });
            adminModal.hide();
            showToast('Terminal assignment updated.');
            await loadTimekeepers();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    });
}

function openResetTkPasswordModal(userId, username) {
    openModal(`Reset Password · @${username}`, `
        <form id="form-reset-tk-pw">
            <div class="mb-3">
                <label class="form-label small fw-semibold">New Temporary Password (min 8 chars) *</label>
                <input type="password" name="new_password" class="form-control" minlength="8" required>
            </div>
            <div class="form-check mb-3">
                <input class="form-check-input" type="checkbox" name="must_change_password" id="chk-must-change" checked>
                <label class="form-check-label small" for="chk-must-change">Require password change on next sign-in</label>
            </div>
            <div class="text-end"><button type="submit" class="btn btn-warning btn-sm fw-semibold">Reset Password</button></div>
        </form>
    `);

    document.getElementById('form-reset-tk-pw').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        try {
            await apiRequest(`/admin/timekeepers/${encodeURIComponent(userId)}/reset-password`, {
                method: 'POST',
                body: {
                    new_password: fd.get('new_password'),
                    must_change_password: document.getElementById('chk-must-change').checked,
                },
            });
            adminModal.hide();
            showToast(`Password reset for @${username}.`);
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    });
}

function openChangePasswordModal() {
    openModal('Change My Password', `
        <form id="form-admin-pw">
            <div class="mb-3">
                <label class="form-label small fw-semibold">Current Password *</label>
                <input type="password" name="current_password" class="form-control" required>
            </div>
            <div class="mb-3">
                <label class="form-label small fw-semibold">New Password (min 8 chars) *</label>
                <input type="password" name="new_password" class="form-control" minlength="8" required>
            </div>
            <div class="mb-3">
                <label class="form-label small fw-semibold">Confirm New Password *</label>
                <input type="password" name="confirm_password" class="form-control" minlength="8" required>
            </div>
            <div class="text-end"><button type="submit" class="btn btn-primary btn-sm fw-semibold">Update Password</button></div>
        </form>
    `);

    document.getElementById('form-admin-pw').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        try {
            const res = await apiRequest('/auth/change-password', {
                method: 'POST',
                body: {
                    current_password: fd.get('current_password'),
                    new_password: fd.get('new_password'),
                    confirm_password: fd.get('confirm_password'),
                },
            });
            if (res?.data?.csrf_token) setCsrfToken(res.data.csrf_token);
            adminModal.hide();
            showToast('Password updated successfully.');
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    });
}
