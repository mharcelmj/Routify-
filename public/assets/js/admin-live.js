/**
 * Admin › Overview › Live map
 * Map of the corridor with every trip of the day at its last reported
 * terminal, a grouped bus list and a detail panel for the selected bus.
 * Positions come from timekeeper check-ins only (no GPS).
 */

import {
    apiRequest,
    escapeHtml,
    formatTime,
    renderBusTypeBadge,
    renderPlate,
    renderStatusBadge,
    todayLocalDate,
} from './api.js';
import { bindSegmented, emptyState, errorState, skeletonBlock } from './ui.js';
import {
    arrivalEstimate,
    describeLastReport,
    lastReport,
    moveTone,
    nextCheckpoint,
    reportingHealth,
} from './tracking-model.js';
import { bindLegend, createCorridorMap, legendHtml } from './corridor-map.js';
import { fetchFeed } from './admin-shared.js';

const GROUPS = [
    { key: 'delayed', label: 'Delayed', match: (r) => r.trip_status === 'delayed' },
    { key: 'moving', label: 'On the road', match: (r) => ['departed', 'in_transit', 'arrived'].includes(r.trip_status) || (r.trip_status === 'scheduled' && Number(r.latest_sequence_order || 0) > 0) },
    { key: 'waiting', label: 'Waiting to depart', match: (r) => r.trip_status === 'scheduled' && !Number(r.latest_sequence_order || 0) },
    { key: 'finished', label: 'Finished', match: (r) => ['completed', 'cancelled'].includes(r.trip_status) },
];

