/**
 * Admin › Announcements
 * Published / Drafts / Archived lists; create, edit, publish, unpublish
 * (back to draft), archive, restore and delete (drafts & archived only).
 */

import {
    apiRequest,
    escapeHtml,
    formatCategoryLabel,
    formatDateTime,
    formatErrorDetails,
    formatRelative,
    localDateTimeInputToIso,
    showToast,
    toLocalDateTimeInputValue,
} from './api.js';
import { bindTabs, confirmDialog, emptyState, errorState, skeletonBlock, withBusy } from './ui.js';
import { setCount } from './admin-shared.js';

const CATEGORIES = [
    { value: 'general_announcement', icon: 'bi-megaphone', tone: 'navy' },
    { value: 'service_advisory', icon: 'bi-exclamation-triangle', tone: 'warning' },
    { value: 'delayed_trip', icon: 'bi-hourglass-split', tone: 'warning' },
    { value: 'cancelled_trip', icon: 'bi-x-octagon', tone: 'danger' },
    { value: 'schedule_change', icon: 'bi-calendar-event', tone: 'success' },
    { value: 'route_change', icon: 'bi-signpost-split', tone: 'brand' },
];
const catMeta = (c) => CATEGORIES.find((x) => x.value === c) || CATEGORIES[0];

const PANES = {
    published: { el: 'ann-pane-published', empty: { icon: 'bi-megaphone', title: 'Nothing published', text: 'Published announcements show on the public site as advisories.' } },
    draft: { el: 'ann-pane-draft', empty: { icon: 'bi-file-earmark-text', title: 'No drafts', text: 'Save an announcement as a draft to finish it later.' } },
    archived: { el: 'ann-pane-archived', empty: { icon: 'bi-archive', title: 'Archive is empty', text: 'Archived announcements are kept here for reference.' } },
};

