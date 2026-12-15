/**
 * Helpers shared by the admin section modules.
 */

import { apiRequest, escapeHtml, formatTime } from './api.js';

/** Public tracking feed rows for a date (live snapshot incl. ETAs, plate numbers). */
export async function fetchFeed(date) {
    const res = await apiRequest(`/public/trips?operating_date=${encodeURIComponent(date)}&per_page=100`);
    return Array.isArray(res.data) ? res.data : [];
}

/** Map of trip id → feed row. */
export function feedIndex(rows) {
    const map = new Map();
    rows.forEach((r) => map.set(String(r.trip_id), r));
    return map;
}

export function routeArrow(route) {
    const name = route?.name || route?.route_name || '';
    const [a, b] = String(name).split(' to ');
    if (a && b) return `${escapeHtml(a)} <i class="bi bi-arrow-right rt-xs"></i> ${escapeHtml(b)}`;
    return escapeHtml(route?.route_code || name || '—');
}

export function routeArrowText(route) {
    const name = route?.name || route?.route_name || '';
    const [a, b] = String(name).split(' to ');
    return a && b ? `${a} → ${b}` : (route?.route_code || name || '');
}

/** "On the road" groups several lifecycle statuses. */
export function statusGroup(status) {
    if (['departed', 'in_transit', 'arrived'].includes(status)) return 'active';
    return status;
}

export function timeOrDash(iso) {
    return iso ? escapeHtml(formatTime(iso)) : '<span class="rt-subtle">—</span>';
}

export function setCount(id, n) {
    const el = document.getElementById(id);
    if (el) el.textContent = String(n);
}

export function statTile({ label, value, sub = '', icon = 'bi-circle', tone = '', foot = '', href = '' }) {
    const tag = href ? 'a' : 'div';
    return `
        <${tag} class="rt-stat${href ? ' is-link' : ''}"${href ? ` href="${escapeHtml(href)}"` : ''}>
            <div class="rt-stat-top">
                <span class="rt-stat-label">${escapeHtml(label)}</span>
                <span class="rt-stat-icon${tone ? ` is-${tone}` : ''}"><i class="bi ${icon}"></i></span>
            </div>
            <div class="rt-stat-value">${value}${sub ? ` <small>${sub}</small>` : ''}</div>
            ${foot ? `<div class="rt-stat-foot">${foot}</div>` : ''}
        </${tag}>`;
}

/** Second part of the hash, e.g. #monitor/corr → "corr". */
export function hashTab() {
    return window.location.hash.replace('#', '').split('/')[1] || '';
}

export function activityIcon(action) {
    const a = String(action || '');
    if (a.startsWith('trip.')) return 'bi-signpost';
    if (a.startsWith('timetable.')) return 'bi-calendar2-week';
    if (a.startsWith('dispatch.')) return 'bi-calendar2-week';
    if (a.startsWith('tracking.')) return 'bi-geo';
    if (a.startsWith('delay.')) return 'bi-hourglass-split';
    if (a.startsWith('announcement.')) return 'bi-megaphone';
    if (a.startsWith('bus.')) return 'bi-bus-front';
    if (a.startsWith('driver.')) return 'bi-person-vcard';
    if (a.startsWith('terminal.')) return 'bi-geo-alt';
    if (a.startsWith('route.')) return 'bi-signpost-split';
    if (a.startsWith('timekeeper.')) return 'bi-person-badge';
    if (a.startsWith('auth.')) return 'bi-box-arrow-in-right';
    return 'bi-dot';
}
