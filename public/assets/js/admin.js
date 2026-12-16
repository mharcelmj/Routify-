/**
 * Routify admin console: shell controller.
 * - Auth guard (admin only; timekeepers are redirected to their console)
 * - Sidebar / hash navigation, shared form modal & password change
 * - Overview and Live Operations sections
 * - Supabase Realtime (public_tracking_feed) → debounced refresh of live sections.
 *   Privileged data is always re-read through the authenticated PHP REST API.
 */

import {
    apiRequest,
    escapeHtml,
    fetchCurrentUser,
    formatDateLong,
    formatDateTime,
    formatErrorDetails,
    formatRelative,
    formatTime,
    logoutUser,
    renderStatusBadge,
    setCsrfToken,
    showToast,
    todayLocalDate,
} from './api.js';
import { subscribeToPublicTrackingFeed } from './realtime.js';
import { activityIcon, busIdentity, emptyState, fetchAll, initials, loadingState, stat, withBusy } from './ui.js';
import {
    createCorridorMap,
    describeLastReport,
    lastKnownPosition,
    liveTone,
    nextStopEta,
    renderProgressBar,
} from './corridor.js';
import { createOpsModule } from './admin-ops.js';
import { createFleetModule } from './admin-fleet.js';
import { createInsightsModule } from './admin-insights.js';

const SECTIONS = {
    overview: { group: 'Operations', title: 'Overview' },
    live: { group: 'Operations', title: 'Live Operations' },
    trips: { group: 'Operations', title: 'Dispatches & Trips' },
    tracking: { group: 'Operations', title: 'Tracking Monitor' },
    announcements: { group: 'Communication', title: 'Announcements' },
    buses: { group: 'Fleet & Network', title: 'Buses' },
    drivers: { group: 'Fleet & Network', title: 'Drivers' },
    terminals: { group: 'Fleet & Network', title: 'Terminals' },
    routes: { group: 'Fleet & Network', title: 'Routes & ETAs' },
    timekeepers: { group: 'Fleet & Network', title: 'Timekeepers' },
    reports: { group: 'Insights', title: 'Reports' },
    audit: { group: 'Insights', title: 'Audit Logs' },
};
const LIVE_SECTIONS = ['overview', 'live', 'trips', 'tracking'];

let currentUser = null;
let currentSection = null;
let adminModalEl = null;
let adminModal = null;
let realtimeDebounce = null;
let ops = null;

const live = {
    map: null,
    rows: [],
    adminTrips: new Map(),
    selected: null,
    direction: '',
    routes: [],
    loadedOnce: false,
};
let fleet = null;
let insights = null;

/* ==========================================================================
 * Shared context passed to section modules
 * ======================================================================== */
const ctx = {
    openModal(title, bodyHtml, { subtitle = '', size = 'lg' } = {}) {
        document.getElementById('admin-modal-title').textContent = title;
        document.getElementById('admin-modal-subtitle').textContent = subtitle;
        const dialog = adminModalEl.querySelector('.modal-dialog');
        dialog.classList.remove('modal-lg', 'modal-xl');
        if (size !== 'md') dialog.classList.add(`modal-${size}`);
        document.getElementById('admin-modal-body').innerHTML = bodyHtml;
        adminModal.show();
        return document.getElementById('admin-modal-body');
    },
    closeModal() { adminModal.hide(); },
    /**
     * Binds a modal form: prevents default, shows a busy state on the submit
     * button, and renders API validation errors inline (and as a toast).
     */
    bindForm(formId, handler) {
        const form = document.getElementById(formId);
        if (!form) return;
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (!form.checkValidity()) { form.classList.add('was-validated'); return; }
            const errBox = form.querySelector('[data-form-error]');
            if (errBox) { errBox.hidden = true; errBox.textContent = ''; }
            const btn = form.querySelector('[type=submit]');
            try {
                await withBusy(btn, () => handler(new FormData(form), form));
            } catch (err) {
                const msg = formatErrorDetails(err);
                if (errBox) { errBox.textContent = msg; errBox.hidden = false; } else { showToast(msg, 'danger'); }
            }
        });
    },
    /** Standard modal footer with inline error slot. */
    formFooter(submitLabel, { tone = 'primary', icon = '' } = {}) {
        return `
            <div class="rt-notice is-danger mt-3" data-form-error hidden></div>
            <div class="d-flex justify-content-end gap-2 mt-4">
                <button type="button" class="btn btn-light" data-bs-dismiss="modal">Cancel</button>
                <button type="submit" class="btn btn-${tone}">${icon ? `<i class="bi ${icon}"></i>` : ''}${escapeHtml(submitLabel)}</button>
            </div>`;
    },
    onMutated() {
        // Keep sidebar badge & overview alerts fresh after any write
        refreshNavBadges();
    },
    navigate(hash) { window.location.hash = hash; },
    get currentUser() { return currentUser; },
    get section() { return currentSection; },
};

