/**
 * Shared API Client, CSRF Manager, Auth Helpers, and Formatting Utilities
 * Davao-Mati Bus Tracking and Dispatch Management System
 */

const API_BASE = (() => {
    const pathname = window.location.pathname;
    const dir = pathname.endsWith('/')
        ? pathname.slice(0, -1)
        : pathname.substring(0, pathname.lastIndexOf('/'));
    return `${dir}/api/v1`;
})();

let csrfToken = null;

export function setCsrfToken(token) {
    if (typeof token === 'string' && token.length > 0) {
        csrfToken = token;
    }
}

export function getCsrfToken() {
    return csrfToken;
}

export async function ensureCsrfToken() {
    if (csrfToken) return csrfToken;
    const res = await apiRequest('/auth/csrf', { method: 'GET' });
    if (res?.data?.csrf_token) {
        csrfToken = res.data.csrf_token;
    }
    return csrfToken;
}

/**
 * Standardized fetch wrapper for the PHP REST API.
 * Automatically sends cookies (`credentials: 'include'`) and attaches `X-CSRF-Token` on write requests.
 */
export async function apiRequest(path, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const headers = new Headers(options.headers || {});
    headers.set('Accept', 'application/json');

    let body = options.body;
    if (body !== undefined && body !== null && !(body instanceof FormData) && typeof body !== 'string') {
        headers.set('Content-Type', 'application/json');
        body = JSON.stringify(body);
    }

    const isWrite = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
    if (isWrite && path !== '/auth/login') {
        if (!csrfToken) {
            await ensureCsrfToken();
        }
        if (csrfToken) {
            headers.set('X-CSRF-Token', csrfToken);
        }
    }

    const response = await fetch(`${API_BASE}${path}`, {
        method,
        headers,
        body,
        credentials: 'include',
    });

    let payload = null;
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
        payload = await response.json();
    } else if (response.status !== 204) {
        const text = await response.text();
        payload = { success: response.ok, error: { message: text || response.statusText } };
    }

    if (!response.ok || (payload && payload.success === false)) {
        const errMsg = payload?.error?.message || `Request failed (${response.status})`;
        const err = new Error(errMsg);
        err.status = response.status;
        err.code = payload?.error?.code || 'API_ERROR';
        err.details = payload?.error?.details || null;
        throw err;
    }

    return payload;
}

/**
 * Verifies the active PHP session and returns the current user + sets CSRF token.
 */
export async function fetchCurrentUser() {
    const res = await apiRequest('/auth/me', { method: 'GET' });
    if (res?.data?.csrf_token) {
        setCsrfToken(res.data.csrf_token);
    }
    return res.data.user;
}

export async function logoutUser() {
    try {
        await apiRequest('/auth/logout', { method: 'POST' });
    } finally {
        csrfToken = null;
        window.location.href = 'login.html';
    }
}

export function escapeHtml(value) {
    if (value === null || value === undefined) return '';
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

/**
 * Operating timezone of the corridor. All dates/times are displayed in Asia/Manila
 * regardless of the viewer's device timezone, matching the server's APP_TIMEZONE.
 */
export const APP_TIME_ZONE = 'Asia/Manila';

function zonedParts(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: APP_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(date);
    return Object.fromEntries(parts.map((p) => [p.type, p.value]));
}

/** Today's operating date (YYYY-MM-DD) in Asia/Manila. */
export function todayLocalDate() {
    const p = zonedParts();
    return `${p.year}-${p.month}-${p.day}`;
}

/** YYYY-MM-DD in Asia/Manila, `offsetDays` from today. */
export function operatingDateOffset(offsetDays) {
    const p = zonedParts(new Date(Date.now() + offsetDays * 86400000));
    return `${p.year}-${p.month}-${p.day}`;
}

/**
 * Parses API timestamps robustly across browsers.
 * PostgreSQL returns "2026-12-14 07:00:00+08" which Safari/iOS cannot parse natively,
 * so it is normalised to ISO-8601 ("2026-12-14T07:00:00+08:00") first.
 */
export function parseTimestamp(value) {
    if (!value) return null;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
    let s = String(value).trim();
    const m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}(?::?\d{2})?)?$/);
    if (m) {
        let tz = m[3] || '';
        if (/^[+-]\d{2}$/.test(tz)) tz += ':00';
        else if (/^[+-]\d{4}$/.test(tz)) tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
        const time = m[2].replace(/(\.\d{3})\d+$/, '$1');
        s = `${m[1]}T${time}${tz}`;
    }
    const dt = new Date(s);
    return Number.isNaN(dt.getTime()) ? null : dt;
}

export function formatTime(isoString) {
    if (!isoString) return '—';
    const dt = parseTimestamp(isoString);
    if (!dt) return String(isoString);
    return dt.toLocaleTimeString('en-PH', {
        timeZone: APP_TIME_ZONE,
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
    });
}

export function formatDateTime(isoString) {
    if (!isoString) return '—';
    const dt = parseTimestamp(isoString);
    if (!dt) return String(isoString);
    return dt.toLocaleString('en-PH', {
        timeZone: APP_TIME_ZONE,
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
    });
}

