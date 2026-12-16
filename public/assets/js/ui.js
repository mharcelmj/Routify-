/**
 * Routify shared UI components (design-system primitives rendered as HTML strings
 * or small controllers). Used by the public site, admin console and timekeeper console.
 */

import { apiRequest, escapeHtml, formatCategoryLabel } from './api.js';

/* --------------------------------------------------------------------------
 * Small render helpers
 * ------------------------------------------------------------------------ */

export function emptyState({ icon = 'bi-inbox', title, text = '', action = '', compact = false } = {}) {
    return `
        <div class="rt-empty${compact ? ' is-compact' : ''}">
            <div class="rt-empty-icon"><i class="bi ${icon}"></i></div>
            <div class="rt-empty-title">${escapeHtml(title)}</div>
            ${text ? `<p class="rt-empty-text">${escapeHtml(text)}</p>` : ''}
            ${action ? `<div class="mt-3">${action}</div>` : ''}
        </div>`;
}

export function loadingState(text = 'Loading…') {
    return `<div class="rt-loading"><span class="spinner-border spinner-border-sm" role="status"></span>${escapeHtml(text)}</div>`;
}

export function skeletonLines(n = 3) {
    return Array.from({ length: n }, (_, i) =>
        `<span class="rt-skeleton mb-2" style="width:${92 - i * 14}%"></span>`).join('');
}

export function errorState(message) {
    return `<div class="rt-notice is-danger m-3"><i class="bi bi-exclamation-octagon"></i><div>${escapeHtml(message)}</div></div>`;
}

export function badge(text, tone = '', { icon = '', dot = false } = {}) {
    const cls = ['rt-badge', tone ? `is-${tone}` : '', dot ? 'is-dot' : ''].filter(Boolean).join(' ');
    return `<span class="${cls}">${icon ? `<i class="bi ${icon}"></i>` : ''}${escapeHtml(text)}</span>`;
}

export function activeBadge(isActive, onLabel = 'Active', offLabel = 'Inactive') {
    return isActive ? badge(onLabel, 'success', { dot: true }) : badge(offLabel, '', { dot: true });
}

export function busIdentity(busNumber, plateNumber, { busType = null, compact = false } = {}) {
    return `
        <span class="rt-bus-id">
            <span class="rt-bus-no">Bus ${escapeHtml(busNumber)}</span>
            ${plateNumber ? `<span class="rt-plate">${escapeHtml(plateNumber)}</span>` : ''}
            ${busType && !compact ? `<span class="rt-type">${busType === 'ac' ? 'Aircon' : 'Non-aircon'}</span>` : ''}
        </span>`;
}

export function initials(name) {
    return String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0].toUpperCase()).join('');
}

export function stat({ label, value, sub = '', meta = '', icon = 'bi-circle', tone = '' }) {
    return `
        <div class="rt-stat">
            <div class="rt-stat-head">
                <span class="rt-stat-label">${escapeHtml(label)}</span>
                <span class="rt-stat-icon${tone ? ` is-${tone}` : ''}"><i class="bi ${icon}"></i></span>
            </div>
            <div class="rt-stat-value">${value}${sub ? ` <small>${sub}</small>` : ''}</div>
            ${meta ? `<div class="rt-stat-meta">${meta}</div>` : ''}
        </div>`;
}

/* Announcement categories (shared by public site & admin) */
export const CATEGORY_META = {
    general_announcement: { label: 'General', icon: 'bi-megaphone', tone: 'info' },
    service_advisory: { label: 'Travel advisory', icon: 'bi-info-circle', tone: 'warning' },
    delayed_trip: { label: 'Service delay', icon: 'bi-hourglass-split', tone: 'warning' },
    cancelled_trip: { label: 'Service interruption', icon: 'bi-slash-circle', tone: 'danger' },
    schedule_change: { label: 'Schedule change', icon: 'bi-calendar2-week', tone: 'info' },
    route_change: { label: 'Route update', icon: 'bi-signpost-split', tone: 'accent' },
};

export function categoryMeta(category) {
    return CATEGORY_META[category] || { label: formatCategoryLabel(category), icon: 'bi-megaphone', tone: 'info' };
}

/* --------------------------------------------------------------------------
 * Data fetching helper: walks paginated admin endpoints (max 100 per page)
 * ------------------------------------------------------------------------ */
export async function fetchAll(path, { maxPages = 20 } = {}) {
    const sep = path.includes('?') ? '&' : '?';
    const items = [];
    for (let page = 1; page <= maxPages; page += 1) {
        const res = await apiRequest(`${path}${sep}per_page=100&page=${page}`);
        items.push(...(res.data || []));
        const totalPages = res.meta?.total_pages ?? 1;
        if (page >= totalPages) break;
    }
    return items;
}