/* ==========================================================================
 * Boot
 * ======================================================================== */
document.addEventListener('DOMContentLoaded', async () => {
    try {
        currentUser = await fetchCurrentUser();
    } catch {
        window.location.href = 'login.html';
        return;
    }
    if (currentUser.role === 'timekeeper') { window.location.href = 'timekeeper.html'; return; }
    if (currentUser.role !== 'admin') { window.location.href = 'login.html'; return; }

    adminModalEl = document.getElementById('adminModal');
    adminModal = new window.bootstrap.Modal(adminModalEl);

    document.getElementById('admin-user-label').textContent = currentUser.full_name;
    document.getElementById('user-avatar').textContent = initials(currentUser.full_name);
    document.getElementById('user-menu-header').textContent = `@${currentUser.username} · Administrator`;

    const today = todayLocalDate();
    document.getElementById('dash-date').value = today;
    document.getElementById('ops-date').value = today;

    ops = createOpsModule(ctx);
    fleet = createFleetModule(ctx);
    insights = createInsightsModule(ctx);
    ctx.ops = ops;

    bindShell();
    window.addEventListener('hashchange', () => routeFromHash());
    await routeFromHash();
    refreshNavBadges();

    await subscribeToPublicTrackingFeed({
        onChange: () => {
            clearTimeout(realtimeDebounce);
            realtimeDebounce = setTimeout(() => {
                if (LIVE_SECTIONS.includes(currentSection)) loadSection(currentSection, { silent: true });
                refreshNavBadges();
            }, 600);
        },
    });
});

function bindShell() {
    document.getElementById('btn-admin-logout').addEventListener('click', () => logoutUser());
    document.getElementById('btn-admin-pw').addEventListener('click', () => openChangePasswordModal());

    const sidebar = document.getElementById('sidebar');
    const backdrop = document.getElementById('sidebar-backdrop');
    const app = document.getElementById('app');
    const closeSidebar = () => app.classList.remove('sidebar-open');
    document.getElementById('btn-sidebar').addEventListener('click', () => app.classList.add('sidebar-open'));
    backdrop.addEventListener('click', closeSidebar);
    sidebar.querySelectorAll('.rt-nav-link').forEach((a) => a.addEventListener('click', closeSidebar));
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSidebar(); });

    document.getElementById('btn-dash-refresh').addEventListener('click', (e) => withBusy(e.currentTarget, () => loadOverview()));
    document.getElementById('dash-date').addEventListener('change', () => loadOverview());

    ops.bind();
    fleet.bind();
    insights.bind();
}

async function routeFromHash() {
    const raw = (window.location.hash || '#overview').slice(1);
    const [section, sub] = raw.split('/');
    await loadSection(SECTIONS[section] ? section : 'overview', { sub });
}

