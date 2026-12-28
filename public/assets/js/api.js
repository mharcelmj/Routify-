/**
 * Shared API Client, CSRF Manager, Auth Helpers, and Formatting Utilities
 * Routify — Mati–Davao bus tracking
 */

const API_BASE = (() => {
    const pathname = window.location.pathname;
    const dir = pathname.endsWith('/')
        ? pathname.slice(0, -1)
        : pathname.substring(0, pathname.lastIndexOf('/'));
    return `${dir}/api/v1`;
})();

let csrfToken = null;
let timeRulesOn = false;

/** Server's TIME_RULES switch (1-hour spacing, 15-min early lock, 1:30 turnaround). */
export function timeRulesEnabled() {
    return timeRulesOn;
}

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
    const isPublicAuthPost = ['/auth/login', '/auth/google', '/auth/register', '/auth/google-register'].includes(path);
    if (isWrite && !isPublicAuthPost) {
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
    timeRulesOn = res?.data?.time_rules === true;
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

export const APP_TIMEZONE = 'Asia/Manila';

/**
 * All operating dates and clock times are shown in Asia/Manila, regardless of the
 * viewer's device timezone (a device set to UTC previously showed 9:00 AM as 1:00 AM).
 */
function manilaParts(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: APP_TIMEZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(date);
    const get = (type) => parts.find((p) => p.type === type)?.value || '00';
    return { y: get('year'), m: get('month'), d: get('day'), h: get('hour'), min: get('minute') };
}

export function todayLocalDate() {
    const { y, m, d } = manilaParts();
    return `${y}-${m}-${d}`;
}

export function shiftDate(isoDate, days) {
    const dt = new Date(`${isoDate}T12:00:00+08:00`);
    dt.setUTCDate(dt.getUTCDate() + days);
    const { y, m, d } = manilaParts(dt);
    return `${y}-${m}-${d}`;
}

function parseDate(isoString) {
    if (!isoString) return null;
    const dt = isoString instanceof Date ? isoString : new Date(isoString);
    return Number.isNaN(dt.getTime()) ? null : dt;
}

export function formatTime(isoString) {
    const dt = parseDate(isoString);
    if (!dt) return isoString ? String(isoString) : '—';
    return dt.toLocaleTimeString('en-US', {
        timeZone: APP_TIMEZONE,
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
    });
}

export function formatDateTime(isoString) {
    const dt = parseDate(isoString);
    if (!dt) return isoString ? String(isoString) : '—';
    return dt.toLocaleString('en-US', {
        timeZone: APP_TIMEZONE,
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
    });
}

/** "Monday, December 14, 2026" for an operating date (YYYY-MM-DD) or timestamp. */
export function formatLongDate(value) {
    const dt = /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) ? new Date(`${value}T12:00:00+08:00`) : parseDate(value);
    if (!dt) return '—';
    return dt.toLocaleDateString('en-US', { timeZone: APP_TIMEZONE, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
}

/** "Dec 14" for an operating date (YYYY-MM-DD) or timestamp. */
export function formatShortDate(value) {
    const dt = /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) ? new Date(`${value}T12:00:00+08:00`) : parseDate(value);
    if (!dt) return '—';
    return dt.toLocaleDateString('en-US', { timeZone: APP_TIMEZONE, month: 'short', day: 'numeric' });
}

/** "just now", "26 min ago", "2 hr 5 min ago", "in 15 min". */
export function formatRelative(isoString, now = Date.now()) {
    const dt = parseDate(isoString);
    if (!dt) return '';
    const diffMin = Math.round((now - dt.getTime()) / 60000);
    if (Math.abs(diffMin) < 1) return 'just now';
    const text = formatDuration(Math.abs(diffMin));
    return diffMin > 0 ? `${text} ago` : `in ${text}`;
}

/** 220 -> "3 hr 40 min". */
export function formatDuration(minutes) {
    if (minutes === null || minutes === undefined || Number.isNaN(Number(minutes))) return '—';
    const m = Math.max(0, Math.round(Number(minutes)));
    if (m < 60) return `${m} min`;
    const h = Math.floor(m / 60);
    const r = m % 60;
    if (h >= 48) return `${Math.floor(h / 24)} days`;
    return r ? `${h} hr ${r} min` : `${h} hr`;
}

export function minutesBetween(fromIso, toIso) {
    const a = parseDate(fromIso);
    const b = parseDate(toIso);
    if (!a || !b) return null;
    return Math.round((b.getTime() - a.getTime()) / 60000);
}

/** Value for <input type="datetime-local">, expressed in Asia/Manila wall-clock time. */
export function toLocalDateTimeInputValue(isoString) {
    const dt = isoString ? parseDate(isoString) : new Date();
    if (!dt) return '';
    const { y, m, d, h, min } = manilaParts(dt);
    return `${y}-${m}-${d}T${h}:${min}`;
}

export function localDateTimeInputToIso(inputVal) {
    if (!inputVal) return null;
    // Append +08:00 (Asia/Manila) if no timezone offset is present
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(inputVal)) {
        return inputVal.length === 16 ? `${inputVal}:00+08:00` : `${inputVal}+08:00`;
    }
    return inputVal;
}