/* --------------------------------------------------------------------------
 * Confirmation dialog (Bootstrap modal built on demand)
 * Resolves { confirmed: boolean, value: string|null }
 * ------------------------------------------------------------------------ */
export function confirmDialog({
    title,
    message = '',
    confirmText = 'Confirm',
    cancelText = 'Cancel',
    tone = 'primary',
    input = null, // { label, placeholder, required, minLength, multiline, value }
    detailHtml = '',
} = {}) {
    return new Promise((resolve) => {
        const host = document.createElement('div');
        host.innerHTML = `
            <div class="modal fade" tabindex="-1" aria-hidden="true">
                <div class="modal-dialog modal-dialog-centered">
                    <form class="modal-content" novalidate>
                        <div class="modal-header">
                            <h5 class="modal-title">${escapeHtml(title)}</h5>
                            <button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button>
                        </div>
                        <div class="modal-body">
                            ${message ? `<p class="mb-3 text-muted">${escapeHtml(message)}</p>` : ''}
                            ${detailHtml}
                            ${input ? `
                                <label class="form-label" for="rt-confirm-input">${escapeHtml(input.label || 'Note')}${input.required ? ' <span class="text-danger">*</span>' : ''}</label>
                                ${input.multiline !== false
                                    ? `<textarea id="rt-confirm-input" class="form-control" rows="3" placeholder="${escapeHtml(input.placeholder || '')}">${escapeHtml(input.value || '')}</textarea>`
                                    : `<input id="rt-confirm-input" class="form-control" placeholder="${escapeHtml(input.placeholder || '')}" value="${escapeHtml(input.value || '')}">`}
                                <div class="invalid-feedback">${escapeHtml(input.error || `Please enter at least ${input.minLength || 1} characters.`)}</div>
                            ` : ''}
                        </div>
                        <div class="modal-footer">
                            <button type="button" class="btn btn-light" data-bs-dismiss="modal">${escapeHtml(cancelText)}</button>
                            <button type="submit" class="btn btn-${tone}">${escapeHtml(confirmText)}</button>
                        </div>
                    </form>
                </div>
            </div>`;
        const modalEl = host.firstElementChild;
        document.body.appendChild(modalEl);
        const modal = new window.bootstrap.Modal(modalEl);
        let result = { confirmed: false, value: null };

        modalEl.querySelector('form').addEventListener('submit', (e) => {
            e.preventDefault();
            const field = modalEl.querySelector('#rt-confirm-input');
            if (field) {
                const v = field.value.trim();
                const min = input.required ? Math.max(1, input.minLength || 1) : 0;
                if (v.length < min) {
                    field.classList.add('is-invalid');
                    field.focus();
                    return;
                }
                result = { confirmed: true, value: v };
            } else {
                result = { confirmed: true, value: null };
            }
            modal.hide();
        });
        modalEl.addEventListener('shown.bs.modal', () => {
            (modalEl.querySelector('#rt-confirm-input') || modalEl.querySelector('[type=submit]'))?.focus();
        });
        modalEl.addEventListener('hidden.bs.modal', () => {
            modal.dispose();
            modalEl.remove();
            resolve(result);
        });
        modal.show();
    });
}

/** Disables a submit button with a spinner while an async action runs. */
export async function withBusy(button, fn) {
    if (!button) return fn();
    const original = button.innerHTML;
    button.disabled = true;
    button.innerHTML = `<span class="spinner-border spinner-border-sm" style="color:currentColor"></span>${button.textContent.trim() ? `<span>${escapeHtml(button.textContent.trim())}</span>` : ''}`;
    try {
        return await fn();
    } finally {
        button.disabled = false;
        button.innerHTML = original;
    }
}

/* --------------------------------------------------------------------------
 * DataTable: client-side search, filter, sort and pagination over a loaded set.
 *
 * new DataTable(container, {
 *   columns: [{ key, label, sortable, sortValue(row), render(row), className, lead, hidden }],
 *   searchKeys: (row) => string, searchPlaceholder,
 *   filters: [{ key, label, options:[{value,label}], test(row, value) }],
 *   toolbarExtra: html, pageSize, emptyState: {icon,title,text}, rowKey, onRowClick(row),
 *   defaultSort: { key, dir }
 * })
 * ------------------------------------------------------------------------ */