async function loadSection(section, { silent = false, sub = null } = {}) {
    const changed = section !== currentSection;
    currentSection = section;

    if (changed) {
        // Close overlays that belong to the previous section (e.g. after browser back/forward)
        adminModal?.hide();
        window.bootstrap.Offcanvas.getInstance(document.getElementById('tripDrawer'))?.hide();
        document.querySelectorAll('.admin-section').forEach((el) => { el.hidden = el.id !== `sec-${section}`; });
        document.querySelectorAll('.rt-nav-link[data-section]').forEach((a) => {
            const on = a.dataset.section === section;
            a.classList.toggle('active', on);
            if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
        });
        const meta = SECTIONS[section];
        document.getElementById('topbar-breadcrumb').innerHTML = `<li>Routify</li><li>${escapeHtml(meta.group)}</li>`;
        document.getElementById('topbar-heading').textContent = meta.title;
        document.title = `${meta.title} · Routify Operations`;
        document.getElementById('content').scrollTop = 0;
        window.scrollTo(0, 0);
    }

    try {
        switch (section) {
            case 'overview': await loadOverview({ silent }); break;
            case 'live': await loadLive({ silent }); break;
            case 'trips': await ops.loadTrips({ silent }); break;
            case 'tracking': await ops.loadTracking({ silent, sub }); break;
            case 'announcements': await ops.loadAnnouncements(); break;
            case 'buses': await fleet.loadBuses(); break;
            case 'drivers': await fleet.loadDrivers(); break;
            case 'terminals': await fleet.loadTerminals(); break;
            case 'routes': await fleet.loadRoutes(); break;
            case 'timekeepers': await fleet.loadTimekeepers(); break;
            case 'reports': await insights.loadReports(); break;
            case 'audit': await insights.loadAudit(); break;
            default: break;
        }
    } catch (err) {
        if (!silent) showToast(formatErrorDetails(err), 'danger');
    }
}

async function refreshNavBadges() {
    try {
        const res = await apiRequest(`/admin/dashboard?operating_date=${encodeURIComponent(todayLocalDate())}`);
        const a = res.data.alerts;
        const n = (a.pending_correction_requests || 0) + (a.active_delay_reports || 0);
        const el = document.getElementById('nav-badge-tracking');
        el.textContent = n > 0 ? String(n) : '';
        el.title = n > 0 ? `${a.pending_correction_requests} correction request(s), ${a.active_delay_reports} active delay report(s)` : '';
    } catch { /* non-critical */ }
}

/* ==========================================================================
 * Overview
 * ======================================================================== */
const LIFECYCLE = [
    { key: 'scheduled', label: 'Scheduled', fill: 'fill-scheduled', help: 'Not yet departed from origin' },
    { key: 'moving', label: 'On the road', fill: 'fill-active', help: 'Departed or in transit', sum: ['departed', 'in_transit'] },
    { key: 'arrived', label: 'At a terminal', fill: 'fill-arrived', help: 'Arrived at an intermediate checkpoint' },
    { key: 'delayed', label: 'Delayed', fill: 'fill-delayed', help: 'Has an active delay report' },
    { key: 'completed', label: 'Completed', fill: 'fill-completed', help: 'Arrived at final destination' },
    { key: 'cancelled', label: 'Cancelled', fill: 'fill-cancelled', help: 'Cancelled by an administrator' },
];

