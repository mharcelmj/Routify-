/**
 * Routify admin console: insights module (Reports & Audit Logs).
 * All numbers come from /admin/reports/* and /admin/activity-logs.
 */

import { apiRequest, escapeHtml, formatDateShort, formatDateTime, formatRelative, operatingDateOffset, todayLocalDate } from './api.js';
import { activityIcon, emptyState, loadingState, stat } from './ui.js';

const AUDIT_PAGE_SIZE = 25;

export function createInsightsModule() {
    const state = { dailyView: 'chart', byDay: [], audit: { page: 1, entity: '', action: '' }, initialised: false };

    /* ======================================================================
     * Reports
     * ==================================================================== */
    function initRange() {
        if (state.initialised) return;
        state.initialised = true;
        document.getElementById('rep-to').value = todayLocalDate();
        document.getElementById('rep-from').value = operatingDateOffset(-6);
    }

    async function loadReports() {
        initRange();
        const to = document.getElementById('rep-to').value || todayLocalDate();
        let from = document.getElementById('rep-from').value || to;
        if (from > to) { from = to; document.getElementById('rep-from').value = to; }
        document.getElementById('rep-term-date-label').textContent = `Checkpoint logs on ${formatDateShort(to)}`;
        document.getElementById('rep-kpis').innerHTML = loadingState('Building report…');

        const q = `date_from=${encodeURIComponent(from)}&date_to=${encodeURIComponent(to)}`;
        const [dailyRes, delayRes, termRes] = await Promise.all([
            apiRequest(`/admin/reports/daily-operations?${q}`),
            apiRequest(`/admin/reports/delays?${q}`),
            apiRequest(`/admin/reports/terminals?operating_date=${encodeURIComponent(to)}`),
        ]);
        const daily = dailyRes.data;
        const s = daily.summary;
        const dl = delayRes.data.delay_reports;

        document.getElementById('rep-kpis').innerHTML = [
            stat({ label: 'Trips', value: s.total_trips, icon: 'bi-signpost-2', meta: `${s.total_dispatches} bus dispatch${s.total_dispatches === 1 ? '' : 'es'}` }),
            stat({ label: 'Completion rate', value: `${s.completion_rate_percent ?? 0}%`, icon: 'bi-check2-circle', tone: 'success', meta: `${s.completed_trips} completed` }),
            stat({ label: 'In progress', value: s.in_progress_trips, icon: 'bi-broadcast', meta: `${s.currently_delayed_trips} currently delayed` }),
            stat({ label: 'Trips with delays', value: s.trips_with_delays, icon: 'bi-hourglass-split', tone: s.trips_with_delays ? 'warning' : '', meta: dl.avg_estimated_delay_minutes !== null ? `Avg. ${dl.avg_estimated_delay_minutes} min reported` : 'No delay minutes reported' }),
            stat({ label: 'Cancelled', value: s.cancelled_trips, icon: 'bi-x-circle', tone: s.cancelled_trips ? 'danger' : '', meta: s.total_trips ? `${Math.round((s.cancelled_trips / s.total_trips) * 100)}% of trips` : '—' }),
        ].join('');

        state.byDay = fillDays(daily.by_day || [], from, to);
        renderDaily();
        renderDelays(delayRes.data);
        renderBusOps(daily);
        renderTerminals(termRes.data?.terminals || []);
    }

    /** Make sure every day in the range has a bar, including days with no trips. */
    function fillDays(rows, from, to) {
        const map = new Map(rows.map((r) => [String(r.operating_date).slice(0, 10), r]));
        const out = [];
        const d = new Date(`${from}T00:00:00Z`);
        const end = new Date(`${to}T00:00:00Z`);
        let guard = 0;
        while (d <= end && guard < 120) {
            const key = d.toISOString().slice(0, 10);
            out.push(map.get(key) || { operating_date: key, total_trips: 0, completed: 0, cancelled: 0, delayed: 0 });
            d.setUTCDate(d.getUTCDate() + 1);
            guard += 1;
        }
        return out;
    }

    function renderDaily() {
        const box = document.getElementById('rep-daily');
        const days = state.byDay;
        const totalTrips = days.reduce((n, d) => n + d.total_trips, 0);
        if (!totalTrips) {
            box.innerHTML = emptyState({ icon: 'bi-bar-chart', title: 'No trips in this period', text: 'Choose a different date range.', compact: true });
            return;
        }
        if (state.dailyView === 'table') {
            box.innerHTML = `
                <div class="rt-table-scroll"><table class="rt-table is-compact">
                    <thead><tr><th>Date</th><th class="text-end">Trips</th><th class="text-end">Completed</th><th class="text-end">Cancelled</th><th class="text-end">Other</th><th class="text-end">Had delays</th></tr></thead>
                    <tbody>${days.map((d) => `<tr>
                        <td>${escapeHtml(formatDateShort(d.operating_date))}</td>
                        <td class="text-end fw-semibold">${d.total_trips}</td>
                        <td class="text-end">${d.completed}</td>
                        <td class="text-end">${d.cancelled}</td>
                        <td class="text-end">${Math.max(0, d.total_trips - d.completed - d.cancelled)}</td>
                        <td class="text-end">${d.delayed}</td></tr>`).join('')}</tbody>
                </table></div>`;
            return;
        }
        const max = Math.max(...days.map((d) => d.total_trips), 1);
        const labelEvery = days.length > 16 ? Math.ceil(days.length / 10) : 1;
        box.innerHTML = `
            <div class="rt-bars" role="img" aria-label="Trips per day, stacked by outcome">
                ${days.map((d, i) => {
                    const other = Math.max(0, d.total_trips - d.completed - d.cancelled);
                    const h = (v) => `${(v / max) * 100}%`;
                    const tip = `${formatDateShort(d.operating_date)}: ${d.total_trips} trips · ${d.completed} completed · ${d.cancelled} cancelled · ${other} other${d.delayed ? ` · ${d.delayed} had delays` : ''}`;
                    return `
                        <div class="rt-bar-col" title="${escapeHtml(tip)}">
                            <span class="rt-bar-total">${d.total_trips || ''}</span>
                            <div class="rt-bar-stack">
                                ${d.completed ? `<span class="fill-completed" style="height:${h(d.completed)}"></span>` : ''}
                                ${d.cancelled ? `<span class="fill-cancelled" style="height:${h(d.cancelled)}"></span>` : ''}
                                ${other ? `<span class="fill-scheduled" style="height:${h(other)}"></span>` : ''}
                            </div>
                            <span class="rt-bar-label">${i % labelEvery === 0 ? escapeHtml(formatDateShort(d.operating_date)) : '&nbsp;'}</span>
                        </div>`;
                }).join('')}
            </div>
            <div class="d-flex flex-wrap gap-3 mt-3 small text-muted">
                <span class="d-inline-flex align-items-center gap-2"><span class="rt-legend-swatch fill-completed"></span>Completed</span>
                <span class="d-inline-flex align-items-center gap-2"><span class="rt-legend-swatch fill-cancelled"></span>Cancelled</span>
                <span class="d-inline-flex align-items-center gap-2"><span class="rt-legend-swatch fill-scheduled"></span>Scheduled or in progress</span>
            </div>`;
    }

    function hbars(rows, { label, value, valueText = (r) => String(value(r)), tone = '' }) {
        const max = Math.max(...rows.map(value), 1);
        return rows.map((r) => `
            <div class="rt-hbar">
                <span class="text-truncate">${escapeHtml(label(r))}</span>
                <span class="rt-hbar-track"><span class="rt-hbar-fill ${tone}" style="width:${(value(r) / max) * 100}%"></span></span>
                <span class="rt-hbar-value">${escapeHtml(valueText(r))}</span>
            </div>`).join('');
    }

    function renderDelays(data) {
        const dl = data.delay_reports;
        const byTerm = data.delays_by_terminal || [];
        const lateByTerm = data.delayed_submissions_by_terminal || [];
        document.getElementById('rep-delay-box').innerHTML = `
            <div class="d-flex gap-4 mb-3 flex-wrap">
                <div><div class="small text-muted">Reports</div><div class="fs-4 fw-bold">${dl.total}</div></div>
                <div><div class="small text-muted">Active</div><div class="fs-4 fw-bold text-warning">${dl.active}</div></div>
                <div><div class="small text-muted">Avg / max</div><div class="fs-4 fw-bold">${dl.avg_estimated_delay_minutes ?? '—'}<span class="fs-6 text-muted"> / ${dl.max_estimated_delay_minutes ?? '—'} min</span></div></div>
            </div>
            <div class="rt-section-title">Delay reports by terminal</div>
            ${byTerm.length ? hbars(byTerm, { label: (r) => r.terminal_name, value: (r) => r.delay_count, valueText: (r) => `${r.delay_count}${r.avg_delay_minutes ? ` · ${r.avg_delay_minutes}m` : ''}`, tone: 'is-warning' }) : '<p class="small text-muted">No delays reported in this period.</p>'}
            <div class="rt-section-title mt-3">Late checkpoint entries by terminal</div>
            ${lateByTerm.length ? hbars(lateByTerm.slice(0, 6), { label: (r) => r.terminal_name, value: (r) => r.delayed_submission_count }) : '<p class="small text-muted mb-0">All checkpoint events were logged on time.</p>'}`;
    }

    function renderBusOps(daily) {
        const routes = daily.by_route || [];
        const types = daily.by_bus_type || [];
        const box = document.getElementById('rep-bus-ops');
        if (!routes.length && !types.length) {
            box.innerHTML = emptyState({ icon: 'bi-bus-front', title: 'No trips in this period', compact: true });
            return;
        }
        box.innerHTML = `
            <div class="rt-table-scroll"><table class="rt-table is-stacking">
                <thead><tr><th>Route</th><th class="text-end">Trips</th><th class="text-end">Completed</th><th class="text-end">Cancelled</th><th class="text-end">Had delays</th></tr></thead>
                <tbody>
                    ${routes.map((r) => `<tr>
                        <td class="cell-lead" data-label=""><strong>${escapeHtml(r.route_name)}</strong><div class="small text-muted">${escapeHtml(r.route_code)}</div></td>
                        <td class="text-end" data-label="Trips">${r.total_trips}</td>
                        <td class="text-end" data-label="Completed">${r.completed}</td>
                        <td class="text-end" data-label="Cancelled">${r.cancelled}</td>
                        <td class="text-end" data-label="Had delays">${r.delayed}</td></tr>`).join('')}
                    ${types.map((t) => `<tr>
                        <td class="cell-lead" data-label=""><span class="rt-type">${t.bus_type === 'ac' ? 'Aircon' : 'Non-aircon'}</span> <span class="small text-muted">buses</span></td>
                        <td class="text-end" data-label="Trips">${t.total_trips}</td>
                        <td class="text-end" data-label="Completed">${t.completed}</td>
                        <td class="text-end" data-label="Cancelled">${t.cancelled}</td>
                        <td class="text-end text-muted" data-label="Had delays">—</td></tr>`).join('')}
                </tbody>
            </table></div>`;
    }

    function renderTerminals(rows) {
        const box = document.getElementById('rep-terminals');
        if (!rows.length) { box.innerHTML = emptyState({ icon: 'bi-geo-alt', title: 'No terminals', compact: true }); return; }
        box.innerHTML = `
            <div class="rt-table-scroll"><table class="rt-table is-stacking">
                <thead><tr><th>Terminal</th><th>Timekeeper</th><th class="text-end">Arr.</th><th class="text-end">Dep.</th><th class="text-end">Late</th><th class="text-end">Delays</th></tr></thead>
                <tbody>${rows.map((t) => `<tr>
                    <td class="cell-lead" data-label=""><strong>${escapeHtml(t.name)}</strong></td>
                    <td data-label="Timekeeper">${t.assigned_timekeeper ? escapeHtml(t.assigned_timekeeper.full_name) : '<span class="rt-badge is-warning">None</span>'}</td>
                    <td class="text-end" data-label="Arrivals">${t.arrivals_logged}</td>
                    <td class="text-end" data-label="Departures">${t.departures_logged}</td>
                    <td class="text-end" data-label="Late entries">${t.delayed_submissions}</td>
                    <td class="text-end" data-label="Active delays">${t.active_delays}</td></tr>`).join('')}
                </tbody>
            </table></div>`;
    }

    /* ======================================================================
     * Audit logs (server-side pagination & filters)
     * ==================================================================== */
    async function loadAudit() {
        const { page, entity, action } = state.audit;
        const tbody = document.getElementById('audit-logs-tbody');
        tbody.innerHTML = `<tr><td colspan="4">${loadingState('Loading audit log…')}</td></tr>`;
        const params = new URLSearchParams({ per_page: String(AUDIT_PAGE_SIZE), page: String(page) });
        if (entity) params.set('entity_type', entity);
        if (action) params.set('action', action);
        const res = await apiRequest(`/admin/activity-logs?${params}`);
        const logs = res.data || [];
        const meta = res.meta || {};
        const total = meta.total ?? logs.length;
        const pages = meta.total_pages ?? 1;

        document.getElementById('audit-count').textContent = `${total} entr${total === 1 ? 'y' : 'ies'}`;
        tbody.innerHTML = logs.length === 0
            ? `<tr><td colspan="4" data-label="">${emptyState({ icon: 'bi-journal-text', title: entity || action ? 'No matching entries' : 'No audit entries yet', text: entity || action ? 'Try a different record type or action.' : '', compact: true })}</td></tr>`
            : logs.map((l) => `
                <tr>
                    <td data-label="When" class="text-nowrap"><span title="${escapeHtml(formatDateTime(l.created_at))}">${escapeHtml(formatDateTime(l.created_at))}</span><div class="small text-muted">${escapeHtml(formatRelative(l.created_at))}</div></td>
                    <td data-label="Actor">${l.actor ? `${escapeHtml(l.actor.full_name)}<div class="small text-muted text-capitalize">${escapeHtml(l.actor.role)}</div>` : '<span class="text-muted">System</span>'}</td>
                    <td data-label="Action"><span class="d-inline-flex align-items-center gap-2"><i class="bi ${activityIcon(l.action)} text-muted"></i><code class="small">${escapeHtml(l.action)}</code></span></td>
                    <td class="cell-lead" data-label="">${escapeHtml(l.summary)}</td>
                </tr>`).join('');

        const pager = document.getElementById('audit-pager');
        pager.hidden = pages <= 1;
        pager.innerHTML = pages <= 1 ? '' : `
            <span>Page ${page} of ${pages}</span>
            <div class="btn-group btn-group-sm">
                <button class="btn btn-light" data-audit-page="${page - 1}" ${page <= 1 ? 'disabled' : ''} aria-label="Previous page"><i class="bi bi-chevron-left"></i></button>
                <button class="btn btn-light" data-audit-page="${page + 1}" ${page >= pages ? 'disabled' : ''} aria-label="Next page"><i class="bi bi-chevron-right"></i></button>
            </div>`;
    }

    /* ======================================================================
     * Wiring
     * ==================================================================== */
    function bind() {
        document.getElementById('btn-run-reports').addEventListener('click', () => {
            document.querySelectorAll('#rep-presets button').forEach((b) => b.classList.remove('active'));
            loadReports();
        });
        document.querySelectorAll('#rep-presets [data-range]').forEach((b) => b.addEventListener('click', () => {
            document.querySelectorAll('#rep-presets button').forEach((x) => x.classList.toggle('active', x === b));
            state.initialised = true;
            document.getElementById('rep-to').value = todayLocalDate();
            document.getElementById('rep-from').value = operatingDateOffset(-Number(b.dataset.range));
            loadReports();
        }));
        ['rep-from', 'rep-to'].forEach((id) => document.getElementById(id).addEventListener('change', () => {
            document.querySelectorAll('#rep-presets button').forEach((b) => b.classList.remove('active'));
        }));
        document.querySelectorAll('[data-daily-view]').forEach((b) => b.addEventListener('click', () => {
            state.dailyView = b.dataset.dailyView;
            document.querySelectorAll('[data-daily-view]').forEach((x) => x.classList.toggle('active', x === b));
            renderDaily();
        }));

        document.getElementById('btn-audit-refresh').addEventListener('click', () => loadAudit());
        document.getElementById('audit-entity').addEventListener('change', (e) => { state.audit.entity = e.target.value; state.audit.page = 1; loadAudit(); });
        let t = null;
        document.getElementById('audit-action').addEventListener('input', (e) => {
            clearTimeout(t);
            t = setTimeout(() => { state.audit.action = e.target.value.trim(); state.audit.page = 1; loadAudit(); }, 350);
        });
        document.getElementById('audit-pager').addEventListener('click', (e) => {
            const b = e.target.closest('[data-audit-page]');
            if (!b || b.disabled) return;
            state.audit.page = Number(b.dataset.auditPage);
            loadAudit();
        });
    }

    return { bind, loadReports, loadAudit };
}
