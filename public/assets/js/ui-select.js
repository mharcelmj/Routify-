/**
 * Styled dropdowns for every <select> on the site.
 *
 * The native <select> stays in the DOM as the source of truth: forms, `select.value`,
 * `change` listeners and validation keep working unchanged. A button ("trigger") is
 * shown in its place and opens a listbox styled like the rest of Routify.
 *
 * - Options added/removed/disabled later (e.g. greyed-out buses) are picked up through
 *   a MutationObserver, and setting `select.value` from code updates the trigger.
 * - Disabled options are shown greyed out and cannot be chosen. Text after " — " in a
 *   disabled option ("Bus 101 — already dispatched") is shown as a small reason.
 * - Keyboard: Enter/Space/Arrows open, Arrows/Home/End move, Enter selects, Esc closes,
 *   typing jumps to the first matching option.
 * - Opt out with <select data-native>. Multi-selects and list boxes are left alone.
 */

const VALUE_DESC = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
const INDEX_DESC = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex');
const enhanced = new WeakMap();
let uid = 0;
let openDd = null;

function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function eligible(select) {
    return select instanceof HTMLSelectElement
        && !select.multiple
        && !(select.size > 1)
        && !select.hasAttribute('data-native')
        && !enhanced.has(select);
}

function splitLabel(opt) {
    const text = (opt.label || opt.textContent || '').trim();
    if (opt.disabled) {
        const i = text.indexOf(' — ');
        if (i > 0) return { main: text.slice(0, i), note: text.slice(i + 3) };
    }
    return { main: text, note: '' };
}

class Dropdown {
    constructor(select) {
        this.select = select;
        this.id = `rt-dd-${++uid}`;
        this.active = -1;
        this.typed = '';
        this.typedAt = 0;

        const trigger = document.createElement('button');
        trigger.type = 'button';
        trigger.id = `${this.id}-btn`;
        trigger.setAttribute('aria-haspopup', 'listbox');
        trigger.setAttribute('aria-expanded', 'false');
        trigger.innerHTML = '<span class="rt-dd-value"></span>';
        this.trigger = trigger;

        const menu = document.createElement('div');
        menu.className = 'rt-dd-menu';
        menu.id = `${this.id}-menu`;
        menu.setAttribute('role', 'listbox');
        menu.hidden = true;
        this.menu = menu;
        trigger.setAttribute('aria-controls', menu.id);

        select.classList.add('rt-dd-native');
        select.tabIndex = -1;
        select.setAttribute('aria-hidden', 'true');
        select.after(trigger);

        this.field = select.closest('.rt-stop-field');
        this.bindLabel();
        this.patchValue();
        this.bindEvents();
        this.sync();
    }

    bindLabel() {
        const s = this.select;
        let label = s.id ? document.querySelector(`label[for="${CSS.escape(s.id)}"]`) : null;
        if (!label) label = s.closest('label');
        if (label) {
            if (!label.id) label.id = `${this.id}-lbl`;
            this.trigger.setAttribute('aria-labelledby', `${label.id} ${this.trigger.id}`);
            this.menu.setAttribute('aria-labelledby', label.id);
            label.addEventListener('click', (e) => {
                if (e.target.closest('button') === this.trigger) return;
                e.preventDefault();
                this.trigger.focus();
            });
        } else if (s.getAttribute('aria-label')) {
            this.trigger.setAttribute('aria-label', s.getAttribute('aria-label'));
            this.menu.setAttribute('aria-label', s.getAttribute('aria-label'));
        }
    }

    /** Make `select.value = x` and `select.selectedIndex = n` refresh the trigger. */
    patchValue() {
        const self = this;
        Object.defineProperty(this.select, 'value', {
            configurable: true,
            get() { return VALUE_DESC.get.call(this); },
            set(v) { VALUE_DESC.set.call(this, v); self.queueSync(); },
        });
        Object.defineProperty(this.select, 'selectedIndex', {
            configurable: true,
            get() { return INDEX_DESC.get.call(this); },
            set(v) { INDEX_DESC.set.call(this, v); self.queueSync(); },
        });
    }