async function loadOverview({ silent = false } = {}) {
    const date = document.getElementById('dash-date').value || todayLocalDate();
    const isToday = date === todayLocalDate();
    document.getElementById('ov-desc').textContent = isToday
        ? `Today's service across the Mati–Davao corridor · ${formatDateLong(date)}`
        : `Service on ${formatDateLong(date)}`;

    if (!silent) document.getElementById('ov-kpis').innerHTML = loadingState('Loading overview…');

    const [dashRes, termRes, coverageRes, logsRes, routesRes] = await Promise.all([
        apiRequest(`/admin/dashboard?operating_date=${encodeURIComponent(date)}`),
        apiRequest('/admin/terminals?per_page=100'),
        apiRequest(`/admin/reports/terminals?operating_date=${encodeURIComponent(date)}`).catch(() => null),
        apiRequest('/admin/activity-logs?per_page=60').catch(() => null),
        live.routes.length ? Promise.resolve({ data: live.routes }) : apiRequest('/public/routes').catch(() => ({ data: [] })),
    ]);
    if (!live.routes.length) live.routes = routesRes.data || [];
    const d = dashRes.data;
    const f = d.fleet_and_network;
    const t = d.trips_by_status;
    const a = d.alerts;
    const moving = (t.departed || 0) + (t.in_transit || 0) + (t.arrived || 0);

    document.getElementById('ov-kpis').innerHTML = [
        stat({ label: 'Active buses', value: f.active_buses, sub: `/ ${f.total_buses}`, icon: 'bi-bus-front', meta: f.maintenance_buses ? `${f.maintenance_buses} in maintenance` : 'Fleet available' }),
        stat({ label: 'Trips scheduled', value: t.total, icon: 'bi-calendar2-week', meta: `${d.dispatches?.total ?? 0} bus dispatch${d.dispatches?.total === 1 ? '' : 'es'}` }),
        stat({ label: 'On the road', value: moving, icon: 'bi-broadcast', tone: 'success', meta: `${t.scheduled || 0} waiting to depart` }),
        stat({ label: 'Delayed', value: t.delayed || 0, icon: 'bi-exclamation-triangle', tone: t.delayed ? 'warning' : '', meta: `${a.active_delay_reports} active delay report${a.active_delay_reports === 1 ? '' : 's'}` }),
        stat({ label: 'Completed', value: t.completed || 0, icon: 'bi-check2-circle', tone: 'success', meta: t.cancelled ? `${t.cancelled} cancelled` : 'No cancellations' }),
        stat({ label: 'Terminal coverage', value: f.assigned_terminals, sub: `/ ${f.active_terminals}`, icon: 'bi-geo-alt', tone: f.unassigned_terminals ? 'warning' : 'success', meta: f.unassigned_terminals ? `${f.unassigned_terminals} without a timekeeper` : 'All terminals staffed' }),
    ].join('');

    renderLifecycle(t);
    renderAlerts(f, a, t);
    const corridor = live.routes.find((r) => r.route_code === 'MATI-DAVAO') || live.routes[0];
    const order = new Map((corridor?.stops || []).map((s, i) => [s.code, i]));
    const terminals = (termRes.data || []).slice().sort((x, y) => (order.get(x.code) ?? 99) - (order.get(y.code) ?? 99));
    renderCoverage(terminals, coverageRes?.data?.terminals || [], isToday);
    // Operational activity only: sign-in/out events stay in the full audit log
    const operational = (logsRes?.data || d.recent_activity || []).filter((l) => !String(l.action).startsWith('auth.'));
    renderActivity(operational);
}

function renderLifecycle(t) {
    const total = t.total || 0;
    const parts = LIFECYCLE.map((s) => ({ ...s, value: s.sum ? s.sum.reduce((n, k) => n + (t[k] || 0), 0) : (t[s.key] || 0) }));
    document.getElementById('ov-life-sub').textContent = total
        ? `${total} trip${total === 1 ? '' : 's'} on this operating date`
        : 'No trips on this operating date';

    if (!total) {
        document.getElementById('ov-lifecycle').innerHTML = emptyState({
            icon: 'bi-calendar2-x', title: 'No trips scheduled', compact: true,
            text: 'Schedule trips in Dispatches & Trips to see their progress here.',
            action: '<a href="#trips" class="btn btn-primary btn-sm"><i class="bi bi-plus-lg"></i>Schedule a trip</a>',
        });
        return;
    }

    document.getElementById('ov-lifecycle').innerHTML = `
        <div class="rt-dist mb-3" role="img" aria-label="${escapeHtml(parts.map((p) => `${p.label}: ${p.value}`).join(', '))}">
            ${parts.filter((p) => p.value > 0).map((p) => `<span class="${p.fill}" style="flex-grow:${p.value}" title="${escapeHtml(`${p.label}: ${p.value}`)}"></span>`).join('')}
        </div>
        <ul class="rt-legend-list">
            ${parts.map((p) => `
                <li title="${escapeHtml(p.help)}">
                    <span class="rt-legend-swatch ${p.fill}"></span>
                    <span>${escapeHtml(p.label)} <span class="text-muted small d-none d-sm-inline">· ${escapeHtml(p.help)}</span></span>
                    <span class="rt-legend-value">${p.value}</span>
                    <span class="rt-legend-pct">${Math.round((p.value / total) * 100)}%</span>
                </li>`).join('')}
        </ul>`;
}

