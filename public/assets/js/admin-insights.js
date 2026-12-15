/**
 * Admin › Reports and Audit Logs (real data from the report endpoints).
 */

import {
    apiRequest,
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

        if (!silent) {
            document.getElementById('rep-kpis').innerHTML = Array.from({ length: 5 }, () => `<div class="rt-stat">${skeletonBlock(2)}</div>`).join('');
            ['rep-daily', 'rep-delays'].forEach((id) => { document.getElementById(id).innerHTML = `<div class="p-3">${skeletonBlock(4)}</div>`; });
        }
        const q = `date_from=${encodeURIComponent(from)}&date_to=${encodeURIComponent(to)}`;
        const [daily, delays] = await Promise.allSettled([
            apiRequest(`/admin/reports/daily-operations?${q}`),
            apiRequest(`/admin/reports/delays?${q}`),
        ]);

        if (daily.status === 'fulfilled') {
            const d = daily.value.data;
            lastDaily = { ...d, from, to };
            renderKpis(d, delays.status === 'fulfilled' ? delays.value.data : null);
            renderDaily(lastDaily);
        } else {
            const msg = formatErrorDetails(daily.reason);
            document.getElementById('rep-kpis').innerHTML = errorState(msg);
            document.getElementById('rep-daily').innerHTML = errorState(msg);
        }
        if (delays.status === 'fulfilled') renderDelays(delays.value.data);
        else document.getElementById('rep-delays').innerHTML = errorState(formatErrorDetails(delays.reason));
    }

    function renderKpis(d, delay) {
        const s = d.summary;
        const dl = delay?.delay_reports;
        document.getElementById('rep-kpis').innerHTML = [
            statTile({ label: 'Trips', value: s.total_trips, icon: 'bi-signpost', foot: `${s.total_dispatches} bus${s.total_dispatches === 1 ? '' : 'es'} on duty` }),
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