    bindEvents() {
        const { select, trigger, menu } = this;
        new MutationObserver(() => this.queueSync()).observe(select, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: ['disabled', 'label', 'selected', 'hidden', 'class', 'required', 'aria-label'],
        });
        select.addEventListener('change', () => this.queueSync());
        select.addEventListener('rt:options', () => this.queueSync());
        select.addEventListener('focus', () => trigger.focus());
        select.addEventListener('invalid', (e) => {
            e.preventDefault();
            trigger.classList.add('is-invalid');
            trigger.focus();
        });
        select.form?.addEventListener('reset', () => setTimeout(() => this.sync(), 0));

        trigger.addEventListener('click', () => (this.isOpen() ? this.close() : this.open()));
        trigger.addEventListener('keydown', (e) => this.onKey(e));
        trigger.addEventListener('blur', () => setTimeout(() => {
            if (this.isOpen() && document.activeElement !== trigger) this.close();
        }, 0));

        // Clicking anywhere on the finder's field (the chevron, the dot, the label) opens it.
        this.field?.addEventListener('click', (e) => {
            if (e.target.closest('button')) return;
            e.preventDefault();
            trigger.focus();
            if (this.isOpen()) this.close(); else this.open();
        });

        // Keep focus on the trigger (so modals' focus traps stay happy).
        menu.addEventListener('mousedown', (e) => e.preventDefault());
        menu.addEventListener('click', (e) => {
            const item = e.target.closest('[data-index]');
            if (!item || item.getAttribute('aria-disabled') === 'true') return;
            this.choose(Number(item.dataset.index));
        });
        menu.addEventListener('mousemove', (e) => {
            const item = e.target.closest('[data-index]');
            if (item && item.getAttribute('aria-disabled') !== 'true') this.setActive(Number(item.dataset.index), false);
        });
    }

    queueSync() {
        if (this.pending) return;
        this.pending = true;
        queueMicrotask(() => { this.pending = false; this.sync(); });
    }

    sync() {
        const { select, trigger } = this;
        const classes = [...select.classList].filter((c) => c !== 'rt-dd-native' && c !== 'is-invalid');
        const bare = !classes.includes('form-select');
        const invalid = trigger.classList.contains('is-invalid') && !select.checkValidity();
        trigger.className = ['rt-dd-trigger', bare ? 'is-bare' : '', ...classes, invalid ? 'is-invalid' : '', this.isOpen() ? 'is-open' : '']
            .filter(Boolean).join(' ');
        if (select.classList.contains('is-invalid')) trigger.classList.add('is-invalid');
        trigger.disabled = select.disabled;
        trigger.hidden = select.hidden;

        const opt = select.options[INDEX_DESC.get.call(select)];
        const valueEl = trigger.querySelector('.rt-dd-value');
        const text = opt ? splitLabel(opt).main : '';
        valueEl.textContent = text || ' ';
        valueEl.classList.toggle('is-placeholder', !opt || opt.value === '');
        if (this.isOpen()) this.renderMenu();
    }

    items() {
        return [...this.select.options].map((o, index) => ({ o, index })).filter(({ o }) => !o.hidden);
    }

    renderMenu() {
        const current = INDEX_DESC.get.call(this.select);
        let html = '';
        let group = null;
        for (const { o, index } of this.items()) {
            const g = o.parentElement instanceof HTMLOptGroupElement ? o.parentElement : null;
            if (g !== group) {
                group = g;
                if (g) html += `<div class="rt-dd-group" role="presentation">${esc(g.label)}</div>`;
            }
            const { main, note } = splitLabel(o);
            const disabled = o.disabled || g?.disabled;
            const cls = ['rt-dd-option', index === current ? 'is-selected' : '', disabled ? 'is-disabled' : '', o.value === '' ? 'is-placeholder' : '', index === this.active ? 'is-active' : '']
                .filter(Boolean).join(' ');
            html += `<div class="${cls}" role="option" id="${this.id}-o${index}" data-index="${index}" aria-selected="${index === current}"${disabled ? ' aria-disabled="true"' : ''}>
                <span class="rt-dd-text">${esc(main || ' ')}${note ? `<small>${esc(note)}</small>` : ''}</span>
                ${index === current ? '<i class="bi bi-check2" aria-hidden="true"></i>' : ''}
            </div>`;
        }
        this.menu.innerHTML = html || '<div class="rt-dd-empty">No options</div>';
        this.updateActiveDescendant();
    }

    isOpen() { return !this.menu.hidden; }

    open() {
        if (this.trigger.disabled) return;
        if (openDd && openDd !== this) openDd.close();
        openDd = this;
        if (!this.menu.isConnected) document.body.appendChild(this.menu);
        const current = INDEX_DESC.get.call(this.select);
        this.active = this.isEnabled(current) ? current : this.step(-1, 1);
        this.menu.hidden = false;
        this.trigger.setAttribute('aria-expanded', 'true');
        this.trigger.classList.add('is-open');
        this.field?.classList.add('is-open');
        this.renderMenu();
        this.position();
        this.scrollActive();
        Dropdown.listen(true);
    }

    close() {
        if (!this.isOpen()) return;
        this.menu.hidden = true;
        this.trigger.setAttribute('aria-expanded', 'false');
        this.trigger.removeAttribute('aria-activedescendant');
        this.trigger.classList.remove('is-open');
        this.field?.classList.remove('is-open');
        if (openDd === this) { openDd = null; Dropdown.listen(false); }
    }

    position() {
        const r = this.trigger.getBoundingClientRect();
        if (!this.trigger.isConnected || (r.width === 0 && r.height === 0) || r.bottom < 0 || r.top > window.innerHeight) {
            this.close();
            return;
        }
        const anchor = this.field ? this.field.getBoundingClientRect() : r;
        const menu = this.menu;
        const width = Math.max(anchor.width, 200);
        menu.style.minWidth = `${width}px`;
        menu.style.maxWidth = `${Math.max(width, Math.min(420, window.innerWidth - 16))}px`;
        menu.style.maxHeight = '';
        const below = window.innerHeight - anchor.bottom - 12;
        const above = anchor.top - 12;
        const natural = Math.min(menu.scrollHeight, 320);
        const up = natural > below && above > below;
        const room = Math.max(120, up ? above : below);
        menu.style.maxHeight = `${Math.min(320, room)}px`;
        const h = Math.min(menu.offsetHeight, room);
        let left = anchor.left;
        const w = menu.offsetWidth;
        if (left + w > window.innerWidth - 8) left = Math.max(8, window.innerWidth - 8 - w);
        menu.style.left = `${left}px`;
        menu.style.top = `${up ? anchor.top - h - 4 : anchor.bottom + 4}px`;
        menu.classList.toggle('is-up', up);
    }

    isEnabled(index) {
        const o = this.select.options[index];
        return !!o && !o.disabled && !o.hidden && !(o.parentElement instanceof HTMLOptGroupElement && o.parentElement.disabled);
    }

    /** Next enabled option index from `from` in direction `dir` (from=-1 with dir=1 → first). */
    step(from, dir) {
        const n = this.select.options.length;
        for (let i = from + dir; i >= 0 && i < n; i += dir) if (this.isEnabled(i)) return i;
        return from >= 0 && this.isEnabled(from) ? from : -1;
    }

    setActive(index, scroll = true) {
        if (index < 0 || index === this.active) return;
        this.menu.querySelector('.rt-dd-option.is-active')?.classList.remove('is-active');
        this.active = index;
        this.menu.querySelector(`[data-index="${index}"]`)?.classList.add('is-active');
        this.updateActiveDescendant();
        if (scroll) this.scrollActive();
    }

    updateActiveDescendant() {
        if (this.isOpen() && this.active >= 0) this.trigger.setAttribute('aria-activedescendant', `${this.id}-o${this.active}`);
    }

    scrollActive() {
        this.menu.querySelector('.rt-dd-option.is-active')?.scrollIntoView({ block: 'nearest' });
    }

    choose(index) {
        if (!this.isEnabled(index)) return;
        const changed = INDEX_DESC.get.call(this.select) !== index;
        INDEX_DESC.set.call(this.select, index);
        this.close();
        this.trigger.classList.remove('is-invalid');
        this.sync();
        if (changed) {
            this.select.dispatchEvent(new Event('input', { bubbles: true }));
            this.select.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }

    typeahead(key) {
        const now = Date.now();
        this.typed = now - this.typedAt > 700 ? key : this.typed + key;
        this.typedAt = now;
        const q = this.typed.toLowerCase();
        const opts = [...this.select.options];
        const start = this.isOpen() ? this.active : INDEX_DESC.get.call(this.select);
        const order = [...opts.slice(start + 1), ...opts.slice(0, start + 1)];
        const match = (this.typed.length > 1 ? opts : order)
            .find((o) => this.isEnabled(o.index) && splitLabel(o).main.toLowerCase().startsWith(q));
        if (!match) return;
        if (this.isOpen()) this.setActive(match.index);
        else this.choose(match.index);
    }

    onKey(e) {
        const open = this.isOpen();
        switch (e.key) {
            case 'ArrowDown':
            case 'ArrowUp':
                e.preventDefault();
                if (!open || e.altKey) { open ? this.close() : this.open(); return; }
                this.setActive(this.step(this.active, e.key === 'ArrowDown' ? 1 : -1));
                return;
            case 'Home':
            case 'End':
                if (!open) return;
                e.preventDefault();
                this.setActive(e.key === 'Home' ? this.step(-1, 1) : this.step(this.select.options.length, -1));
                return;
            case 'PageDown':
            case 'PageUp':
                if (!open) return;
                e.preventDefault();
                for (let i = 0, a = this.active; i < 8; i += 1) a = this.step(a, e.key === 'PageDown' ? 1 : -1), this.setActive(a);
                return;
            case 'Enter':
            case ' ':
                if (e.key === ' ' && open && Date.now() - this.typedAt < 700) { e.preventDefault(); this.typeahead(' '); return; }
                e.preventDefault();
                if (open) this.choose(this.active); else this.open();
                return;
            case 'Escape':
                if (open) { e.preventDefault(); e.stopPropagation(); this.close(); }
                return;
            case 'Tab':
                if (open) this.close();
                return;
            default:
                if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
                    e.preventDefault();
                    this.typeahead(e.key);
                }
        }
    }

    static listen(on) {
        const fn = on ? 'addEventListener' : 'removeEventListener';
        document[fn]('pointerdown', Dropdown.onOutside, true);
        window[fn]('scroll', Dropdown.onScroll, true);
        window[fn]('resize', Dropdown.onScroll);
    }

    static onOutside(e) {
        if (!openDd) return;
        if (openDd.menu.contains(e.target) || openDd.trigger.contains(e.target) || openDd.field?.contains(e.target)) return;
        openDd.close();
    }

    static onScroll(e) {
        if (!openDd || (e && e.target === openDd.menu)) return;
        if (openDd.raf) return;
        openDd.raf = requestAnimationFrame(() => {
            if (!openDd) return;
            openDd.raf = 0;
            openDd.position();
        });
    }
}

/** Enhance every eligible <select> inside `root` (default: the whole page). */
export function enhanceSelects(root = document) {
    const list = root instanceof HTMLSelectElement ? [root] : root.querySelectorAll?.('select') || [];
    list.forEach((s) => { if (eligible(s)) enhanced.set(s, new Dropdown(s)); });
}

function boot() {
    enhanceSelects(document);
    new MutationObserver((records) => {
        for (const r of records) {
            r.addedNodes.forEach((n) => {
                if (n.nodeType !== 1) return;
                if (n.tagName === 'SELECT') enhanceSelects(n);
                else if (n.querySelector?.('select')) enhanceSelects(n);
            });
        }
    }).observe(document.body, { childList: true, subtree: true });
    // Close an open dropdown when a modal, drawer or menu closes around it.
    ['hide.bs.modal', 'hide.bs.offcanvas', 'hide.bs.dropdown'].forEach((ev) => document.addEventListener(ev, () => openDd?.close()));
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
else boot();
