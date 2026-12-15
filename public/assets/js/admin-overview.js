/**
 * Admin › Overview
 * KPIs, trip lifecycle and items needing attention. The live map below
 * them is rendered by the Live module (admin-live.js).
 */

import {
    apiRequest,
    escapeHtml,
    formatLongDate,
    statusLabel,
    todayLocalDate,
} from './api.js';
import { emptyState, errorState, skeletonBlock } from './ui.js';
import { reportingHealth } from './tracking-model.js';
import { fetchFeed, statTile } from './admin-shared.js';

const LIFECYCLE = ['scheduled', 'departed', 'in_transit', 'arrived', 'delayed', 'completed', 'cancelled'];

export function createOverviewModule(ctx) {
    const dateInput = document.getElementById('dash-date');
    dateInput.value = todayLocalDate();
    dateInput.addEventListener('change', () => load());
    document.getElementById('btn-dash-refresh').addEventListener('click', () => load());

    async function load({ silent = false } = {}) {
        const date = dateInput.value || todayLocalDate();
        const isToday = date === todayLocalDate();
        paintHeading(date, isToday);

        if (!silent) {
            document.getElementById('ov-kpis').innerHTML = Array.from({ length: 4 }, () => `<div class="rt-stat">${skeletonBlock(2)}</div>`).join('');
            document.getElementById('ov-lifecycle').innerHTML = skeletonBlock(4);
            document.getElementById('ov-attention').innerHTML = `<li class="rt-attn-row">${skeletonBlock(3)}</li>`;
        }

        const q = encodeURIComponent(date);
        const [dash, routes, feed] = await Promise.allSettled([
            apiRequest(`/admin/dashboard?operating_date=${q}`),
            apiRequest('/admin/routes?per_page=50'),
            isToday ? fetchFeed(date) : Promise.resolve([]),
        ]);

        if (dash.status === 'rejected') {
            document.getElementById('ov-kpis').innerHTML = errorState(dash.reason?.message || 'Dashboard unavailable');
            throw dash.reason;
        }
        const d = dash.value.data;
        const feedRows = feed.status === 'fulfilled' ? feed.value : [];
        const overdue = isToday ? feedRows.filter((r) => ['overdue', 'stale'].includes(reportingHealth(r).state)) : [];

        renderKpis(d);
        renderLifecycle(d);
        renderAttention(d, {
            overdue,
            routes: routes.status === 'fulfilled' ? routes.value.data || [] : [],
            isToday,
        });
    }

    function paintHeading(date, isToday) {
        const hour = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Asia/Manila' }).format(new Date()));
        const part = hour < 12 ? 'Good morning' : (hour < 18 ? 'Good afternoon' : 'Good evening');
        const first = String(ctx.user.full_name || '').split(' ')[0];
        document.getElementById('ov-greeting').textContent = `${part}, ${first}`;
        document.getElementById('ov-sub').textContent = isToday
            ? `Here's the corridor today, ${formatLongDate(date)}.`
            : `Showing ${formatLongDate(date)}.`;
    }

    function renderKpis(d) {
        const f = d.fleet_and_network;
        const t = d.trips_by_status;
        const a = d.alerts;
        const onRoad = Number(t.departed || 0) + Number(t.in_transit || 0) + Number(t.arrived || 0);
        document.getElementById('ov-kpis').innerHTML = [
            statTile({ label: 'Trips scheduled', value: t.total, icon: 'bi-calendar2-check', foot: `${t.completed || 0} completed · ${t.cancelled || 0} cancelled`, href: '#dispatches' }),
            statTile({ label: 'On the road', value: onRoad, icon: 'bi-broadcast', tone: 'success', foot: `${t.scheduled || 0} waiting to depart`, href: '#dispatches' }),
            statTile({ label: 'Delayed', value: t.delayed || 0, icon: 'bi-hourglass-split', tone: (t.delayed || a.active_delay_reports) ? 'warning' : '', foot: `${a.active_delay_reports} active delay report${a.active_delay_reports === 1 ? '' : 's'}`, href: '#monitor/delays' }),
            statTile({ label: 'Active buses', value: f.active_buses, sub: `/ ${f.total_buses}`, icon: 'bi-bus-front', foot: `${f.active_drivers} active drivers`, href: '#buses' }),
        ].join('');
    }

    function renderLifecycle(d) {
        const t = d.trips_by_status;
        const total = Number(t.total || 0);
        document.getElementById('ov-lifecycle-sub').textContent = `${total} trip${total === 1 ? '' : 's'} on ${formatLongDate(d.operating_date)}`;
        if (!total) {
            document.getElementById('ov-lifecycle').innerHTML = emptyState({
                icon: 'bi-calendar2-x',
                title: 'No trips scheduled',
                text: 'Trips appear here once the day’s schedule is created.',
                compact: true,
                action: '<a href="#dispatches" class="btn btn-secondary btn-sm">Go to Trips</a>',
            });
            return;
        }
        const pct = (n) => (total ? Math.round((n / total) * 100) : 0);
        const bar = LIFECYCLE.filter((s) => t[s] > 0)
            .map((s) => `<span class="c-${s}" style="flex:${t[s]}" title="${escapeHtml(statusLabel(s))}: ${t[s]}"></span>`).join('');
        document.getElementById('ov-lifecycle').innerHTML = `
            <div class="rt-stackbar" role="img" aria-label="Trips by status">${bar}</div>
            <ul class="rt-statlist">
                ${LIFECYCLE.map((s) => `
                    <li>
                        <span class="sw c-${s}"></span>
                        <span class="lbl">${escapeHtml(statusLabel(s))}</span>
                        <span class="n">${t[s] || 0}</span>
                        <span class="pct">${pct(t[s] || 0)}%</span>
                    </li>`).join('')}
            </ul>`;
    }

    function renderAttention(d, { overdue, routes, isToday }) {
        const a = d.alerts;
        const f = d.fleet_and_network;
        const missingRoutes = routes.filter((r) => Number(r.segment_count) > 0 && Number(r.configured_segment_count) < Number(r.segment_count));
        const items = [];
        if (a.pending_correction_requests) {
            items.push({ tone: 'warning', icon: 'bi-pencil-square', href: '#monitor/corr', title: `${a.pending_correction_requests} correction request${a.pending_correction_requests === 1 ? '' : 's'} to review`, sub: 'Timekeepers asked to change a recorded time' });
        }
        if (a.active_delay_reports) {
            items.push({ tone: 'warning', icon: 'bi-hourglass-split', href: '#monitor/delays', title: `${a.active_delay_reports} active delay report${a.active_delay_reports === 1 ? '' : 's'}`, sub: 'Resolve once the bus is moving again' });
        }
        if (isToday && overdue.length) {
            items.push({ tone: 'danger', icon: 'bi-clock-history', href: '#dispatches', title: `${overdue.length} trip${overdue.length === 1 ? '' : 's'} overdue for a checkpoint report`, sub: overdue.slice(0, 3).map((r) => `Bus ${r.bus_number}`).join(', ') });
        }
        if (f.unassigned_terminals) {
            items.push({ tone: 'warning', icon: 'bi-person-x', href: '#terminals', title: `${f.unassigned_terminals} terminal${f.unassigned_terminals === 1 ? '' : 's'} without a timekeeper`, sub: 'Buses passing these stops are not logged' });
        }
        missingRoutes.forEach((r) => {
            const missing = Number(r.segment_count) - Number(r.configured_segment_count);
            items.push({ tone: 'warning', icon: 'bi-signpost-split', href: '#routes', title: `${r.route_code}: ${missing} segment time${missing === 1 ? '' : 's'} missing`, sub: 'Arrival estimates stop at the first missing segment' });
        });

        const list = document.getElementById('ov-attention');
        if (!items.length) {
            list.innerHTML = `<li><div class="rt-attn-row"><span class="rt-attn-ico is-success"><i class="bi bi-check2-circle"></i></span><div><div class="rt-attn-title">All clear</div><div class="rt-attn-sub">Nothing is waiting on an administrator.</div></div></div></li>`;
            return;
        }
        list.innerHTML = items.map((i) => `
            <li>
                <a href="${i.href}">
                    <span class="rt-attn-ico${i.tone ? ` is-${i.tone}` : ''}"><i class="bi ${i.icon}"></i></span>
                    <div class="min-w-0">
                        <div class="rt-attn-title">${escapeHtml(i.title)}</div>
                        <div class="rt-attn-sub">${escapeHtml(i.sub)}</div>
                    </div>
                    <i class="bi bi-chevron-right"></i>
                </a>
            </li>`).join('');
    }

    return { load };
}