function renderAlerts(f, a, t) {
    const items = [];
    if (a.active_delay_reports) items.push({ tone: 'warning', icon: 'bi-hourglass-split', title: `${a.active_delay_reports} active delay report${a.active_delay_reports === 1 ? '' : 's'}`, text: 'Resolve once the bus is moving normally again.', href: '#tracking/delays' });
    if (a.pending_correction_requests) items.push({ tone: 'info', icon: 'bi-pencil-square', title: `${a.pending_correction_requests} correction request${a.pending_correction_requests === 1 ? '' : 's'} to review`, text: 'Timekeepers asked to change a recorded checkpoint time.', href: '#tracking/corrections' });
    if (f.unassigned_terminals) items.push({ tone: 'warning', icon: 'bi-geo-alt', title: `${f.unassigned_terminals} terminal${f.unassigned_terminals === 1 ? '' : 's'} without a timekeeper`, text: 'Buses passing these checkpoints will not be recorded.', href: '#terminals' });
    if (a.delayed_submissions_today) items.push({ tone: 'info', icon: 'bi-clock-history', title: `${a.delayed_submissions_today} late checkpoint entr${a.delayed_submissions_today === 1 ? 'y' : 'ies'} today`, text: 'Logged after the fact with a reason.', href: '#tracking/late' });
    if (t.cancelled) items.push({ tone: 'danger', icon: 'bi-x-circle', title: `${t.cancelled} trip${t.cancelled === 1 ? '' : 's'} cancelled`, text: 'Consider publishing a service advisory for passengers.', href: '#announcements' });
    if (f.maintenance_buses) items.push({ tone: 'info', icon: 'bi-wrench', title: `${f.maintenance_buses} bus${f.maintenance_buses === 1 ? '' : 'es'} in maintenance`, text: 'Not available for dispatch.', href: '#buses' });

    document.getElementById('ov-alerts').innerHTML = items.length
        ? items.map((i) => `
            <li class="rt-alert-item">
                <span class="rt-alert-icon is-${i.tone}"><i class="bi ${i.icon}"></i></span>
                <div class="flex-grow-1 rt-min-0">
                    <div class="rt-alert-title">${escapeHtml(i.title)}</div>
                    <div class="rt-alert-text">${escapeHtml(i.text)}</div>
                </div>
                <a href="${i.href}" class="btn btn-ghost btn-sm btn-icon" aria-label="Open"><i class="bi bi-chevron-right"></i></a>
            </li>`).join('')
        : `<li>${emptyState({ icon: 'bi-check2-circle', title: 'All clear', text: 'No delays, corrections or coverage gaps need attention.', compact: true })}</li>`;
}

function renderCoverage(terminals, activity, isToday) {
    const byId = new Map(activity.map((r) => [r.terminal_id, r]));
    const active = terminals.filter((t) => t.is_active);
    const staffed = active.filter((t) => t.assigned_timekeeper).length;
    document.getElementById('ov-cov-sub').textContent = `${staffed} of ${active.length} active terminals have a timekeeper${isToday ? ' · checkpoint logs recorded today' : ' · checkpoint logs on this date'}`;

    if (!terminals.length) {
        document.getElementById('ov-coverage').innerHTML = emptyState({ icon: 'bi-geo-alt', title: 'No terminals yet', compact: true });
        return;
    }
    document.getElementById('ov-coverage').innerHTML = `<div class="rt-coverage">${terminals.map((t) => {
        const act = byId.get(t.id);
        const logs = act ? (act.arrivals_logged || 0) + (act.departures_logged || 0) : 0;
        const cls = !t.is_active ? 'is-off' : (t.assigned_timekeeper ? '' : 'is-gap');
        const dot = !t.is_active ? '' : (t.assigned_timekeeper ? 'is-success' : 'is-warning');
        return `
            <div class="rt-coverage-item ${cls}" title="${escapeHtml(t.location || t.name)}">
                <span class="name"><span class="rt-dot ${dot}"></span>${escapeHtml(t.name)}</span>
                <span class="meta">${!t.is_active ? 'Inactive' : (t.assigned_timekeeper ? escapeHtml(t.assigned_timekeeper.full_name) : 'No timekeeper')}</span>
                <span class="meta">${logs} log${logs === 1 ? '' : 's'}${act?.active_delays ? ` · <span class="text-warning fw-semibold">${act.active_delays} delay</span>` : ''}</span>
            </div>`;
    }).join('')}</div>`;
}

