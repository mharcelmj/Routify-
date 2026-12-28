/**
 * Routify admin console: shell controller.
 * - Auth guard (admin only; timekeepers are sent to their console)
 * - Hash navigation, breadcrumbs, mobile sidebar, account menu
 * - Shared modal helpers handed to each section module
 * - Supabase Realtime (public_tracking_feed) + a once-a-minute auto-refresh
 *   reloads of the live sections through the authenticated REST API.
 */

import {
    apiRequest,
    escapeHtml,
    fetchCurrentUser,
    formatErrorDetails,
    initials,
    logoutUser,
    setCsrfToken,
    showToast,
    todayLocalDate,
} from './api.js';
import { subscribeToPublicTrackingFeed } from './realtime.js';
import { activateTab, bindTabs, withBusy } from './ui.js';
import { createOverviewModule } from './admin-overview.js';
import { createLiveModule } from './admin-live.js';
import { createAdminOpsModule } from './admin-ops.js';
import { createMonitorModule } from './admin-monitor.js';
import { createAnnouncementsModule } from './admin-announcements.js';
import { createFleetModule } from './admin-fleet.js';
import { createInsightsModule } from './admin-insights.js';
import { createTimetableModule } from './admin-timetable.js';

const SECTIONS = {
    overview: 'Overview',
    dispatches: 'Trips',
    monitor: 'Tracking Monitor',
    announcements: 'Announcements',
    buses: 'Buses & Drivers',
    terminals: 'Terminals & Timekeepers',
    routes: 'Routes & ETAs',
    reports: 'Reports',
    audit: 'Audit Logs',
};
/** Sections whose data changes with checkpoint events. */
const LIVE_SECTIONS = ['overview', 'dispatches', 'monitor'];
const AUTO_REFRESH_MS = 60_000;

let currentUser = null;
let currentSection = null;
let modalEl = null;
let modal = null;
let modules = {};
let realtimeDebounce = null;

window.addEventListener('pageshow', (event) => {
    if (event.persisted) {
        window.location.reload();
    }
});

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

    modalEl = document.getElementById('adminModal');
    modal = new window.bootstrap.Modal(modalEl);
    renderUser();

    const ctx = {
        user: currentUser,
        openModal,
        closeModal: () => modal.hide(),
        go: (section) => { window.location.hash = section; },
        isActive: (section) => currentSection === section,
        onDataMutated: () => refreshNavBadges(),
        refreshNavBadges,
        openTripDrawer: (id) => modules.ops.openTripDrawer(id),
        reloadSection: () => loadSection(currentSection, { silent: true }),
    };

    const overview = createOverviewModule(ctx);
    const live = createLiveModule(ctx);
    const ops = createAdminOpsModule(ctx);
    const monitor = createMonitorModule(ctx);
    const ann = createAnnouncementsModule(ctx);
    const fleet = createFleetModule(ctx);
    const insights = createInsightsModule(ctx);
    const timetable = createTimetableModule(ctx);
    modules = { overview, live, ops, monitor, ann, fleet, insights, timetable };

    bindShell();
    window.addEventListener('hashchange', () => loadSection(sectionFromHash()));
    await loadSection(sectionFromHash());
    refreshNavBadges();

    // Realtime listens on public_tracking_feed; privileged data is re-read via the REST API.
    await subscribeToPublicTrackingFeed({
        onChange: () => {
            clearTimeout(realtimeDebounce);
            realtimeDebounce = setTimeout(() => {
                if (LIVE_SECTIONS.includes(currentSection)) loadSection(currentSection, { silent: true });
                refreshNavBadges();
            }, 600);
        },
    });

    setInterval(() => {
        if (document.hidden) return;
        if (LIVE_SECTIONS.includes(currentSection)) loadSection(currentSection, { silent: true });
        refreshNavBadges();
    }, AUTO_REFRESH_MS);
});

/** Old links to pages that were merged into others. */
const MOVED = { live: 'overview', drivers: 'buses/drivers', timekeepers: 'terminals/timekeepers' };

