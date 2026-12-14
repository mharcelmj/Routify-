/**
 * Shared UI components for every Routify page:
 * confirm dialogs, empty/loading states, segmented controls and a small
 * table controller (search, filters, sorting, pagination).
 */

import { escapeHtml } from './api.js';
import './ui-select.js';

/* --------------------------------------------------------------------------
   Empty & loading states
   -------------------------------------------------------------------------- */
export function emptyState({ icon = 'bi-inbox', title = 'Nothing here yet', text = '', compact = false, action = '' } = {}) {
    return `
        <div class="rt-empty${compact ? ' is-compact' : ''}">
            <div class="rt-empty-icon"><i class="bi ${icon}"></i></div>
            <h6>${escapeHtml(title)}</h6>
            ${text ? `<p>${escapeHtml(text)}</p>` : ''}
            ${action ? `<div class="mt-3">${action}</div>` : ''}
        </div>`;
}

export function emptyRow(colspan, opts) {
    return `<tr><td colspan="${colspan}" class="p-0">${emptyState({ compact: true, ...opts })}</td></tr>`;
}

export function skeletonRows(colspan, rows = 4) {
    const cell = '<span class="rt-skel" style="width:70%"></span><span class="rt-skel mt-2" style="width:40%;min-height:9px"></span>';
    return Array.from({ length: rows }, () => `<tr class="rt-loading-row">${Array.from({ length: colspan }, () => `<td>${cell}</td>`).join('')}</tr>`).join('');
}

export function skeletonBlock(lines = 3) {
    return `<div class="d-flex flex-column gap-2 py-2">${Array.from({ length: lines }, (_, i) => `<span class="rt-skel" style="width:${90 - i * 18}%"></span>`).join('')}</div>`;
}

export function errorState(message) {
    return emptyState({ icon: 'bi-cloud-slash', title: 'Could not load this data', text: message, compact: true });
}

/* --------------------------------------------------------------------------
   Segmented control
   -------------------------------------------------------------------------- */
export function bindSegmented(container, onChange) {
    if (!container) return;
    container.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-value]');
        if (!btn || !container.contains(btn)) return;
        container.querySelectorAll('button[data-value]').forEach((b) => {
            const on = b === btn;
            b.classList.toggle('active', on);
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        onChange(btn.getAttribute('data-value'), btn);
    });
}

export function setSegmented(container, value) {
    container?.querySelectorAll('button[data-value]').forEach((b) => {
        const on = b.getAttribute('data-value') === value;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
}

/* Underline tabs: <div class="rt-tabs" data-tabs="group"><button data-tab="pane-id"> */
export function bindTabs(container, onChange) {
    if (!container) return;
    container.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-tab]');
        if (!btn) return;
        activateTab(container, btn.getAttribute('data-tab'));
        onChange?.(btn.getAttribute('data-tab'));
    });
}

export function activateTab(container, paneId) {
    container.querySelectorAll('button[data-tab]').forEach((b) => {
        const on = b.getAttribute('data-tab') === paneId;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
        const pane = document.getElementById(b.getAttribute('data-tab'));
        if (pane) pane.hidden = !on;
    });
}

/* --------------------------------------------------------------------------
   Confirm dialog (promise based)
   -------------------------------------------------------------------------- */
let confirmEl = null;
let confirmModal = null;

/**
 * @param {Object} o
 * @param {string} o.title
 * @param {string} [o.bodyHtml]   trusted HTML (escape user data before passing)
 * @param {string} [o.confirmLabel]
 * @param {'primary'|'danger'|'success'|'warning'} [o.tone]
 * @param {{label: string, placeholder?: string, required?: boolean, minLength?: number}} [o.input]
 * @returns {Promise<null | {text: string}>}
 */