function renderActivity(logs) {
    document.getElementById('ov-activity').innerHTML = logs.length === 0
        ? `<li class="d-block">${emptyState({ icon: 'bi-clock-history', title: 'No activity yet', compact: true })}</li>`
        : logs.slice(0, 12).map((l) => `
            <li>
                <span class="act-icon"><i class="bi ${activityIcon(l.action)}"></i></span>
                <div class="rt-min-0">
                    <div class="small fw-semibold text-truncate">${escapeHtml(l.summary)}</div>
                    <div class="small text-muted">${l.actor ? escapeHtml(l.actor.full_name) : 'System'} · <code>${escapeHtml(l.action)}</code></div>
                </div>
                <span class="act-time" title="${escapeHtml(formatDateTime(l.created_at))}">${escapeHtml(formatRelative(l.created_at))}</span>
            </li>`).join('');
}

/* ==========================================================================
 * Live Operations
 * ======================================================================== */

function ensureLiveMap() {
    if (live.map) return;
    live.map = createCorridorMap(document.getElementById('live-map'), {
        onBusClick: (tripId) => selectLiveTrip(tripId, { fromMap: true }),
        showLegend: true,
        legendPosition: 'bottom-left',
        legendCollapsed: window.matchMedia('(max-width: 991.98px)').matches,
        interactiveScroll: false,
    });
}

async function loadLive({ silent = false } = {}) {
    ensureLiveMap();
    const list = document.getElementById('live-list');
    if (!live.loadedOnce) list.innerHTML = loadingState('Loading today’s trips…');
    const date = todayLocalDate();

    const [routesRes, feed, adminTrips] = await Promise.all([
        live.routes.length ? Promise.resolve({ data: live.routes }) : apiRequest('/public/routes'),
        fetchAll(`/public/trips?operating_date=${encodeURIComponent(date)}`),
        fetchAll(`/admin/trips?operating_date=${encodeURIComponent(date)}`),
    ]);
    live.routes = routesRes.data || [];
    live.rows = feed;
    live.adminTrips = new Map(adminTrips.map((t) => [t.id, t]));
    live.loadedOnce = true;

    if (!document.getElementById('live-route-filter').childElementCount) renderLiveFilter();
    const corridor = live.routes.find((r) => r.route_code === 'MATI-DAVAO') || live.routes[0];
    if (corridor) live.map.setCorridor(corridor.stops);
    // Map needs a size recalculation when its section first becomes visible
    requestAnimationFrame(() => { live.map.invalidate(); if (!silent) live.map.fit?.(); });

    renderLive();
}

function renderLiveFilter() {
    const el = document.getElementById('live-route-filter');
    const opts = [{ code: '', label: 'All' }, ...live.routes.map((r) => ({ code: r.route_code, label: `${r.origin_terminal} → ${r.destination_terminal}` }))];
    el.innerHTML = opts.map((o) => `<button type="button" data-route="${escapeHtml(o.code)}" class="${o.code === live.direction ? 'active' : ''}">${escapeHtml(o.label)}</button>`).join('');
    el.addEventListener('click', (e) => {
        const b = e.target.closest('[data-route]');
        if (!b) return;
        live.direction = b.dataset.route;
        el.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
        renderLive();
    });
}

function liveGroup(row) {
    const tone = liveTone(row);
    if (tone === 'delayed') return 0;
    if (tone === 'active') return 1;
    if (tone === 'scheduled') return 2;
    return 3;
}

