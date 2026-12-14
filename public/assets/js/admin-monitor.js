/**
 * Admin › Tracking Monitor
 * Report freshness (computed from recorded checkpoints + configured segment
 * times), timekeeper activity per terminal, correction requests, delay
 * reports and late entries.
 */

import {
    apiRequest,
    escapeHtml,
    formatDateTime,
    formatErrorDetails,
    formatRelative,
    formatTime,
    minutesBetween,
    renderPlate,
    renderStatusBadge,
    showToast,
    todayLocalDate,
} from './api.js';
import { activateTab, bindTabs, confirmDialog, createTable } from './ui.js';
import { describeLastReport, nextCheckpoint, reportingHealth } from './tracking-model.js';
import { fetchFeed, hashTab, setCount, statTile } from './admin-shared.js';

const TABS = { fresh: 'mon-pane-fresh', tk: 'mon-pane-tk', corr: 'mon-pane-corr', delays: 'mon-pane-delays', late: 'mon-pane-late' };
const HEALTH_ORDER = { overdue: 0, stale: 1, delayed: 2, ok: 3, waiting: 4 };

export function createMonitorModule(ctx) {
    const tabs = document.getElementById('mon-tabs');
    bindTabs(tabs, (paneId) => {
        const key = Object.keys(TABS).find((k) => TABS[k] === paneId);
        history.replaceState(null, '', `#monitor/${key}`);
    });
    document.getElementById('btn-gov-refresh').addEventListener('click', () => load());

    let tkByCode = new Map();

    const freshTable = createTable(document.getElementById('mon-pane-fresh'), {
        colspan: 5,
        countNoun: 'open trips',
        empty: { icon: 'bi-check2-circle', title: 'No open trips today', text: 'Trips still running today are checked here.' },
        searchText: (r) => [r.trip_code, r.bus_number, r.plate_number, r.route_name].join(' '),
        filters: {
            state: (r, v) => {
                const s = r._health.state;
                if (v === 'attention') return ['overdue', 'stale', 'delayed'].includes(s);
                return s === v;
            },
        },
        sorters: {
            trip: (r) => r.trip_code,
            last: (r) => r.latest_event_time || '',
            health: (r) => (HEALTH_ORDER[r._health.state] ?? 9) * 10000 - (r._health.overdueMin || 0),
        },
        defaultSort: { key: 'health', dir: 'asc' },
        renderRow: freshRow,
        onRendered: (body) => body.querySelectorAll('[data-open-trip]').forEach((b) => b.addEventListener('click', () => ctx.openTripDrawer(b.getAttribute('data-open-trip')))),
    });

    const tkTable = createTable(document.getElementById('mon-pane-tk'), {
        colspan: 7,
        countNoun: 'terminals',
        searchText: (t) => [t.name, t.code, t.assigned_timekeeper?.full_name, t.assigned_timekeeper?.username].join(' '),
        sorters: {
            terminal: (t) => t._order,
            tk: (t) => t.assigned_timekeeper?.full_name || '',
            arr: (t) => t.arrivals_logged,
            dep: (t) => t.departures_logged,
            late: (t) => t.delayed_submissions,
            corr: (t) => t.corrected_updates,
            delays: (t) => t.active_delays,
        },
        defaultSort: { key: 'terminal', dir: 'asc' },
        renderRow: tkRow,
    });

    const corrTable = createTable(document.getElementById('mon-pane-corr'), {
        colspan: 5,
        countNoun: 'requests',
        empty: { icon: 'bi-pencil-square', title: 'No correction requests', text: 'Requests from timekeepers to change a recorded time appear here.' },
        noMatch: { icon: 'bi-check2-circle', title: 'Nothing in this list', text: 'Switch the filter to see other requests.' },
        searchText: (c) => [c.trip.trip_code, c.terminal.name, c.requested_by.full_name, c.reason].join(' '),
        filters: { status: (c, v) => c.status === v },
        sorters: { trip: (c) => c.trip.trip_code, status: (c) => c.status },
        renderRow: corrRow,
        onRendered: (body) => {
            body.querySelectorAll('[data-approve]').forEach((b) => b.addEventListener('click', () => approve(corrTable.rows.find((c) => c.id === b.getAttribute('data-approve')))));
            body.querySelectorAll('[data-reject]').forEach((b) => b.addEventListener('click', () => reject(corrTable.rows.find((c) => c.id === b.getAttribute('data-reject')))));
            body.querySelectorAll('[data-open-trip]').forEach((b) => b.addEventListener('click', () => ctx.openTripDrawer(b.getAttribute('data-open-trip'))));
        },
    });

    const delayTable = createTable(document.getElementById('mon-pane-delays'), {
        colspan: 6,
        countNoun: 'reports',
        empty: { icon: 'bi-hourglass', title: 'No delay reports', text: 'Delays reported by timekeepers appear here.' },
        noMatch: { icon: 'bi-check2-circle', title: 'Nothing in this list', text: 'Switch the filter to see other reports.' },
        searchText: (d) => [d.trip.trip_code, d.terminal?.name, d.reason, d.reported_by?.full_name].join(' '),
        filters: { status: (d, v) => d.status === v },
        sorters: {
            trip: (d) => d.trip.trip_code,
            terminal: (d) => d.terminal?.name || '',
            mins: (d) => d.estimated_delay_minutes || 0,
            status: (d) => d.status,
        },
        renderRow: delayRow,
        onRendered: (body) => {
            body.querySelectorAll('[data-resolve]').forEach((b) => b.addEventListener('click', () => resolveDelay(delayTable.rows.find((d) => d.id === b.getAttribute('data-resolve')))));
            body.querySelectorAll('[data-open-trip]').forEach((b) => b.addEventListener('click', () => ctx.openTripDrawer(b.getAttribute('data-open-trip'))));
        },
    });

    const lateTable = createTable(document.getElementById('mon-pane-late'), {
        colspan: 6,
        countNoun: 'entries',
        empty: { icon: 'bi-journal-check', title: 'No late entries', text: 'Every checkpoint was logged as it happened.' },
        searchText: (u) => [u.trip_code, u.terminal_name, u.recorded_by?.full_name, u.delay_reason].join(' '),
        sorters: {
            trip: (u) => u.trip_code,
            event: (u) => u.event_time,
            recorded: (u) => u.recorded_at,
            lag: (u) => minutesBetween(u.event_time, u.recorded_at) || 0,
            by: (u) => u.recorded_by?.full_name || '',
        },
        defaultSort: { key: 'recorded', dir: 'desc' },
        renderRow: lateRow,
    });

    // ---------------------------------------------------------------- Load
    async function load({ silent = false } = {}) {
        const key = hashTab();
        if (TABS[key]) activateTab(tabs, TABS[key]);

        if (!silent) [freshTable, tkTable, corrTable, delayTable, lateTable].forEach((t) => t.setLoading());
        const today = todayLocalDate();
        const [feed, terms, corr, delays, late] = await Promise.allSettled([
            fetchFeed(today),
            apiRequest(`/admin/reports/terminals?operating_date=${today}`),
            apiRequest('/admin/correction-requests?per_page=100'),
            apiRequest('/admin/delays?per_page=100'),
            apiRequest('/admin/tracking/delayed-submissions?per_page=100'),
        ]);

        const terminals = terms.status === 'fulfilled' ? (terms.value.data?.terminals || []) : [];
        tkByCode = new Map(terminals.map((t) => [String(t.code).toUpperCase(), t.assigned_timekeeper]));

        const now = Date.now();
        const open = feed.status === 'fulfilled'
            ? feed.value.filter((r) => !['completed', 'cancelled'].includes(r.trip_status)).map((r) => ({ ...r, _health: reportingHealth(r, now) }))
            : [];
        const attention = open.filter((r) => ['overdue', 'stale', 'delayed'].includes(r._health.state));

        apply(freshTable, feed, open);
        apply(tkTable, terms, terminals.map((t, i) => ({ ...t, _order: i })));
        apply(corrTable, corr, corr.value?.data || []);
        apply(delayTable, delays, delays.value?.data || []);
        apply(lateTable, late, late.value?.data || []);

        const pending = (corr.value?.data || []).filter((c) => c.status === 'pending').length;
        const activeDelays = (delays.value?.data || []).filter((d) => d.status === 'active').length;
        const lateToday = (late.value?.data || []).filter((u) => String(u.recorded_at || '').length && new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date(u.recorded_at)) === today).length;
        const unstaffed = terminals.filter((t) => !t.assigned_timekeeper).length;

        setCount('mon-count-fresh', attention.length);
        setCount('mon-count-corr', pending);
        setCount('mon-count-delays', activeDelays);
        setCount('mon-count-late', (late.value?.data || []).length);

        const overdue = open.filter((r) => ['overdue', 'stale'].includes(r._health.state)).length;
        document.getElementById('mon-kpis').innerHTML = [
            statTile({ label: 'Overdue reports', value: overdue, icon: 'bi-clock-history', tone: overdue ? 'danger' : 'success', foot: `${open.length} open trip${open.length === 1 ? '' : 's'} today`, href: '#monitor/fresh' }),
            statTile({ label: 'Pending corrections', value: pending, icon: 'bi-pencil-square', tone: pending ? 'warning' : '', foot: 'Awaiting your review', href: '#monitor/corr' }),
            statTile({ label: 'Active delays', value: activeDelays, icon: 'bi-hourglass-split', tone: activeDelays ? 'warning' : '', foot: 'Reported by timekeepers', href: '#monitor/delays' }),
            statTile({ label: 'Late entries today', value: lateToday, icon: 'bi-journal-arrow-down', foot: 'Logged after the fact', href: '#monitor/late' }),
            statTile({ label: 'Terminals without timekeeper', value: unstaffed, icon: 'bi-person-x', tone: unstaffed ? 'warning' : 'success', foot: `${terminals.length - unstaffed} of ${terminals.length} staffed`, href: '#terminals' }),
        ].join('');
    }

    function apply(table, settled, rows) {
        if (settled.status === 'rejected') table.setError(formatErrorDetails(settled.reason));
        else table.setRows(rows);
    }

    // ---------------------------------------------------------------- Rows
    function freshRow(r) {
        const h = r._health;
        const next = nextCheckpoint(r);
        const tk = next ? tkByCode.get(String(next.terminal_code).toUpperCase()) : null;
        return `
            <tr>
                <td data-label="Trip">
                    <div class="rt-cell-title d-flex align-items-center gap-2">Bus ${escapeHtml(r.bus_number)} ${r.plate_number ? renderPlate(r.plate_number) : ''}</div>
                    <div class="rt-cell-sub"><span class="rt-code">${escapeHtml(r.trip_code)}</span> · Dep ${escapeHtml(formatTime(r.scheduled_departure))}</div>
                </td>
                <td data-label="Last report">
                    <div class="rt-small">${escapeHtml(describeLastReport(r, formatTime))}</div>
                    ${r.latest_recorded_at ? `<div class="rt-cell-sub">Logged ${escapeHtml(formatRelative(r.latest_recorded_at))}</div>` : ''}
                </td>
                <td data-label="Next checkpoint">
                    ${next ? `<div class="rt-small rt-ink rt-fw-600">${escapeHtml(next.terminal_name)}${next.estimated_arrival ? ` · ~${escapeHtml(formatTime(next.estimated_arrival))}` : ''}</div>
                    <div class="rt-cell-sub">${tk ? `Timekeeper: ${escapeHtml(tk.full_name)}` : '<span class="text-warning">No timekeeper assigned</span>'}</div>` : '<span class="rt-subtle">—</span>'}
                </td>
                <td data-label="Reporting">
                    <span class="rt-badge is-${h.tone}">${escapeHtml(h.label)}</span>
                    ${h.detail ? `<div class="rt-cell-sub mt-1">${escapeHtml(h.detail)}</div>` : ''}
                </td>
                <td class="text-end"><button class="btn btn-ghost btn-sm" data-open-trip="${escapeHtml(r.trip_id)}"><i class="bi bi-list-check"></i>Details</button></td>
            </tr>`;
    }

    function tkRow(t) {
        const zero = (n) => (Number(n) ? `<strong>${n}</strong>` : '<span class="rt-subtle">0</span>');
        return `
            <tr>
                <td data-label="Terminal"><div class="rt-cell-title">${escapeHtml(t.name)}</div><div class="rt-cell-sub rt-code">${escapeHtml(t.code)}</div></td>
                <td data-label="Timekeeper">${t.assigned_timekeeper
                    ? `<div class="rt-small rt-ink">${escapeHtml(t.assigned_timekeeper.full_name)}</div><div class="rt-cell-sub">@${escapeHtml(t.assigned_timekeeper.username)}</div>`
                    : '<span class="rt-badge is-warning">Unassigned</span>'}</td>
                <td data-label="Arrivals">${zero(t.arrivals_logged)}</td>
                <td data-label="Departures">${zero(t.departures_logged)}</td>
                <td data-label="Late entries">${Number(t.delayed_submissions) ? `<span class="text-warning fw-bold">${t.delayed_submissions}</span>` : zero(0)}</td>
                <td data-label="Corrected">${zero(t.corrected_updates)}</td>
                <td data-label="Active delays">${Number(t.active_delays) ? `<span class="rt-badge is-delayed">${t.active_delays}</span>` : zero(0)}</td>
            </tr>`;
    }

    function corrRow(c) {
        const tone = { pending: 'warning', approved: 'success', rejected: 'danger' }[c.status] || 'neutral';
        const diff = minutesBetween(c.current_event_time, c.requested_event_time);
        return `
            <tr>
                <td data-label="Trip & checkpoint">
                    <button class="btn btn-link p-0 rt-cell-title rt-code" data-open-trip="${escapeHtml(c.trip.id)}">${escapeHtml(c.trip.trip_code)}</button>
                    <div class="rt-cell-sub">${escapeHtml(c.terminal.name)} · ${c.event_type === 'arrival' ? 'Arrival' : 'Departure'}</div>
                </td>
                <td data-label="Change">
                    <div class="rt-small"><span class="rt-muted">${escapeHtml(formatTime(c.current_event_time))}</span> <i class="bi bi-arrow-right rt-xs"></i> <strong class="rt-ink">${escapeHtml(formatTime(c.requested_event_time))}</strong></div>
                    ${diff ? `<div class="rt-cell-sub">${diff > 0 ? '+' : ''}${diff} min</div>` : ''}
                </td>
                <td data-label="Reason">
                    <div class="rt-small">${escapeHtml(c.reason)}</div>
                    <div class="rt-cell-sub">${escapeHtml(c.requested_by.full_name)} · ${escapeHtml(formatRelative(c.created_at))}</div>
                </td>
                <td data-label="Status">
                    <span class="rt-badge is-${tone}">${escapeHtml(c.status.charAt(0).toUpperCase() + c.status.slice(1))}</span>
                    ${c.status !== 'pending' && (c.review_notes || c.reviewed_by) ? `<div class="rt-cell-sub mt-1">${c.reviewed_by ? escapeHtml(c.reviewed_by.full_name) : ''}${c.review_notes ? `: ${escapeHtml(c.review_notes)}` : ''}</div>` : ''}
                </td>
                <td class="text-end">
                    ${c.status === 'pending' ? `
                        <div class="rt-actions">
                            <button class="btn btn-success btn-sm" data-approve="${escapeHtml(c.id)}"><i class="bi bi-check2"></i>Approve</button>
                            <button class="btn btn-ghost-danger btn-sm" data-reject="${escapeHtml(c.id)}">Reject</button>
                        </div>` : ''}
                </td>
            </tr>`;
    }

    function delayRow(d) {
        return `
            <tr>
                <td data-label="Trip">
                    <button class="btn btn-link p-0 rt-cell-title rt-code" data-open-trip="${escapeHtml(d.trip.id)}">${escapeHtml(d.trip.trip_code)}</button>
                    <div class="mt-1">${renderStatusBadge(d.trip.status)}</div>
                </td>
                <td data-label="Reported at">
                    <div class="rt-small rt-ink">${d.terminal ? escapeHtml(d.terminal.name) : '—'}</div>
                    <div class="rt-cell-sub">${escapeHtml(formatDateTime(d.reported_at))}${d.reported_by ? ` · ${escapeHtml(d.reported_by.full_name)}` : ''}</div>
                </td>
                <td data-label="Est. delay">${d.estimated_delay_minutes ? `<strong>+${d.estimated_delay_minutes} min</strong>` : '<span class="rt-subtle">—</span>'}</td>
                <td data-label="Reason" class="rt-small">${escapeHtml(d.reason)}</td>
                <td data-label="Status">
                    <span class="rt-badge is-${d.status === 'active' ? 'delayed' : 'success'}">${d.status === 'active' ? 'Active' : 'Resolved'}</span>
                    ${d.resolved_at ? `<div class="rt-cell-sub mt-1">${escapeHtml(formatDateTime(d.resolved_at))}${d.resolved_by ? ` · ${escapeHtml(d.resolved_by.full_name)}` : ''}</div>` : ''}
                </td>
                <td class="text-end">${d.status === 'active' ? `<button class="btn btn-secondary btn-sm" data-resolve="${escapeHtml(d.id)}"><i class="bi bi-check2-circle"></i>Resolve</button>` : ''}</td>
            </tr>`;
    }

    function lateRow(u) {
        const lag = minutesBetween(u.event_time, u.recorded_at);
        return `
            <tr>
                <td data-label="Trip & checkpoint"><div class="rt-cell-title rt-code">${escapeHtml(u.trip_code)}</div><div class="rt-cell-sub">${escapeHtml(u.terminal_name)} · ${u.event_type === 'arrival' ? 'Arrival' : 'Departure'}</div></td>
                <td data-label="Event time" class="rt-small">${escapeHtml(formatDateTime(u.event_time))}</td>
                <td data-label="Recorded" class="rt-small">${escapeHtml(formatDateTime(u.recorded_at))}</td>
                <td data-label="Lag">${lag !== null ? `<strong>${lag} min</strong>` : '—'}</td>
                <td data-label="Reason" class="rt-small">${u.delay_reason ? escapeHtml(u.delay_reason) : '<span class="rt-subtle">—</span>'}</td>
                <td data-label="Recorded by" class="rt-small">${escapeHtml(u.recorded_by?.full_name || '—')}</td>
            </tr>`;
    }

    // ---------------------------------------------------------------- Actions
    function corrSummary(c) {
        return `
            <div class="rt-confirm-summary">
                <div class="rt-small rt-muted">${escapeHtml(c.trip.trip_code)} · ${escapeHtml(c.terminal.name)} ${c.event_type}</div>
                <div class="mt-1"><span class="rt-muted">${escapeHtml(formatDateTime(c.current_event_time))}</span> <i class="bi bi-arrow-right"></i> <strong>${escapeHtml(formatDateTime(c.requested_event_time))}</strong></div>
                <div class="rt-small mt-2">“${escapeHtml(c.reason)}” · ${escapeHtml(c.requested_by.full_name)}</div>
            </div>`;
    }

    async function approve(c) {
        if (!c) return;
        const res = await confirmDialog({
            title: 'Approve correction',
            bodyHtml: `${corrSummary(c)}<p class="rt-small rt-muted mt-3 mb-0">The recorded time changes, the original stays in the revision history, and estimates are recalculated.</p>`,
            confirmLabel: 'Approve correction',
            tone: 'success',
            input: { label: 'Note to the timekeeper', placeholder: 'e.g. Confirmed with the terminal log book' },
        });
        if (!res) return;
        await review(c, 'approve', res.text || null, 'Correction approved.');
    }

    async function reject(c) {
        if (!c) return;
        const res = await confirmDialog({
            title: 'Reject correction',
            bodyHtml: corrSummary(c),
            confirmLabel: 'Reject request',
            tone: 'danger',
            input: { label: 'Reason for rejecting', placeholder: 'Tell the timekeeper why', required: true, minLength: 3 },
        });
        if (!res) return;
        await review(c, 'reject', res.text, 'Correction rejected.');
    }

    async function review(c, action, notes, message) {
        try {
            await apiRequest(`/admin/correction-requests/${encodeURIComponent(c.id)}/${action}`, { method: 'POST', body: { review_notes: notes } });
            showToast(message);
            await load({ silent: true });
            ctx.onDataMutated();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    }

    async function resolveDelay(d) {
        if (!d) return;
        const ok = await confirmDialog({
            title: 'Resolve delay?',
            bodyHtml: `
                <div class="rt-confirm-summary">
                    <div><strong>${escapeHtml(d.trip.trip_code)}</strong>${d.terminal ? ` at ${escapeHtml(d.terminal.name)}` : ''}${d.estimated_delay_minutes ? ` · +${d.estimated_delay_minutes} min` : ''}</div>
                    <div class="rt-small mt-1">${escapeHtml(d.reason)}</div>
                </div>
                <p class="rt-small rt-muted mt-3 mb-0">The trip returns to its normal status and the delay notice is removed from the public site.</p>`,
            confirmLabel: 'Resolve delay',
            tone: 'primary',
        });
        if (!ok) return;
        try {
            await apiRequest(`/tracking/delays/${encodeURIComponent(d.id)}/resolve`, { method: 'POST' });
            showToast('Delay resolved.');
            await load({ silent: true });
            ctx.onDataMutated();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    }

    return { load };
}