export function confirmDialog({ title, bodyHtml = '', confirmLabel = 'Confirm', tone = 'primary', input = null }) {
    if (!confirmEl) {
        confirmEl = document.createElement('div');
        confirmEl.className = 'modal fade';
        confirmEl.tabIndex = -1;
        confirmEl.setAttribute('aria-hidden', 'true');
        confirmEl.innerHTML = `
            <div class="modal-dialog modal-dialog-centered">
                <form class="modal-content" novalidate>
                    <div class="modal-header">
                        <h5 class="modal-title" data-c-title></h5>
                        <button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button>
                    </div>
                    <div class="modal-body">
                        <div data-c-body></div>
                        <div data-c-input class="mt-3" hidden>
                            <label class="form-label" data-c-input-label></label>
                            <textarea class="form-control" rows="3"></textarea>
                            <div class="invalid-feedback" data-c-error></div>
                        </div>
                    </div>
                    <div class="modal-footer">
                        <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
                        <button type="submit" class="btn" data-c-ok></button>
                    </div>
                </form>
            </div>`;
        document.body.appendChild(confirmEl);
        confirmModal = new window.bootstrap.Modal(confirmEl);
    }

    confirmEl.querySelector('[data-c-title]').textContent = title;
    confirmEl.querySelector('[data-c-body]').innerHTML = bodyHtml;
    const ok = confirmEl.querySelector('[data-c-ok]');
    ok.className = `btn btn-${tone}`;
    ok.textContent = confirmLabel;
    const inputWrap = confirmEl.querySelector('[data-c-input]');
    const textarea = inputWrap.querySelector('textarea');
    textarea.value = '';
    textarea.classList.remove('is-invalid');
    inputWrap.hidden = !input;
    if (input) {
        confirmEl.querySelector('[data-c-input-label]').innerHTML = `${escapeHtml(input.label)}${input.required ? '' : ' <span class="rt-optional">(optional)</span>'}`;
        textarea.placeholder = input.placeholder || '';
    }

    return new Promise((resolve) => {
        let result = null;
        const form = confirmEl.querySelector('form');
        const onSubmit = (e) => {
            e.preventDefault();
            const text = textarea.value.trim();
            if (input?.required && text.length < (input.minLength || 1)) {
                textarea.classList.add('is-invalid');
                confirmEl.querySelector('[data-c-error]').textContent = input.minLength > 1
                    ? `Please enter at least ${input.minLength} characters.`
                    : 'This field is required.';
                textarea.focus();
                return;
            }
            result = { text };
            confirmModal.hide();
        };
        const onHidden = () => {
            form.removeEventListener('submit', onSubmit);
            confirmEl.removeEventListener('hidden.bs.modal', onHidden);
            resolve(result);
        };
        form.addEventListener('submit', onSubmit);
        confirmEl.addEventListener('hidden.bs.modal', onHidden);
        confirmEl.addEventListener('shown.bs.modal', () => (input ? textarea : ok).focus(), { once: true });
        confirmModal.show();
    });
}

/* --------------------------------------------------------------------------
   Table controller
   --------------------------------------------------------------------------
   Markup contract inside `root`:
     <input data-table-search>              free text search
     <select data-table-filter="key">       filter, matched by filters[key](row, value)
     <th data-sort="key">                   sortable column, via sorters[key](row)
     <tbody data-table-body>                rows target
     <span data-table-count>                "12 total"
     <div data-table-pager>                 pagination (only when rows > pageSize)
   -------------------------------------------------------------------------- */