function renderLive() {
    const rows = live.rows
        .filter((r) => !live.direction || r.route_code === live.direction)
        .sort((x, y) => liveGroup(x) - liveGroup(y) || String(x.scheduled_departure).localeCompare(String(y.scheduled_departure)));

    live.map.setTrips(rows.filter((r) => r.trip_status !== 'cancelled' && r.trip_status !== 'completed'));
    live.map.select(live.selected);

    const onRoad = rows.filter((r) => ['active', 'delayed'].includes(liveTone(r))).length;
    document.getElementById('live-count').textContent = `${onRoad} moving · ${rows.length} today`;

    const list = document.getElementById('live-list');
    if (!rows.length) {
        list.innerHTML = emptyState({ icon: 'bi-bus-front', title: 'No trips today', text: 'Trips scheduled for today will appear here with their last reported checkpoint.', compact: true });
        document.getElementById('live-detail').hidden = true;
        return;
    }

    const groups = [['Delayed', 0], ['On the road', 1], ['Waiting to depart', 2], ['Finished or cancelled', 3]];
    list.innerHTML = groups.map(([label, g]) => {
        const items = rows.filter((r) => liveGroup(r) === g);
        if (!items.length) return '';
        return `<div class="rt-live-group">${escapeHtml(label)} · ${items.length}</div>${items.map(liveItem).join('')}`;
    }).join('');

    list.querySelectorAll('[data-live-trip]').forEach((b) => b.addEventListener('click', () => selectLiveTrip(b.dataset.liveTrip)));

    if (live.selected && rows.some((r) => r.trip_id === live.selected)) renderLiveDetail();
    else { live.selected = null; document.getElementById('live-detail').hidden = true; }
}

function liveItem(r) {
    const adm = live.adminTrips.get(r.trip_id);
    const tone = liveTone(r);
    const lastTime = r.latest_event_time;
    return `
        <button type="button" class="rt-live-item ${live.selected === r.trip_id ? 'is-selected' : ''}" data-live-trip="${escapeHtml(r.trip_id)}">
            <span class="rt-bus-glyph-lg bg-glyph-${tone}"><i class="bi bi-bus-front-fill"></i></span>
            <span class="rt-min-0">
                <span class="d-flex align-items-center gap-2 flex-wrap">
                    <strong>Bus ${escapeHtml(r.bus_number)}</strong>
                    ${adm?.bus?.plate_number || r.plate_number ? `<span class="rt-plate">${escapeHtml(adm?.bus?.plate_number || r.plate_number)}</span>` : ''}
                </span>
                <span class="d-block small text-muted text-truncate">${escapeHtml(r.route_name)} · ${escapeHtml(formatTime(r.scheduled_departure))}</span>
            </span>
            <span>${renderStatusBadge(r.trip_status)}</span>
            <span class="small text-muted text-truncate" style="grid-column: 2 / -1">
                <i class="bi bi-geo-alt me-1"></i>${escapeHtml(describeLastReport(r))}${lastTime ? ` · ${escapeHtml(formatRelative(lastTime))}` : ''}
            </span>
        </button>`;
}

function selectLiveTrip(tripId, { fromMap = false } = {}) {
    live.selected = tripId;
    live.map.select(tripId);
    if (!fromMap) live.map.focusTrip(tripId);
    document.querySelectorAll('[data-live-trip]').forEach((b) => b.classList.toggle('is-selected', b.dataset.liveTrip === tripId));
    const item = document.querySelector(`[data-live-trip="${CSS.escape(tripId)}"]`);
    if (item && fromMap) item.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    renderLiveDetail();
}

