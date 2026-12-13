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

export function todayLocalDate() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

export function formatTime(isoString) {
    if (!isoString) return '—';
    const dt = new Date(isoString);
    if (Number.isNaN(dt.getTime())) return String(isoString);
    return dt.toLocaleTimeString('en-PH', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
    });
}

export function formatDateTime(isoString) {
    if (!isoString) return '—';
    const dt = new Date(isoString);
    if (Number.isNaN(dt.getTime())) return String(isoString);
    return dt.toLocaleString('en-PH', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
    });
}

export function toLocalDateTimeInputValue(isoString) {
    const dt = isoString ? new Date(isoString) : new Date();
    if (Number.isNaN(dt.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

export function localDateTimeInputToIso(inputVal) {
    if (!inputVal) return null;
    // Append +08:00 (Asia/Manila) if no timezone offset is present
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(inputVal)) {
        return inputVal.length === 16 ? `${inputVal}:00+08:00` : `${inputVal}+08:00`;
    }
    return inputVal;
}

const STATUS_META = {
    scheduled:  { label: 'Scheduled',  icon: 'bi-clock' },
    departed:   { label: 'Departed',   icon: 'bi-send-fill' },
    in_transit: { label: 'In Transit', icon: 'bi-truck' },
    arrived:    { label: 'Arrived',    icon: 'bi-geo-alt-fill' },
    completed:  { label: 'Completed',  icon: 'bi-check-circle-fill' },
    delayed:    { label: 'Delayed',    icon: 'bi-exclamation-triangle-fill' },
    cancelled:  { label: 'Cancelled',  icon: 'bi-x-circle-fill' },
};

export function renderStatusBadge(status) {
    const meta = STATUS_META[status] || { label: status || 'Unknown', icon: 'bi-circle' };
    return `<span class="status-badge status-${escapeHtml(status)}"><i class="bi ${meta.icon}"></i>${escapeHtml(meta.label)}</span>`;
}

export function renderBusTypeBadge(busType) {
    if (busType === 'ac') {
        return '<span class="badge text-bg-info text-dark">AC</span>';
    }
    return '<span class="badge text-bg-secondary">Non-AC</span>';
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
        document.body.appendChild(container);
    }

    const bgClass = {
        success: 'text-bg-success',
        danger: 'text-bg-danger',
        warning: 'text-bg-warning',
        info: 'text-bg-primary',
    }[type] || 'text-bg-dark';

    const el = document.createElement('div');
    el.className = `toast align-items-center ${bgClass} border-0 show shadow`;
    el.setAttribute('role', 'alert');
    el.innerHTML = `
        <div class="d-flex">
            <div class="toast-body">${escapeHtml(message)}</div>
            <button type="button" class="btn-close btn-close-white me-2 m-auto" aria-label="Close"></button>
        </div>
    `;
    el.querySelector('.btn-close').addEventListener('click', () => el.remove());
    container.appendChild(el);

    setTimeout(() => el.remove(), 4800);
}