export class DataTable {
    constructor(container, options) {
        this.el = container;
        this.opts = { pageSize: 15, ...options };
        this.rows = [];
        this.page = 1;
        this.query = '';
        this.filterValues = {};
        this.sort = options.defaultSort ? { ...options.defaultSort } : null;
        this.selectedKey = null;
        this.renderShell();
    }

    renderShell() {
        const { searchKeys, searchPlaceholder = 'Search…', filters = [], toolbarExtra = '', columns } = this.opts;
        const hasToolbar = searchKeys || filters.length || toolbarExtra;
        this.el.classList.add('rt-card', 'rt-table-card');
        this.el.innerHTML = `
            ${hasToolbar ? `
                <div class="rt-toolbar">
                    ${searchKeys ? `<div class="rt-search"><i class="bi bi-search"></i><input type="search" class="form-control form-control-sm" placeholder="${escapeHtml(searchPlaceholder)}" data-dt-search aria-label="${escapeHtml(searchPlaceholder)}"></div>` : ''}
                    ${filters.map((f) => `
                        <select class="form-select form-select-sm" data-dt-filter="${escapeHtml(f.key)}" aria-label="${escapeHtml(f.label)}">
                            <option value="">${escapeHtml(f.label)}</option>
                            ${f.options.map((o) => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</option>`).join('')}
                        </select>`).join('')}
                    <div class="ms-auto d-flex align-items-center gap-2 flex-wrap">${toolbarExtra}<span class="small text-muted" data-dt-count></span></div>
                </div>` : ''}
            <div class="rt-table-scroll">
                <table class="rt-table is-stacking">
                    <thead><tr>
                        ${columns.filter((c) => !c.hidden).map((c) => `
                            <th class="${c.sortable ? 'is-sortable' : ''} ${c.headClass || ''}" ${c.sortable ? `data-dt-sort="${escapeHtml(c.key)}"` : ''} scope="col">
                                ${escapeHtml(c.label)}${c.sortable ? '<i class="bi bi-arrow-down-up rt-sort"></i>' : ''}
                            </th>`).join('')}
                    </tr></thead>
                    <tbody data-dt-body></tbody>
                </table>
            </div>
            <div class="rt-pagination" data-dt-pager hidden></div>`;

        const search = this.el.querySelector('[data-dt-search]');
        if (search) {
            let t = null;
            search.addEventListener('input', () => {
                clearTimeout(t);
                t = setTimeout(() => { this.query = search.value.trim().toLowerCase(); this.page = 1; this.render(); }, 150);
            });
        }
        this.el.querySelectorAll('[data-dt-filter]').forEach((sel) => {
            sel.addEventListener('change', () => { this.filterValues[sel.dataset.dtFilter] = sel.value; this.page = 1; this.render(); });
        });
        this.el.querySelectorAll('[data-dt-sort]').forEach((th) => {
            th.addEventListener('click', () => {
                const key = th.dataset.dtSort;
                this.sort = this.sort?.key === key ? { key, dir: this.sort.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' };
                this.render();
            });
        });
        this.el.querySelector('[data-dt-body]').addEventListener('click', (e) => {
            if (e.target.closest('button, a, input, select, label')) return;
            const tr = e.target.closest('tr[data-key]');
            if (tr && this.opts.onRowClick) {
                const row = this.rows.find((r) => String(this.key(r)) === tr.dataset.key);
                if (row) this.opts.onRowClick(row);
            }
        });
        this.el.querySelector('[data-dt-pager]').addEventListener('click', (e) => {
            const btn = e.target.closest('[data-page]');
            if (!btn || btn.disabled) return;
            this.page = Number(btn.dataset.page);
            this.render();
        });
    }

    key(row) { return this.opts.rowKey ? this.opts.rowKey(row) : row.id; }

    setRows(rows) { this.rows = rows || []; this.render(); }

    setSelected(key) { this.selectedKey = key; this.render(); }

    /** Lets callers drive a toolbar filter programmatically (e.g. from a stat link). */
    setFilter(key, value) {
        this.filterValues[key] = value;
        const sel = this.el.querySelector(`[data-dt-filter="${key}"]`);
        if (sel) sel.value = value;
        this.page = 1;
        this.render();
    }

    filtered() {
        const { searchKeys, filters = [] } = this.opts;
        let out = this.rows;
        if (this.query && searchKeys) out = out.filter((r) => String(searchKeys(r) || '').toLowerCase().includes(this.query));
        for (const f of filters) {
            const v = this.filterValues[f.key];
            if (v) out = out.filter((r) => f.test(r, v));
        }
        if (this.sort) {
            const col = this.opts.columns.find((c) => c.key === this.sort.key);
            const val = col?.sortValue || ((r) => r[this.sort.key]);
            const dir = this.sort.dir === 'asc' ? 1 : -1;
            out = [...out].sort((a, b) => {
                const x = val(a); const y = val(b);
                if (x === y) return 0;
                if (x === null || x === undefined || x === '') return 1;
                if (y === null || y === undefined || y === '') return -1;
                return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true })) * dir;
            });
        }
        return out;
    }

    render() {
        const { columns, pageSize, emptyState: es = { title: 'Nothing to show' } } = this.opts;
        const visible = columns.filter((c) => !c.hidden);
        const rows = this.filtered();
        const pages = Math.max(1, Math.ceil(rows.length / pageSize));
        this.page = Math.min(this.page, pages);
        const slice = rows.slice((this.page - 1) * pageSize, this.page * pageSize);

        this.el.querySelectorAll('[data-dt-sort]').forEach((th) => {
            const on = this.sort?.key === th.dataset.dtSort;
            th.classList.toggle('sorted', on);
            const i = th.querySelector('.rt-sort');
            if (i) i.className = `bi rt-sort ${on ? (this.sort.dir === 'asc' ? 'bi-sort-up' : 'bi-sort-down') : 'bi-arrow-down-up'}`;
        });

        const count = this.el.querySelector('[data-dt-count]');
        if (count) count.textContent = rows.length === this.rows.length ? `${rows.length} total` : `${rows.length} of ${this.rows.length}`;

        const body = this.el.querySelector('[data-dt-body]');
        if (slice.length === 0) {
            const filteredOut = this.rows.length > 0;
            body.innerHTML = `<tr><td colspan="${visible.length}" data-label="">${emptyState(filteredOut
                ? { icon: 'bi-funnel', title: 'No matches', text: 'Try a different search term or clear the filters.', compact: true }
                : { compact: true, ...es })}</td></tr>`;
        } else {
            body.innerHTML = slice.map((r) => {
                const k = String(this.key(r));
                return `<tr data-key="${escapeHtml(k)}" class="${this.opts.onRowClick ? 'is-clickable' : ''} ${this.selectedKey === k ? 'is-selected' : ''}">
                    ${visible.map((c) => `<td class="${c.className || ''} ${c.lead ? 'cell-lead' : ''}" data-label="${escapeHtml(c.lead ? '' : c.label)}">${c.lead ? '' : '<div class="rt-cell">'}${c.render ? c.render(r) : escapeHtml(r[c.key] ?? '—')}${c.lead ? '' : '</div>'}</td>`).join('')}
                </tr>`;
            }).join('');
        }

        const pager = this.el.querySelector('[data-dt-pager]');
        pager.hidden = rows.length <= pageSize;
        if (!pager.hidden) {
            const from = (this.page - 1) * pageSize + 1;
            const to = Math.min(rows.length, this.page * pageSize);
            pager.innerHTML = `
                <span>Showing ${from}–${to} of ${rows.length}</span>
                <div class="btn-group btn-group-sm">
                    <button class="btn btn-light" data-page="${this.page - 1}" ${this.page <= 1 ? 'disabled' : ''} aria-label="Previous page"><i class="bi bi-chevron-left"></i></button>
                    <button class="btn btn-light" disabled>${this.page} / ${pages}</button>
                    <button class="btn btn-light" data-page="${this.page + 1}" ${this.page >= pages ? 'disabled' : ''} aria-label="Next page"><i class="bi bi-chevron-right"></i></button>
                </div>`;
        }
        if (this.opts.afterRender) this.opts.afterRender(this.el);
    }
}

/* Audit / activity log icon by action name */
const ACTIVITY_ICON = [
    ['tracking', 'bi-broadcast'], ['trip', 'bi-signpost-2'], ['dispatch', 'bi-calendar2-check'], ['delay', 'bi-hourglass-split'],
    ['correction', 'bi-pencil-square'], ['announcement', 'bi-megaphone'], ['bus', 'bi-bus-front'], ['driver', 'bi-person-vcard'],
    ['terminal', 'bi-geo-alt'], ['route', 'bi-signpost-split'], ['timekeeper', 'bi-person-badge'], ['auth', 'bi-box-arrow-in-right'],
    ['user', 'bi-person'],
];
export function activityIcon(action) {
    const a = String(action || '');
    return (ACTIVITY_ICON.find(([k]) => a.includes(k)) || [null, 'bi-dot'])[1];
}