function renderLiveDetail() {
    const r = live.rows.find((x) => x.trip_id === live.selected);
    const box = document.getElementById('live-detail');
    if (!r) { box.hidden = true; return; }
    const adm = live.adminTrips.get(r.trip_id);
    const pos = lastKnownPosition(r);
    const next = nextStopEta(r);

    let nextText = '—';
    if (r.trip_status === 'cancelled') nextText = 'Trip cancelled';
    else if (pos.kind === 'finished') nextText = 'Journey complete';
    else if (next) nextText = `${next.stop.terminal_name} · ${next.eta ? `ETA ${formatTime(next.eta)}` : 'ETA not configured'}`;

    box.hidden = false;
    box.innerHTML = `
        <div class="d-flex justify-content-between align-items-start gap-2 mb-2">
            <div class="rt-min-0">
                <div class="fw-bold">${busIdentity(r.bus_number, adm?.bus?.plate_number || r.plate_number, { busType: r.bus_type })}</div>
                <div class="small text-muted mt-1">${escapeHtml(r.trip_code)} · ${escapeHtml(r.route_name)}</div>
            </div>
            <button class="btn btn-ghost btn-icon btn-sm" id="live-detail-close" aria-label="Close details"><i class="bi bi-x-lg"></i></button>
        </div>
        <div class="mb-3">${renderProgressBar(r)}</div>
        <dl class="rt-kv mb-3">
            <dt>Status</dt><dd>${renderStatusBadge(r.trip_status)}</dd>
            <dt>Last report</dt><dd>${escapeHtml(describeLastReport(r))}${r.latest_event_time ? `<div class="small text-muted">${escapeHtml(formatRelative(r.latest_event_time))}${r.is_delayed_submission ? ' · logged late' : ''}</div>` : ''}</dd>
            <dt>Next checkpoint</dt><dd>${escapeHtml(nextText)}</dd>
            <dt>Driver</dt><dd>${adm?.primary_driver ? escapeHtml(adm.primary_driver.full_name) : '<span class="text-muted">Not assigned</span>'}</dd>
            <dt>Departure</dt><dd>${escapeHtml(formatTime(r.scheduled_departure))} scheduled${adm?.actual_departure ? ` · left ${escapeHtml(formatTime(adm.actual_departure))}` : ''}</dd>
            <dt>Arrival</dt><dd>${adm?.actual_arrival ? `Arrived ${escapeHtml(formatTime(adm.actual_arrival))}` : (r.expected_arrival ? `Expected ${escapeHtml(formatTime(r.expected_arrival))}` : '<span class="text-muted">No ETA configured</span>')}</dd>
        </dl>
        <button class="btn btn-light btn-sm w-100" id="live-open-trip"><i class="bi bi-list-check"></i>Open trip record &amp; checkpoint log</button>`;
    document.getElementById('live-detail-close').addEventListener('click', () => {
        live.selected = null;
        live.map.select(null);
        document.querySelectorAll('[data-live-trip]').forEach((b) => b.classList.remove('is-selected'));
        box.hidden = true;
    });
    document.getElementById('live-open-trip').addEventListener('click', () => ops.openTripDrawer(r.trip_id));
}

/* ==========================================================================
 * Change own password
 * ======================================================================== */
function openChangePasswordModal() {
    ctx.openModal('Change password', `
        <form id="form-admin-pw" novalidate>
            <div class="mb-3">
                <label class="form-label" for="pw-current">Current password</label>
                <input type="password" id="pw-current" name="current_password" class="form-control" autocomplete="current-password" required>
            </div>
            <div class="mb-3">
                <label class="form-label" for="pw-new">New password</label>
                <input type="password" id="pw-new" name="new_password" class="form-control" minlength="8" autocomplete="new-password" required>
                <div class="form-text">At least 8 characters.</div>
            </div>
            <div class="mb-1">
                <label class="form-label" for="pw-confirm">Confirm new password</label>
                <input type="password" id="pw-confirm" name="confirm_password" class="form-control" minlength="8" autocomplete="new-password" required>
            </div>
            ${ctx.formFooter('Update password')}
        </form>`, { size: 'md', subtitle: `Signed in as @${currentUser.username}` });

    ctx.bindForm('form-admin-pw', async (fd) => {
        if (fd.get('new_password') !== fd.get('confirm_password')) throw new Error('The new passwords do not match.');
        const res = await apiRequest('/auth/change-password', {
            method: 'POST',
            body: {
                current_password: fd.get('current_password'),
                new_password: fd.get('new_password'),
                confirm_password: fd.get('confirm_password'),
            },
        });
        if (res?.data?.csrf_token) setCsrfToken(res.data.csrf_token);
        ctx.closeModal();
        showToast('Password updated.');
    });
}

