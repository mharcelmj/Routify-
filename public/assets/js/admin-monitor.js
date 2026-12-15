/**
 * Admin › Tracking Monitor
 * Correction requests from timekeepers (approve / reject) and delay
 * reports (resolve).
 */

import {
    apiRequest,
    escapeHtml,
    formatDateTime,
    formatErrorDetails,
    formatRelative,
    formatTime,
    minutesBetween,
    renderStatusBadge,
    showToast,
} from './api.js';
import { activateTab, bindTabs, confirmDialog, createTable } from './ui.js';
import { hashTab, setCount, statTile } from './admin-shared.js';

const TABS = { corr: 'mon-pane-corr', delays: 'mon-pane-delays' };

export function createMonitorModule(ctx) {
    const tabs = document.getElementById('mon-tabs');
    bindTabs(tabs, (paneId) => {
        const key = Object.keys(TABS).find((k) => TABS[k] === paneId);
        history.replaceState(null, '', `#monitor/${key}`);
    });
    document.getElementById('btn-gov-refresh').addEventListener('click', () => load());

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

    // ---------------------------------------------------------------- Load
    async function load({ silent = false } = {}) {
        const key = hashTab();
        if (TABS[key]) activateTab(tabs, TABS[key]);

        if (!silent) [corrTable, delayTable].forEach((t) => t.setLoading());
        const [corr, delays] = await Promise.allSettled([
            apiRequest('/admin/correction-requests?per_page=100'),
            apiRequest('/admin/delays?per_page=100'),
        ]);

        apply(corrTable, corr, corr.value?.data || []);
        apply(delayTable, delays, delays.value?.data || []);

        const pending = (corr.value?.data || []).filter((c) => c.status === 'pending').length;
        const activeDelays = (delays.value?.data || []).filter((d) => d.status === 'active').length;
        setCount('mon-count-corr', pending);
        setCount('mon-count-delays', activeDelays);

        document.getElementById('mon-kpis').innerHTML = [
            statTile({ label: 'Pending corrections', value: pending, icon: 'bi-pencil-square', tone: pending ? 'warning' : '', foot: 'Awaiting your review', href: '#monitor/corr' }),
            statTile({ label: 'Active delays', value: activeDelays, icon: 'bi-hourglass-split', tone: activeDelays ? 'warning' : '', foot: 'Reported by timekeepers', href: '#monitor/delays' }),
        ].join('');
    }

    function apply(table, settled, rows) {
        if (settled.status === 'rejected') table.setError(formatErrorDetails(settled.reason));
        else table.setRows(rows);
    }

    // ---------------------------------------------------------------- Rows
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