export function createTable(root, {
    renderRow,
    searchText = () => '',
    filters = {},
    sorters = {},
    defaultSort = null,
    pageSize = 25,
    colspan = 1,
    empty = { icon: 'bi-inbox', title: 'No records yet' },
    noMatch = { icon: 'bi-search', title: 'No matching records', text: 'Try a different search or filter.' },
    countNoun = 'total',
    onRendered = null,
}) {
    const body = root.querySelector('[data-table-body]');
    const search = root.querySelector('[data-table-search]');
    const countEl = root.querySelector('[data-table-count]');
    const pagerEl = root.querySelector('[data-table-pager]');
    let rows = [];
    let page = 1;
    let sort = defaultSort ? { ...defaultSort } : null;

    root.querySelectorAll('th[data-sort]').forEach((th) => {
        th.classList.add('is-sortable');
        if (!th.querySelector('.rt-sort')) th.insertAdjacentHTML('beforeend', '<i class="bi bi-arrow-down-up rt-sort"></i>');
        th.addEventListener('click', () => {
            const key = th.getAttribute('data-sort');
            sort = sort?.key === key ? { key, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' };
            page = 1;
            render();
        });
    });

    let debounce = null;
    search?.addEventListener('input', () => {
        clearTimeout(debounce);
        debounce = setTimeout(() => { page = 1; render(); }, 150);
    });
    root.querySelectorAll('[data-table-filter]').forEach((sel) => sel.addEventListener('change', () => { page = 1; render(); }));

    function visibleRows() {
        const term = (search?.value || '').trim().toLowerCase();
        let out = rows.filter((r) => !term || String(searchText(r) || '').toLowerCase().includes(term));
        root.querySelectorAll('[data-table-filter]').forEach((sel) => {
            const key = sel.getAttribute('data-table-filter');
            if (sel.value && filters[key]) out = out.filter((r) => filters[key](r, sel.value));
        });
        if (sort && sorters[sort.key]) {
            const f = sorters[sort.key];
            const dir = sort.dir === 'desc' ? -1 : 1;
            out = [...out].sort((a, b) => {
                const va = f(a);
                const vb = f(b);
                if (va === vb) return 0;
                if (va === null || va === undefined || va === '') return 1;
                if (vb === null || vb === undefined || vb === '') return -1;
                return (typeof va === 'number' && typeof vb === 'number' ? va - vb : String(va).localeCompare(String(vb), undefined, { numeric: true })) * dir;
            });
        }
        return out;
    }

    function render() {
        const out = visibleRows();
        const pages = Math.max(1, Math.ceil(out.length / pageSize));
        page = Math.min(page, pages);
        const slice = out.slice((page - 1) * pageSize, page * pageSize);

        root.querySelectorAll('th[data-sort]').forEach((th) => {
            const on = sort?.key === th.getAttribute('data-sort');
            th.classList.toggle('is-sorted', on);
            const icon = th.querySelector('.rt-sort');
            if (icon) icon.className = `bi ${on ? (sort.dir === 'asc' ? 'bi-sort-up' : 'bi-sort-down') : 'bi-arrow-down-up'} rt-sort`;
            th.setAttribute('aria-sort', on ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
        });

        if (rows.length === 0) body.innerHTML = emptyRow(colspan, empty);
        else if (out.length === 0) body.innerHTML = emptyRow(colspan, noMatch);
        else body.innerHTML = slice.map(renderRow).join('');

        if (countEl) countEl.textContent = out.length === rows.length ? `${rows.length} ${countNoun}` : `${out.length} of ${rows.length}`;
        if (pagerEl) {
            pagerEl.hidden = out.length <= pageSize;
            pagerEl.innerHTML = `
                <span>Showing ${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, out.length)} of ${out.length}</span>
                <div class="d-flex gap-1">
                    <button class="btn btn-secondary btn-sm" data-page="prev" ${page <= 1 ? 'disabled' : ''}><i class="bi bi-chevron-left"></i>Prev</button>
                    <button class="btn btn-secondary btn-sm" data-page="next" ${page >= pages ? 'disabled' : ''}>Next<i class="bi bi-chevron-right"></i></button>
                </div>`;
            pagerEl.querySelectorAll('[data-page]').forEach((b) => b.addEventListener('click', () => {
                page += b.getAttribute('data-page') === 'next' ? 1 : -1;
                render();
            }));
        }
        onRendered?.(body, slice);
    }

    return {
        setRows(next) { rows = Array.isArray(next) ? next : []; render(); },
        setLoading() { body.innerHTML = skeletonRows(colspan); },
        setError(message) { body.innerHTML = `<tr><td colspan="${colspan}" class="p-0">${errorState(message)}</td></tr>`; },
        refresh: render,
        get rows() { return rows; },
    };
}

/** Disables a button and shows a spinner while `task` runs. */
export async function withBusy(button, task) {
    if (!button) return task();
    const html = button.innerHTML;
    button.disabled = true;
    button.innerHTML = `<span class="spinner-border spinner-border-sm" aria-hidden="true"></span>${button.textContent.trim() ? `<span>${escapeHtml(button.textContent.trim())}</span>` : ''}`;
    try {
        return await task();
    } finally {
        button.disabled = false;
        button.innerHTML = html;
    }
}