export function createLiveModule(ctx) {
    let map = null;
    let routes = [];
    let rows = [];
    let routeFilter = '';
    let selectedId = null;
    let didFit = false;

    const listEl = document.getElementById('live-list');
    const detailEl = document.getElementById('live-detail');

    bindSegmented(document.getElementById('live-route-seg'), (value) => {
        routeFilter = value;
        didFit = false;
        render();
    });

    function ensureMap() {
        if (map) return;
        document.getElementById('live-legend-slot').innerHTML = legendHtml({ showSelected: false });
        bindLegend(document.querySelector('#ov-live .rt-map-wrap'), { collapsed: true });
        map = createCorridorMap(document.getElementById('live-map'), {
            onSelectBus: (id) => select(id, { pan: false }),
        });
    }

    async function load({ silent = false } = {}) {
        ensureMap();
        if (!silent) listEl.innerHTML = `<div class="p-3">${skeletonBlock(5)}</div>`;
        try {
            const [routeRes, feed] = await Promise.all([
                routes.length ? Promise.resolve({ data: routes }) : apiRequest('/public/routes'),
                fetchFeed(todayLocalDate()),
            ]);
            routes = routeRes.data || [];
            rows = feed;
        } catch (err) {
            listEl.innerHTML = errorState(err.message);
            throw err;
        }
        if (selectedId && !rows.some((r) => String(r.trip_id) === selectedId)) selectedId = null;
        // Leaflet needs a size recalculation once the section is visible.
        requestAnimationFrame(() => map.invalidate());
        render();
    }

    function visibleRows() {
        return rows.filter((r) => !routeFilter || r.route_code === routeFilter);
    }

    function render() {
        const vis = visibleRows();
        const route = routes.find((r) => r.route_code === (routeFilter || 'MATI-DAVAO')) || routes[0];
        if (route) map.setStops(route.stops, { fit: !didFit });
        didFit = true;
        map.setBuses(vis.filter((r) => r.trip_status !== 'cancelled'), { selected: selectedId });

        const counts = Object.fromEntries(GROUPS.map((g) => [g.key, vis.filter(g.match).length]));
        document.getElementById('live-summary').textContent = `${counts.moving} on the road · ${counts.delayed} delayed · ${counts.waiting} waiting`;

        if (!vis.length) {
            listEl.innerHTML = emptyState({ icon: 'bi-bus-front', title: 'No trips today', text: 'Trips scheduled for today will appear here.', compact: true });
            renderDetail();
            return;
        }
        listEl.innerHTML = GROUPS.map((g) => {
            const items = vis.filter(g.match).sort((a, b) => String(a.scheduled_departure).localeCompare(String(b.scheduled_departure)));
            if (!items.length) return '';
            return `<div class="rt-live-group">${g.label} · ${items.length}</div>${items.map(itemHtml).join('')}`;
        }).join('');

        listEl.querySelectorAll('[data-trip]').forEach((el) => {
            el.addEventListener('click', () => select(el.getAttribute('data-trip')));
            el.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(el.getAttribute('data-trip')); }
            });
        });
        renderDetail();
    }

    function itemHtml(r) {
        const tone = moveTone(r);
        const icoTone = tone === 'scheduled' ? '' : ` is-${tone}`;
        const health = reportingHealth(r);
        const late = ['overdue', 'stale'].includes(health.state);
        return `
            <div class="rt-live-item${String(r.trip_id) === selectedId ? ' is-selected' : ''}" data-trip="${escapeHtml(r.trip_id)}" tabindex="0" role="button" aria-pressed="${String(r.trip_id) === selectedId}">
                <span class="rt-live-ico${icoTone}"><i class="bi bi-bus-front-fill"></i></span>
                <div class="rt-live-body">
                    <div class="rt-live-line1">
                        <strong class="rt-ink">Bus ${escapeHtml(r.bus_number)}</strong>
                        ${r.plate_number ? renderPlate(r.plate_number) : ''}
                        ${renderStatusBadge(r.trip_status)}
                    </div>
                    <div class="rt-live-line2">${escapeHtml(routeShort(r))} · Dep ${escapeHtml(formatTime(r.scheduled_departure))}</div>
                    <div class="rt-live-line3"><i class="bi bi-geo-alt"></i>${escapeHtml(describeLastReport(r, formatTime))}</div>
                    ${late ? `<div class="rt-live-line3 text-warning"><i class="bi bi-exclamation-triangle text-warning"></i>${escapeHtml(health.label)}${health.detail ? ` · ${escapeHtml(health.detail)}` : ''}</div>` : ''}
                </div>
            </div>`;
    }

    function routeShort(r) {
        const [a, b] = String(r.route_name || '').split(' to ');
        return a && b ? `${a} → ${b}` : r.route_code;
    }

    function select(id, { pan = true } = {}) {
        selectedId = selectedId === id ? null : id;
        if (selectedId) map.selectBus(selectedId, { pan });
        render();
        if (selectedId && window.matchMedia('(max-width: 1199.98px)').matches) {
            detailEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
    }

    function renderDetail() {
        const r = rows.find((x) => String(x.trip_id) === selectedId);
        if (!r) {
            detailEl.hidden = true;
            detailEl.innerHTML = '';
            return;
        }
        const rep = lastReport(r);
        const next = nextCheckpoint(r);
        const arr = arrivalEstimate(r);
        const health = reportingHealth(r);
        const arrLabel = { actual: 'Arrived', estimate: 'Estimated arrival', planned: 'Planned arrival' }[arr.kind] || 'Arrival';
        detailEl.hidden = false;
        detailEl.innerHTML = `
            <div class="d-flex align-items-start justify-content-between gap-2 mb-2">
                <div>
                    <div class="d-flex align-items-center gap-2 flex-wrap">
                        <strong class="rt-ink">Bus ${escapeHtml(r.bus_number)}</strong>
                        ${r.plate_number ? renderPlate(r.plate_number) : ''}
                        ${renderBusTypeBadge(r.bus_type)}
                    </div>
                    <div class="rt-small rt-muted mt-1">${escapeHtml(routeShort(r))} · <span class="rt-code">${escapeHtml(r.trip_code)}</span></div>
                </div>
                <button class="btn btn-icon btn-sm" data-close-detail aria-label="Close details"><i class="bi bi-x-lg"></i></button>
            </div>
            <dl class="rt-dl mt-3">
                <dt>Status</dt><dd>${renderStatusBadge(r.trip_status)}</dd>
                <dt>Last report</dt><dd>${escapeHtml(describeLastReport(r, formatTime))}${rep.recordedAt && r.is_delayed_submission ? ' <span class="rt-tag is-warning">late entry</span>' : ''}</dd>
                <dt>Next checkpoint</dt><dd>${next ? `${escapeHtml(next.terminal_name)}${next.estimated_arrival ? ` · ~${escapeHtml(formatTime(next.estimated_arrival))}` : ' · <span class="rt-subtle">no estimate</span>'}` : '<span class="rt-subtle">—</span>'}</dd>
                <dt>Scheduled departure</dt><dd>${escapeHtml(formatTime(r.scheduled_departure))}</dd>
                <dt>${arrLabel}</dt><dd>${arr.time ? escapeHtml(formatTime(arr.time)) : '<span class="rt-subtle">Not available</span>'}</dd>
                <dt>Reporting</dt><dd><span class="rt-badge is-${health.tone}">${escapeHtml(health.label)}</span>${health.detail ? `<div class="rt-xs rt-muted mt-1">${escapeHtml(health.detail)}</div>` : ''}</dd>
            </dl>
            <div class="d-flex gap-2 mt-3">
                <button class="btn btn-primary btn-sm flex-fill" data-open-trip><i class="bi bi-list-check"></i>Trip details &amp; timeline</button>
            </div>`;
        detailEl.querySelector('[data-close-detail]').addEventListener('click', () => select(selectedId));
        detailEl.querySelector('[data-open-trip]').addEventListener('click', () => ctx.openTripDrawer(r.trip_id));
    }

    return { load };
}