export function formatDateLong(dateOrIso) {
    const dt = typeof dateOrIso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateOrIso)
        ? new Date(`${dateOrIso}T12:00:00+08:00`)
        : parseTimestamp(dateOrIso);
    if (!dt) return '—';
    return dt.toLocaleDateString('en-PH', { timeZone: APP_TIME_ZONE, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
}

export function formatDateShort(dateOrIso) {
    const dt = typeof dateOrIso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateOrIso)
        ? new Date(`${dateOrIso}T12:00:00+08:00`)
        : parseTimestamp(dateOrIso);
    if (!dt) return '—';
    return dt.toLocaleDateString('en-PH', { timeZone: APP_TIME_ZONE, month: 'short', day: 'numeric' });
}

/** "just now", "12 min ago", "2 hr 5 min ago" */
export function formatRelative(isoString, now = Date.now()) {
    const dt = parseTimestamp(isoString);
    if (!dt) return '—';
    const diffMin = Math.round((now - dt.getTime()) / 60000);
    if (diffMin < 0) {
        const ahead = Math.abs(diffMin);
        if (ahead < 60) return `in ${ahead} min`;
        return `in ${Math.floor(ahead / 60)} hr ${ahead % 60} min`;
    }
    if (diffMin < 1) return 'just now';
    if (diffMin < 60) return `${diffMin} min ago`;
    const h = Math.floor(diffMin / 60);
    if (h < 24) return `${h} hr${diffMin % 60 ? ` ${diffMin % 60} min` : ''} ago`;
    return formatDateTime(isoString);
}

/** Minutes elapsed since the timestamp (negative if in the future), or null. */
export function minutesSince(isoString, now = Date.now()) {
    const dt = parseTimestamp(isoString);
    return dt ? Math.round((now - dt.getTime()) / 60000) : null;
}

export function toLocalDateTimeInputValue(isoString) {
    // datetime-local inputs are interpreted as Asia/Manila wall-clock time (see localDateTimeInputToIso)
    const dt = isoString ? parseTimestamp(isoString) : new Date();
    if (!dt) return '';
    const p = zonedParts(dt);
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

export function localDateTimeInputToIso(inputVal) {
    if (!inputVal) return null;
    // Append +08:00 (Asia/Manila) if no timezone offset is present
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(inputVal)) {
        return inputVal.length === 16 ? `${inputVal}:00+08:00` : `${inputVal}+08:00`;
    }
    return inputVal;
}

export const STATUS_META = {
    scheduled:  { label: 'Scheduled',  icon: 'bi-clock' },
    departed:   { label: 'Departed',   icon: 'bi-arrow-up-right' },
    in_transit: { label: 'In Transit', icon: 'bi-arrow-right' },
    arrived:    { label: 'At Terminal', icon: 'bi-geo-alt-fill' },
    completed:  { label: 'Completed',  icon: 'bi-check2-circle' },
    delayed:    { label: 'Delayed',    icon: 'bi-exclamation-triangle-fill' },
    cancelled:  { label: 'Cancelled',  icon: 'bi-x-circle-fill' },
};

export function renderStatusBadge(status, labelOverride = null) {
    const meta = STATUS_META[status] || { label: status || 'Unknown', icon: 'bi-circle' };
    const live = ['departed', 'in_transit', 'arrived'].includes(status) ? ' is-live' : '';
    const icon = live ? '' : `<i class="bi ${meta.icon}"></i>`;
    return `<span class="status-badge status-${escapeHtml(status)}${live}">${icon}${escapeHtml(labelOverride || meta.label)}</span>`;
}

export function renderBusTypeBadge(busType) {
    return busType === 'ac'
        ? '<span class="rt-type"><i class="bi bi-snow2 me-1"></i>Aircon</span>'
        : '<span class="rt-type"><i class="bi bi-wind me-1"></i>Non-aircon</span>';
}

export function formatCategoryLabel(category) {
    return String(category || '')
        .split('_')
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
}

export function formatErrorDetails(err) {
    if (!err) return 'An error occurred.';
    let msg = err.message || 'An error occurred.';
    if (err.details?.fields && typeof err.details.fields === 'object') {
        const list = Object.entries(err.details.fields)
            .map(([field, errs]) => `${field}: ${Array.isArray(errs) ? errs.join(', ') : errs}`)
            .join(' | ');
        if (list) msg += ` (${list})`;
    }
    return msg;
}

export function showToast(message, type = 'success') {
    let container = document.getElementById('dm-toast-container');
    if (!container) {
        container = document.createElement('div');
        container.id = 'dm-toast-container';
        container.setAttribute('aria-live', 'polite');
        document.body.appendChild(container);
    }

    const icon = {
        success: 'bi-check-circle-fill',
        danger: 'bi-x-octagon-fill',
        warning: 'bi-exclamation-triangle-fill',
        info: 'bi-info-circle-fill',
    }[type] || 'bi-info-circle-fill';

    const el = document.createElement('div');
    el.className = `rt-toast is-${type}`;
    el.setAttribute('role', type === 'danger' ? 'alert' : 'status');
    el.innerHTML = `
        <i class="bi ${icon} rt-toast-icon"></i>
        <div class="flex-grow-1">${escapeHtml(message)}</div>
        <button type="button" class="btn-close" aria-label="Dismiss"></button>
    `;
    el.querySelector('.btn-close').addEventListener('click', () => el.remove());
    container.appendChild(el);

    setTimeout(() => el.remove(), type === 'danger' ? 7000 : 4500);
}