function sectionFromHash() {
    const cleanHash = window.location.hash.replace(/^#/, '');
    const [raw, sub] = cleanHash.split('/');
    if (MOVED[raw]) {
        history.replaceState(null, '', `#${MOVED[raw]}`);
        return sectionFromHash();
    }
    if (!raw) {
        return currentSection || 'overview';
    }
    if (!SECTIONS[raw]) {
        // Snap tampered/unknown URL hash right back to the current valid section
        const safeSection = currentSection || 'overview';
        history.replaceState(null, '', `#${safeSection}`);
        return safeSection;
    }
    const allowedSub = {
        buses: ['buses', 'drivers'],
        terminals: ['terminals', 'timekeepers'],
    };
    if (sub && (!allowedSub[raw] || !allowedSub[raw].includes(sub))) {
        history.replaceState(null, '', `#${raw}`);
    }
    return raw;
}

function renderUser() {
    document.getElementById('user-avatar').textContent = initials(currentUser.full_name);
    document.getElementById('user-name').textContent = currentUser.full_name;
    document.getElementById('user-handle').textContent = `@${currentUser.username}`;
}

function openModal(title, bodyHtml, { subtitle = '', size = '' } = {}) {
    document.getElementById('admin-modal-title').textContent = title;
    document.getElementById('admin-modal-subtitle').textContent = subtitle;
    document.getElementById('admin-modal-dialog').className = `modal-dialog modal-dialog-centered modal-dialog-scrollable${size ? ` modal-${size}` : ''}`;
    document.getElementById('admin-modal-body').innerHTML = bodyHtml;
    modal.show();
    // Any element marked data-bs-dismiss inside the body already closes the modal.
    return document.getElementById('admin-modal-body');
}

function bindShell() {
    const shell = document.getElementById('rt-shell');
    document.getElementById('btn-nav-toggle').addEventListener('click', () => shell.classList.toggle('is-nav-open'));
    document.querySelectorAll('[data-close-nav]').forEach((el) => el.addEventListener('click', () => shell.classList.remove('is-nav-open')));
    document.querySelectorAll('.rt-sidebar .rt-nav-link[data-section]').forEach((a) => {
        a.addEventListener('click', () => shell.classList.remove('is-nav-open'));
    });

    document.getElementById('btn-admin-logout').addEventListener('click', () => logoutUser());
    document.getElementById('btn-admin-pw').addEventListener('click', () => openChangePasswordModal());

    // Pages that hold two lists (Buses & Drivers, Terminals & Timekeepers).
    document.querySelectorAll('.rt-tabs[data-page-tabs]').forEach((tabs) => {
        bindTabs(tabs, (paneId) => {
            showPageTab(tabs, paneId);
            const section = tabs.closest('.rt-section').id.replace('sec-', '');
            history.replaceState(null, '', `#${section}/${paneId.replace('-table', '')}`);
        });
    });
}

/** Shows a page tab and the "Add …" button that belongs to it. */
function showPageTab(tabs, paneId) {
    activateTab(tabs, paneId);
    tabs.closest('.rt-section').querySelectorAll('[data-show-on]').forEach((b) => {
        b.hidden = b.getAttribute('data-show-on') !== paneId;
    });
}

function openPageTabFromHash(section) {
    const tabs = document.querySelector(`#sec-${section} .rt-tabs[data-page-tabs]`);
    if (!tabs) return;
    const sub = window.location.hash.replace('#', '').split('/')[1];
    const btn = (sub && tabs.querySelector(`button[data-tab="${sub}-table"]`)) || tabs.querySelector('button[data-tab]');
    showPageTab(tabs, btn.getAttribute('data-tab'));
}


async function loadSection(section, { silent = false } = {}) {
    const changed = section !== currentSection;
    currentSection = section;

    if (changed) {
        document.querySelectorAll('.rt-section').forEach((el) => el.classList.toggle('is-active', el.id === `sec-${section}`));
        document.querySelectorAll('.rt-sidebar .rt-nav-link[data-section]').forEach((a) => {
            const on = a.getAttribute('data-section') === section;
            a.classList.toggle('active', on);
            if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
        });
        const sec = document.getElementById(`sec-${section}`);
        document.getElementById('crumb-trail').innerHTML = `<span>Admin</span><span>${sec?.getAttribute('data-trail') || ''}</span>`;
        document.getElementById('crumb-title').textContent = SECTIONS[section];
        document.title = `${SECTIONS[section]} · Routify admin`;
        window.scrollTo({ top: 0 });
    }
    if (!silent) openPageTabFromHash(section);

    const opts = { silent: silent && !changed };
    try {
        switch (section) {
            case 'overview': await Promise.all([modules.overview.load(opts), modules.live.load(opts)]); break;
            case 'dispatches': await Promise.all([modules.ops.load(opts), modules.timetable.load(opts)]); break;
            case 'monitor': await modules.monitor.load(opts); break;
            case 'announcements': await modules.ann.load(opts); break;
            case 'buses': await Promise.all([modules.fleet.loadBuses(opts), modules.fleet.loadDrivers(opts)]); break;
            case 'terminals': await Promise.all([modules.fleet.loadTerminals(opts), modules.fleet.loadTimekeepers(opts)]); break;
            case 'routes': await modules.fleet.loadRoutes(opts); break;
            case 'reports': await modules.insights.loadReports(opts); break;
            case 'audit': await modules.insights.loadAudit(opts); break;
            default: break;
        }
    } catch (err) {
        if (!silent) showToast(formatErrorDetails(err), 'danger');
    }
}

/** Sidebar badge: items in the Tracking Monitor that need an administrator. */
async function refreshNavBadges() {
    try {
        const res = await apiRequest(`/admin/dashboard?operating_date=${todayLocalDate()}`);
        const a = res.data?.alerts || {};
        const n = Number(a.pending_correction_requests || 0) + Number(a.active_delay_reports || 0);
        const el = document.getElementById('nav-count-monitor');
        el.hidden = n === 0;
        el.textContent = String(n);
        el.title = `${a.pending_correction_requests || 0} pending corrections, ${a.active_delay_reports || 0} active delays`;

        const pendingTk = Number(a.pending_timekeeper_approvals || 0);
        const tkNavEl = document.getElementById('nav-count-terminals');
        if (tkNavEl) {
            tkNavEl.hidden = pendingTk === 0;
            tkNavEl.textContent = String(pendingTk);
            tkNavEl.title = `${pendingTk} pending timekeeper ${pendingTk === 1 ? 'registration' : 'registrations'}`;
        }
        const tkTabEl = document.getElementById('tk-pending-badge');
        if (tkTabEl) {
            tkTabEl.hidden = pendingTk === 0;
            tkTabEl.textContent = String(pendingTk);
        }
    } catch {
        // Badge is informational only.
    }
}

function openChangePasswordModal() {
    const body = openModal('Change your password', `
        <form id="form-admin-pw" novalidate>
            <div class="mb-3">
                <label class="form-label" for="pw-current">Current password</label>
                <input type="password" id="pw-current" name="current_password" class="form-control" autocomplete="current-password" required>
            </div>
            <div class="mb-3">
                <label class="form-label" for="pw-new">New password</label>
                <input type="password" id="pw-new" name="new_password" class="form-control" autocomplete="new-password" minlength="8" required>
                <div class="form-text">At least 8 characters.</div>
            </div>
            <div class="mb-1">
                <label class="form-label" for="pw-confirm">Confirm new password</label>
                <input type="password" id="pw-confirm" name="confirm_password" class="form-control" autocomplete="new-password" minlength="8" required>
            </div>
            <div class="rt-form-actions">
                <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
                <button type="submit" class="btn btn-primary">Update password</button>
            </div>
        </form>
    `, { subtitle: `Signed in as @${currentUser.username}` });

    body.querySelector('form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        if (fd.get('new_password') !== fd.get('confirm_password')) {
            showToast('The new passwords do not match.', 'danger');
            return;
        }
        await withBusy(e.submitter, async () => {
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
                modal.hide();
                showToast('Password updated.');
            } catch (err) {
                showToast(formatErrorDetails(err), 'danger');
            }
        });
    });
}
