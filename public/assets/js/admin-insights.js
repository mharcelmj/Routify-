/**
 * Admin › Reports and Audit Logs (real data from the report endpoints).
 */

import {
    apiRequest,
    busTypeLabel,
    escapeHtml,
    formatDateTime,
    formatErrorDetails,
    formatLongDate,
    formatShortDate,
    shiftDate,
    todayLocalDate,
} from './api.js';
import { bindSegmented, emptyRow, emptyState, errorState, setSegmented, skeletonBlock, skeletonRows } from './ui.js';
import { activityIcon, statTile } from './admin-shared.js';

const AUDIT_PAGE_SIZE = 25;

export function createInsightsModule() {
    // ======================================================================
    // Reports
    // ======================================================================
    const fromEl = document.getElementById('rep-from');
    const toEl = document.getElementById('rep-to');
    const rangeSeg = document.getElementById('rep-range-seg');
    let chartMode = 'chart';
    let lastDaily = null;

    const today = todayLocalDate();
    toEl.value = today;
    fromEl.value = shiftDate(today, -6);

    bindSegmented(rangeSeg, (days) => {
        const t = todayLocalDate();
        toEl.value = t;
        fromEl.value = shiftDate(t, -Number(days));
        loadReports();
    });
    [fromEl, toEl].forEach((el) => el.addEventListener('change', () => setSegmented(rangeSeg, '__custom')));
    document.getElementById('btn-run-reports').addEventListener('click', () => loadReports());
    bindSegmented(document.getElementById('rep-chart-seg'), (mode) => {
        chartMode = mode;
        if (lastDaily) renderDaily(lastDaily);
    });

    async function loadReports({ silent = false } = {}) {
        let from = fromEl.value || todayLocalDate();
        let to = toEl.value || todayLocalDate();
        if (from > to) [from, to] = [to, from];
        fromEl.value = from;
        toEl.value = to;
        document.getElementById('rep-period-label').textContent = from === to
            ? `Operations on ${formatLongDate(from)}.`
            : `Operations from ${formatLongDate(from)} to ${formatLongDate(to)}.`;
        document.getElementById('rep-term-date-label').textContent = `Checkpoint events on ${formatLongDate(to)} (end of the period)`;

        if (!silent) {
            document.getElementById('rep-kpis').innerHTML = Array.from({ length: 5 }, () => `<div class="rt-stat">${skeletonBlock(2)}</div>`).join('');
            ['rep-daily', 'rep-delays', 'rep-routes', 'rep-bustypes', 'rep-terminals'].forEach((id) => { document.getElementById(id).innerHTML = `<div class="p-3">${skeletonBlock(4)}</div>`; });
        }
        const q = `date_from=${encodeURIComponent(from)}&date_to=${encodeURIComponent(to)}`;
        const [daily, delays, terms] = await Promise.allSettled([
            apiRequest(`/admin/reports/daily-operations?${q}`),
            apiRequest(`/admin/reports/delays?${q}`),
            apiRequest(`/admin/reports/terminals?operating_date=${encodeURIComponent(to)}`),
        ]);

        if (daily.status === 'fulfilled') {
            const d = daily.value.data;
            lastDaily = { ...d, from, to };
            renderKpis(d, delays.status === 'fulfilled' ? delays.value.data : null);
            renderDaily(lastDaily);
            renderRoutes(d.by_route || []);
            renderBusTypes(d.by_bus_type || []);
        } else {
            const msg = formatErrorDetails(daily.reason);
            document.getElementById('rep-kpis').innerHTML = errorState(msg);
            ['rep-daily', 'rep-routes', 'rep-bustypes'].forEach((id) => { document.getElementById(id).innerHTML = errorState(msg); });
        }
        if (delays.status === 'fulfilled') renderDelays(delays.value.data);
        else document.getElementById('rep-delays').innerHTML = errorState(formatErrorDetails(delays.reason));
        if (terms.status === 'fulfilled') renderTerminals(terms.value.data?.terminals || []);
        else document.getElementById('rep-terminals').innerHTML = errorState(formatErrorDetails(terms.reason));
    }

    function renderKpis(d, delay) {
        const s = d.summary;
        const dl = delay?.delay_reports;
        document.getElementById('rep-kpis').innerHTML = [
            statTile({ label: 'Trips', value: s.total_trips, icon: 'bi-signpost', foot: `${s.total_dispatches} bus dispatch${s.total_dispatches === 1 ? '' : 'es'}` }),
            statTile({ label: 'Completion rate', value: `${Number(s.completion_rate_percent || 0).toFixed(s.completion_rate_percent % 1 ? 1 : 0)}%`, icon: 'bi-flag', tone: 'success', foot: `${s.completed_trips} completed` }),
            statTile({ label: 'Cancelled', value: s.cancelled_trips, icon: 'bi-x-octagon', tone: s.cancelled_trips ? 'danger' : '', foot: s.total_trips ? `${Math.round((s.cancelled_trips / s.total_trips) * 100)}% of trips` : '—' }),
            statTile({ label: 'Trips with delays', value: s.trips_with_delays, icon: 'bi-hourglass-split', tone: s.trips_with_delays ? 'warning' : '', foot: dl && dl.avg_estimated_delay_minutes !== null ? `Average ${dl.avg_estimated_delay_minutes} min` : 'No delay reports' }),
            statTile({ label: 'Still open', value: s.in_progress_trips, icon: 'bi-broadcast', foot: `${s.currently_delayed_trips} currently delayed` }),
        ].join('');
    }

    function fillDays(byDay, from, to) {
        const map = new Map(byDay.map((r) => [String(r.operating_date).slice(0, 10), r]));
        const out = [];
        for (let d = from, guard = 0; d <= to && guard < 370; d = shiftDate(d, 1), guard += 1) {
            out.push(map.get(d) || { operating_date: d, total_trips: 0, completed: 0, cancelled: 0, delayed: 0 });
        }
        return out;
    }

    function renderDaily({ by_day: byDay = [], from, to }) {
        const el = document.getElementById('rep-daily');
        const days = fillDays(byDay, from, to);
        if (!days.some((d) => d.total_trips)) {
            el.innerHTML = emptyState({ icon: 'bi-bar-chart', title: 'No trips in this period', compact: true });
            return;
        }
        if (chartMode === 'table') {
            el.innerHTML = `
                <div class="rt-table-scroll" style="max-height:320px">
                    <table class="rt-table is-compact">
                        <thead><tr><th>Date</th><th class="text-end">Trips</th><th class="text-end">Completed</th><th class="text-end">Cancelled</th><th class="text-end">Delayed</th></tr></thead>
                        <tbody>${days.slice().reverse().map((d) => `
                            <tr><td>${escapeHtml(formatShortDate(d.operating_date))}</td><td class="text-end"><strong>${d.total_trips}</strong></td><td class="text-end">${d.completed}</td><td class="text-end">${d.cancelled}</td><td class="text-end">${d.delayed}</td></tr>`).join('')}
                        </tbody>
                    </table>
                </div>`;
            return;
        }
        const max = Math.max(...days.map((d) => d.total_trips), 1);
        const every = days.length > 14 ? Math.ceil(days.length / 10) : 1;
        el.innerHTML = `
            <div class="rt-chart-legend mb-1">
                <span style="--c: var(--rt-done)">Completed</span>
                <span style="--c: var(--rt-slate)">Scheduled / running</span>
                <span style="--c: var(--rt-danger-500)">Cancelled</span>
                <span style="--c: var(--rt-warning-500)">Had a delay</span>
            </div>
            <div class="rt-bars" role="img" aria-label="Trips per day, ${escapeHtml(from)} to ${escapeHtml(to)}">
                ${days.map((d, i) => {
                    const other = Math.max(0, d.total_trips - d.completed - d.cancelled);
                    const h = (n) => `${(n / max) * 100}%`;
                    return `
                        <div class="rt-bar-col" title="${escapeHtml(formatShortDate(d.operating_date))}: ${d.total_trips} trips, ${d.completed} completed, ${d.cancelled} cancelled, ${d.delayed} delayed">
                            <span class="rt-bar-total">${d.total_trips || ''}</span>
                            <div class="rt-bar-stack">
                                ${d.completed ? `<span style="height:${h(d.completed)};background:var(--rt-done)"></span>` : ''}
                                ${other ? `<span style="height:${h(other)};background:var(--rt-slate)"></span>` : ''}
                                ${d.cancelled ? `<span style="height:${h(d.cancelled)};background:var(--rt-danger-500)"></span>` : ''}
                            </div>
                            <span class="rt-bar-delay${d.delayed ? '' : ' is-empty'}">${d.delayed ? d.delayed : ''}</span>
                            <span class="rt-bar-lbl">${i % every === 0 ? escapeHtml(formatShortDate(d.operating_date)) : '&nbsp;'}</span>
                        </div>`;
                }).join('')}
            </div>`;
    }

    function renderDelays(data) {
        const dl = data.delay_reports;
        const byTerm = data.delays_by_terminal || [];
        const late = data.delayed_submissions_by_terminal || [];
        const maxD = Math.max(...byTerm.map((t) => t.delay_count), 1);
        const maxL = Math.max(...late.map((t) => t.delayed_submission_count), 1);
        document.getElementById('rep-delays').innerHTML = `
            <dl class="rt-dl mb-3">
                <dt>Delay reports</dt><dd>${dl.total} <span class="rt-muted rt-small">· ${dl.active} active · ${dl.resolved} resolved</span></dd>
                <dt>Average delay</dt><dd>${dl.avg_estimated_delay_minutes !== null ? `${dl.avg_estimated_delay_minutes} min` : '—'}</dd>
                <dt>Longest delay</dt><dd>${dl.max_estimated_delay_minutes !== null ? `${dl.max_estimated_delay_minutes} min` : '—'}</dd>
            </dl>
            <div class="rt-eyebrow mb-1">Where delays were reported</div>
            ${byTerm.length ? byTerm.map((t) => `
                <div class="rt-hbar"><span class="rt-truncate">${escapeHtml(t.terminal_name)}</span><span class="track"><span class="fill is-warning" style="width:${(t.delay_count / maxD) * 100}%"></span></span><span class="v">${t.delay_count}</span></div>`).join('') : '<p class="rt-small rt-muted">No delays reported.</p>'}
            <div class="rt-eyebrow mt-3 mb-1">Late entries by terminal</div>
            ${late.length ? late.map((t) => `
                <div class="rt-hbar"><span class="rt-truncate">${escapeHtml(t.terminal_name)}</span><span class="track"><span class="fill" style="width:${(t.delayed_submission_count / maxL) * 100}%"></span></span><span class="v">${t.delayed_submission_count}</span></div>`).join('') : '<p class="rt-small rt-muted mb-0">No late entries.</p>'}`;
    }

    function pct(n, total) {
        return total ? `${Math.round((n / total) * 100)}%` : '—';
    }

    function renderRoutes(rows) {
        document.getElementById('rep-routes').innerHTML = `
            <table class="rt-table is-stack">
                <thead><tr><th>Route</th><th class="text-end">Trips</th><th class="text-end">Completed</th><th class="text-end">Cancelled</th><th class="text-end">Delayed now</th></tr></thead>
                <tbody>${rows.length ? rows.map((r) => `
                    <tr>
                        <td data-label="Route"><div class="rt-cell-title">${escapeHtml(r.route_name)}</div><div class="rt-cell-sub rt-code">${escapeHtml(r.route_code)}</div></td>
                        <td data-label="Trips" class="text-end"><strong>${r.total_trips}</strong></td>
                        <td data-label="Completed" class="text-end">${r.completed} <span class="rt-subtle rt-xs">${pct(r.completed, r.total_trips)}</span></td>
                        <td data-label="Cancelled" class="text-end">${r.cancelled}</td>
                        <td data-label="Delayed now" class="text-end">${r.delayed}</td>
                    </tr>`).join('') : emptyRow(5, { icon: 'bi-signpost-split', title: 'No trips in this period' })}</tbody>
            </table>`;
    }

    function renderBusTypes(rows) {
        document.getElementById('rep-bustypes').innerHTML = `
            <table class="rt-table is-stack">
                <thead><tr><th>Bus type</th><th class="text-end">Trips</th><th class="text-end">Completed</th><th class="text-end">Cancelled</th><th class="text-end">Completion</th></tr></thead>
                <tbody>${rows.length ? rows.map((r) => `
                    <tr>
                        <td data-label="Bus type"><span class="rt-cell-title rt-nowrap">${escapeHtml(busTypeLabel(r.bus_type))}</span></td>
                        <td data-label="Trips" class="text-end"><strong>${r.total_trips}</strong></td>
                        <td data-label="Completed" class="text-end">${r.completed}</td>
                        <td data-label="Cancelled" class="text-end">${r.cancelled}</td>
                        <td data-label="Completion" class="text-end">${pct(r.completed, r.total_trips)}</td>
                    </tr>`).join('') : emptyRow(5, { icon: 'bi-bus-front', title: 'No trips in this period' })}</tbody>
            </table>`;
    }

    function renderTerminals(rows) {
        const n = (v) => (Number(v) ? `<strong>${v}</strong>` : '<span class="rt-subtle">0</span>');
        document.getElementById('rep-terminals').innerHTML = `
            <table class="rt-table is-stack">
                <thead><tr><th>Terminal</th><th>Timekeeper</th><th class="text-end">Arrivals</th><th class="text-end">Departures</th><th class="text-end">Late entries</th><th class="text-end">Corrected</th><th class="text-end">Delays</th></tr></thead>
                <tbody>${rows.length ? rows.map((t) => `
                    <tr>
                        <td data-label="Terminal"><div class="rt-cell-title">${escapeHtml(t.name)}</div><div class="rt-cell-sub rt-code">${escapeHtml(t.code)}</div></td>
                        <td data-label="Timekeeper">${t.assigned_timekeeper ? escapeHtml(t.assigned_timekeeper.full_name) : '<span class="rt-badge is-warning">Unassigned</span>'}</td>
                        <td data-label="Arrivals" class="text-end">${n(t.arrivals_logged)}</td>
                        <td data-label="Departures" class="text-end">${n(t.departures_logged)}</td>
                        <td data-label="Late entries" class="text-end">${n(t.delayed_submissions)}</td>
                        <td data-label="Corrected" class="text-end">${n(t.corrected_updates)}</td>
                        <td data-label="Delays" class="text-end">${n(t.total_delays)}${t.active_delays ? ` <span class="rt-xs text-warning">(${t.active_delays} active)</span>` : ''}</td>
                    </tr>`).join('') : emptyRow(7, { icon: 'bi-geo-alt', title: 'No terminals' })}</tbody>
            </table>`;
    }

    // ======================================================================
    // Audit logs
    // ======================================================================
    const auditBody = document.getElementById('audit-tbody');
    const auditPager = document.getElementById('audit-pager');
    const entityEl = document.getElementById('audit-entity');
    const actionEl = document.getElementById('audit-action');
    let auditPage = 1;

    entityEl.addEventListener('change', () => { auditPage = 1; loadAudit(); });
    let actionTimer = null;
    actionEl.addEventListener('input', () => {
        clearTimeout(actionTimer);
        actionTimer = setTimeout(() => { auditPage = 1; loadAudit(); }, 400);
    });

    async function loadAudit({ silent = false } = {}) {
        if (!silent) auditBody.innerHTML = skeletonRows(4, 6);
        const params = new URLSearchParams({ page: String(auditPage), per_page: String(AUDIT_PAGE_SIZE) });
        if (entityEl.value) params.set('entity_type', entityEl.value);
        if (actionEl.value.trim()) params.set('action', actionEl.value.trim());
        let res;
        try {
            res = await apiRequest(`/admin/activity-logs?${params}`);
        } catch (err) {
            auditBody.innerHTML = `<tr><td colspan="4" class="p-0">${errorState(formatErrorDetails(err))}</td></tr>`;
            throw err;
        }
        const rows = res.data || [];
        const meta = res.meta || { page: auditPage, total: rows.length, total_pages: 1 };
        document.getElementById('audit-count').textContent = `${meta.total ?? rows.length} entries`;
        auditBody.innerHTML = rows.length
            ? rows.map((l) => `
                <tr>
                    <td data-label="When" class="rt-small rt-nowrap">${escapeHtml(formatDateTime(l.created_at))}</td>
                    <td data-label="Who">${l.actor
                        ? `<div class="rt-small rt-ink rt-fw-600">${escapeHtml(l.actor.full_name)}</div><div class="rt-cell-sub text-capitalize">${escapeHtml(l.actor.role || '')}</div>`
                        : '<span class="rt-subtle">System</span>'}</td>
                    <td data-label="Action"><span class="d-inline-flex align-items-center gap-2"><i class="bi ${activityIcon(l.action)} rt-muted"></i><code>${escapeHtml(l.action)}</code></span></td>
                    <td data-label="Summary" class="rt-small">${escapeHtml(l.summary)}</td>
                </tr>`).join('')
            : emptyRow(4, { icon: 'bi-journal-text', title: 'No matching entries', text: 'Try another area or clear the action filter.' });

        const pages = Number(meta.total_pages || 1);
        auditPager.hidden = pages <= 1;
        auditPager.innerHTML = `
            <span>Page ${meta.page || auditPage} of ${pages}</span>
            <div class="d-flex gap-1">
                <button class="btn btn-secondary btn-sm" data-p="prev" ${auditPage <= 1 ? 'disabled' : ''}><i class="bi bi-chevron-left"></i>Newer</button>
                <button class="btn btn-secondary btn-sm" data-p="next" ${auditPage >= pages ? 'disabled' : ''}>Older<i class="bi bi-chevron-right"></i></button>
            </div>`;
        auditPager.querySelectorAll('[data-p]').forEach((b) => b.addEventListener('click', () => {
            auditPage += b.getAttribute('data-p') === 'next' ? 1 : -1;
            loadAudit();
            document.getElementById('sec-audit').scrollIntoView({ behavior: 'smooth' });
        }));
    }

    return { loadReports, loadAudit };
}