/**
 * Single status vocabulary for the whole application.
 * `public` labels are used on the passenger site; staff consoles use `label`.
 */
export const STATUS_META = {
    scheduled:  { label: 'Scheduled',  public: 'Scheduled', icon: 'bi-clock',                     tone: 'scheduled' },
    departed:   { label: 'Departed',   public: 'Departed',  icon: 'bi-arrow-up-right',            tone: 'departed' },
    in_transit: { label: 'In transit', public: 'On the road', icon: 'bi-broadcast',               tone: 'in_transit' },
    arrived:    { label: 'At terminal', public: 'At terminal', icon: 'bi-geo-alt',                tone: 'arrived' },
    delayed:    { label: 'Delayed',    public: 'Delayed',   icon: 'bi-exclamation-triangle-fill', tone: 'delayed' },
    completed:  { label: 'Completed',  public: 'Arrived',   icon: 'bi-check-circle',              tone: 'completed' },
    cancelled:  { label: 'Cancelled',  public: 'Cancelled', icon: 'bi-x-circle-fill',             tone: 'cancelled' },
    boarding:   { label: 'Boarding',   public: 'Boarding',  icon: 'bi-person-walking',            tone: 'boarding' },
};

export function statusLabel(status, audience = 'staff') {
    const meta = STATUS_META[status];
    if (!meta) return String(status || 'Unknown');
    return audience === 'public' ? meta.public : meta.label;
}

export function renderStatusBadge(status, audience = 'staff') {
    const meta = STATUS_META[status] || { label: status || 'Unknown', public: status || 'Unknown', icon: 'bi-circle', tone: 'neutral' };
    const label = audience === 'public' ? meta.public : meta.label;
    return `<span class="rt-badge is-${escapeHtml(meta.tone)}"><i class="bi ${meta.icon}"></i>${escapeHtml(label)}</span>`;
}

/** Generic pill: renderPill('Active', 'success'). */
export function renderPill(label, tone = 'neutral', icon = '') {
    return `<span class="rt-badge is-${escapeHtml(tone)}">${icon ? `<i class="bi ${icon}"></i>` : '<span class="rt-badge-dot"></span>'}${escapeHtml(label)}</span>`;
}

export function busTypeLabel(busType) {
    return busType === 'ac' ? 'Aircon' : 'Non-aircon';
}

export function renderBusTypeBadge(busType) {
    return `<span class="rt-tag${busType === 'ac' ? ' is-navy' : ''}">${busType === 'ac' ? '<i class="bi bi-snow"></i>' : ''}${busTypeLabel(busType)}</span>`;
}

export function renderPlate(plate) {
    return plate ? `<span class="rt-plate">${escapeHtml(plate)}</span>` : '';
}

export function initials(name) {
    return String(name || '?')
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((w) => w[0].toUpperCase())
        .join('');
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
        danger: 'bi-exclamation-octagon-fill',
        warning: 'bi-exclamation-triangle-fill',
        info: 'bi-info-circle-fill',
    }[type] || 'bi-info-circle-fill';

    const el = document.createElement('div');
    el.className = `rt-toast is-${type}`;
    el.setAttribute('role', type === 'danger' ? 'alert' : 'status');
    el.innerHTML = `
        <i class="bi ${icon}"></i>
        <div>${escapeHtml(message)}</div>
        <button type="button" aria-label="Dismiss"><i class="bi bi-x-lg"></i></button>
    `;
    el.querySelector('button').addEventListener('click', () => el.remove());
    container.appendChild(el);

    setTimeout(() => el.remove(), type === 'danger' ? 7000 : 4500);
}