export function createAnnouncementsModule(ctx) {
    let items = [];
    let routes = null;

    bindTabs(document.getElementById('ann-tabs'));
    document.getElementById('btn-new-announcement').addEventListener('click', () => openEditor(null));

    async function load({ silent = false } = {}) {
        if (!silent) Object.values(PANES).forEach((p) => { document.getElementById(p.el).innerHTML = `<div class="p-4">${skeletonBlock(4)}</div>`; });
        try {
            const res = await apiRequest('/admin/announcements?per_page=100');
            items = res.data || [];
        } catch (err) {
            Object.values(PANES).forEach((p) => { document.getElementById(p.el).innerHTML = errorState(formatErrorDetails(err)); });
            throw err;
        }
        render();
    }

    function render() {
        Object.entries(PANES).forEach(([status, pane]) => {
            const list = items
                .filter((a) => a.status === status)
                .sort((a, b) => String(b.published_at || b.updated_at || b.created_at).localeCompare(String(a.published_at || a.updated_at || a.created_at)));
            setCount(`ann-count-${status}`, list.length);
            const el = document.getElementById(pane.el);
            el.innerHTML = list.length
                ? list.map(cardHtml).join('')
                : emptyState({
                    ...pane.empty,
                    action: status === 'archived' ? '' : '<button class="btn btn-brand btn-sm" data-new><i class="bi bi-plus-lg"></i>New announcement</button>',
                });
            el.querySelector('[data-new]')?.addEventListener('click', () => openEditor(null));
            el.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => openEditor(byId(b.getAttribute('data-edit')))));
            el.querySelectorAll('[data-status]').forEach((b) => b.addEventListener('click', () => changeStatus(byId(b.getAttribute('data-id')), b.getAttribute('data-status'))));
            el.querySelectorAll('[data-delete]').forEach((b) => b.addEventListener('click', () => remove(byId(b.getAttribute('data-delete')))));
        });
    }

    const byId = (id) => items.find((a) => a.id === id);

    function cardHtml(a) {
        const m = catMeta(a.category);
        const expired = a.expires_at && new Date(a.expires_at).getTime() < Date.now();
        const when = a.status === 'published' && a.published_at
            ? `Published ${formatRelative(a.published_at)}`
            : `Updated ${formatRelative(a.updated_at || a.created_at)}`;
        const menu = [];
        if (a.status === 'published') {
            menu.push(`<li><button class="dropdown-item" data-id="${escapeHtml(a.id)}" data-status="draft"><i class="bi bi-eye-slash"></i>Unpublish (move to drafts)</button></li>`);
            menu.push(`<li><button class="dropdown-item" data-id="${escapeHtml(a.id)}" data-status="archived"><i class="bi bi-archive"></i>Archive</button></li>`);
        } else if (a.status === 'draft') {
            menu.push(`<li><button class="dropdown-item" data-id="${escapeHtml(a.id)}" data-status="archived"><i class="bi bi-archive"></i>Archive</button></li>`);
            menu.push('<li><hr class="dropdown-divider"></li>');
            menu.push(`<li><button class="dropdown-item text-danger" data-delete="${escapeHtml(a.id)}"><i class="bi bi-trash"></i>Delete</button></li>`);
        } else {
            menu.push(`<li><button class="dropdown-item" data-id="${escapeHtml(a.id)}" data-status="draft"><i class="bi bi-arrow-counterclockwise"></i>Restore to drafts</button></li>`);
            menu.push('<li><hr class="dropdown-divider"></li>');
            menu.push(`<li><button class="dropdown-item text-danger" data-delete="${escapeHtml(a.id)}"><i class="bi bi-trash"></i>Delete permanently</button></li>`);
        }
        return `
            <article class="rt-ann">
                <span class="rt-attn-ico is-${m.tone === 'navy' || m.tone === 'brand' ? '' : m.tone}"><i class="bi ${m.icon}"></i></span>
                <div class="rt-ann-main">
                    <div class="d-flex align-items-center gap-2 flex-wrap">
                        <span class="rt-tag is-${m.tone}">${escapeHtml(formatCategoryLabel(a.category))}</span>
                        ${expired && a.status === 'published' ? '<span class="rt-tag is-danger">Expired · hidden from public</span>' : ''}
                    </div>
                    <h3 class="rt-ann-title">${escapeHtml(a.title)}</h3>
                    <p class="rt-ann-body">${escapeHtml(a.content)}</p>
                    <div class="rt-ann-meta">
                        <span><i class="bi bi-signpost-split"></i>${a.route ? escapeHtml(a.route.name || a.route.route_code) : 'All routes'}${a.trip ? ` · ${escapeHtml(a.trip.trip_code)}` : ''}</span>
                        <span title="${escapeHtml(formatDateTime(a.published_at || a.updated_at || a.created_at))}"><i class="bi bi-clock"></i>${escapeHtml(when)}</span>
                        ${a.expires_at ? `<span><i class="bi bi-hourglass-bottom"></i>${expired ? 'Expired' : 'Expires'} ${escapeHtml(formatDateTime(a.expires_at))}</span>` : ''}
                        ${a.created_by ? `<span><i class="bi bi-person"></i>${escapeHtml(a.created_by.full_name)}</span>` : ''}
                    </div>
                </div>
                <div class="rt-ann-actions">
                    ${a.status === 'draft' ? `<button class="btn btn-brand btn-sm" data-id="${escapeHtml(a.id)}" data-status="published"><i class="bi bi-send"></i>Publish</button>` : ''}
                    <button class="btn btn-secondary btn-sm" data-edit="${escapeHtml(a.id)}"><i class="bi bi-pencil"></i>Edit</button>
                    <div class="dropdown">
                        <button class="btn btn-icon btn-sm btn-secondary" data-bs-toggle="dropdown" aria-expanded="false" aria-label="More actions"><i class="bi bi-three-dots"></i></button>
                        <ul class="dropdown-menu dropdown-menu-end">${menu.join('')}</ul>
                    </div>
                </div>
            </article>`;
    }

    async function changeStatus(a, status) {
        if (!a) return;
        const copy = {
            published: { title: 'Publish announcement?', body: 'It appears on the public site immediately.', label: 'Publish', tone: 'primary', toast: 'Announcement published.' },
            draft: a.status === 'published'
                ? { title: 'Unpublish announcement?', body: 'It is removed from the public site and moved to drafts.', label: 'Unpublish', tone: 'primary', toast: 'Moved to drafts.' }
                : { title: 'Restore to drafts?', body: 'You can edit and publish it again from Drafts.', label: 'Restore', tone: 'primary', toast: 'Restored to drafts.' },
            archived: { title: 'Archive announcement?', body: a.status === 'published' ? 'It is removed from the public site and kept in the archive.' : 'It is kept in the archive for reference.', label: 'Archive', tone: 'primary', toast: 'Announcement archived.' },
        }[status];
        const ok = await confirmDialog({
            title: copy.title,
            bodyHtml: `<div class="rt-confirm-summary mb-2"><strong>${escapeHtml(a.title)}</strong></div><p class="mb-0 rt-small rt-muted">${copy.body}</p>`,
            confirmLabel: copy.label,
            tone: copy.tone,
        });
        if (!ok) return;
        try {
            await apiRequest(`/admin/announcements/${encodeURIComponent(a.id)}/status`, { method: 'PATCH', body: { status } });
            showToast(copy.toast);
            await load({ silent: true });
            ctx.onDataMutated();
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    }

    async function remove(a) {
        if (!a) return;
        const ok = await confirmDialog({
            title: 'Delete announcement?',
            bodyHtml: `<div class="rt-confirm-summary mb-2"><strong>${escapeHtml(a.title)}</strong></div><p class="mb-0 rt-small rt-muted">This cannot be undone. The deletion is recorded in the audit log.</p>`,
            confirmLabel: 'Delete',
            tone: 'danger',
        });
        if (!ok) return;
        try {
            await apiRequest(`/admin/announcements/${encodeURIComponent(a.id)}`, { method: 'DELETE' });
            showToast('Announcement deleted.');
            await load({ silent: true });
        } catch (err) {
            showToast(formatErrorDetails(err), 'danger');
        }
    }

    async function openEditor(a) {
        const isEdit = Boolean(a);
        if (!routes) {
            try {
                routes = (await apiRequest('/admin/routes?per_page=50')).data || [];
            } catch (err) {
                showToast(formatErrorDetails(err), 'danger');
                return;
            }
        }
        const body = ctx.openModal(isEdit ? 'Edit announcement' : 'New announcement', `
            <form novalidate>
                <div class="mb-3">
                    <span class="form-label d-block">Type</span>
                    <div class="rt-choices">
                        ${CATEGORIES.map((c, i) => `
                            <div class="rt-choice">
                                <input type="radio" name="category" id="ann-cat-${i}" value="${c.value}" ${(a?.category || 'general_announcement') === c.value ? 'checked' : ''}>
                                <label for="ann-cat-${i}"><i class="bi ${c.icon}"></i>${escapeHtml(formatCategoryLabel(c.value))}</label>
                            </div>`).join('')}
                    </div>
                </div>
                <div class="mb-3">
                    <label class="form-label" for="ann-title">Title</label>
                    <input type="text" id="ann-title" name="title" class="form-control" required minlength="3" maxlength="200" value="${escapeHtml(a?.title || '')}" placeholder="e.g. Heavy rain advisory along Maco–Tagum">
                </div>
                <div class="mb-3">
                    <label class="form-label" for="ann-content">Message</label>
                    <textarea id="ann-content" name="content" class="form-control" rows="5" required minlength="5" maxlength="4000" placeholder="What passengers need to know">${escapeHtml(a?.content || '')}</textarea>
                    <div class="form-text d-flex justify-content-between"><span>Shown in full when a passenger opens the advisory.</span><span data-chars></span></div>
                </div>
                <div class="rt-form-grid">
                    <div>
                        <label class="form-label" for="ann-route">Applies to</label>
                        <select id="ann-route" name="route_id" class="form-select">
                            <option value="">All routes</option>
                            ${routes.map((r) => `<option value="${escapeHtml(r.id)}" ${a?.route?.id === r.id ? 'selected' : ''}>${escapeHtml(r.name)}</option>`).join('')}
                        </select>
                    </div>
                    <div>
                        <label class="form-label" for="ann-exp">Expires <span class="rt-optional">(optional)</span></label>
                        <input type="datetime-local" id="ann-exp" name="expires_at" class="form-control" value="${a?.expires_at ? escapeHtml(toLocalDateTimeInputValue(a.expires_at)) : ''}">
                        <div class="form-text">Hidden from the public site after this time.</div>
                    </div>
                </div>
                ${a?.trip ? `<div class="rt-callout is-info mt-3"><i class="bi bi-link-45deg"></i><div>Linked to trip <strong>${escapeHtml(a.trip.trip_code)}</strong>. The link is kept.</div></div>` : ''}
                <div class="rt-form-actions">
                    <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
                    ${isEdit
                        ? `<button type="submit" class="btn btn-primary" data-submit-status="${escapeHtml(a.status)}">Save changes</button>`
                        : `<button type="submit" class="btn btn-secondary" data-submit-status="draft">Save as draft</button>
                           <button type="submit" class="btn btn-brand" data-submit-status="published"><i class="bi bi-send"></i>Publish now</button>`}
                </div>
            </form>`, { size: 'lg', subtitle: isEdit ? `Status: ${a.status}` : 'Passengers see published announcements on the public site.' });

        const form = body.querySelector('form');
        const chars = body.querySelector('[data-chars]');
        const content = body.querySelector('#ann-content');
        const paintChars = () => { chars.textContent = `${content.value.length} / 4000`; };
        content.addEventListener('input', paintChars);
        paintChars();

        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (!form.reportValidity()) return;
            const fd = new FormData(form);
            const status = e.submitter?.getAttribute('data-submit-status') || 'draft';
            const payload = {
                title: String(fd.get('title')).trim(),
                content: String(fd.get('content')).trim(),
                category: fd.get('category'),
                status,
                route_id: fd.get('route_id') || null,
                trip_id: a?.trip?.id || null,
                expires_at: fd.get('expires_at') ? localDateTimeInputToIso(fd.get('expires_at')) : null,
            };
            await withBusy(e.submitter, async () => {
                try {
                    await apiRequest(isEdit ? `/admin/announcements/${encodeURIComponent(a.id)}` : '/admin/announcements', {
                        method: isEdit ? 'PUT' : 'POST',
                        body: payload,
                    });
                    ctx.closeModal();
                    showToast(isEdit ? 'Announcement updated.' : (status === 'published' ? 'Announcement published.' : 'Draft saved.'));
                    await load({ silent: true });
                    ctx.onDataMutated();
                } catch (err) {
                    showToast(formatErrorDetails(err), 'danger');
                }
            });
        });
    }

    return { load };
}
