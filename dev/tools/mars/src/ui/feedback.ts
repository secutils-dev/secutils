// Native EuiToolTip / EuiCopy behavior without React or a tooltip dependency.
//
// Owns the one tooltip of the page. Hover and focus tooltips take their text from `data-tooltip`.
// The text is set as text content, never as markup. `installTooltips` moves the `title` of icon
// buttons to `data-tooltip`, so the browser shows no second, native tooltip.

// The visible tooltip, its anchor, the pending show or hide timer, and the `aria-describedby`
// value that the anchor had before.
let tip: HTMLDivElement | null = null,
    anchor: HTMLElement | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let refreshTimer: ReturnType<typeof setInterval> | undefined;
let describedBy: string | null = null,
    installed = false;
// Elements whose `title` or `aria-label` becomes a tooltip.
const ICON_BUTTON =
    '.icon-btn, .su-header-btn, .su-dialog-close, .tree-more, .tree-connection, button[aria-label][title]';
const REFRESH_MS = 1_000;

/** Removes the tooltip, cancels a pending show, and restores `aria-describedby` on the anchor. */
export function hideTooltip() {
    clearTimeout(timer);
    clearInterval(refreshTimer);
    if (anchor) {
        if (describedBy === null) anchor.removeAttribute('aria-describedby');
        else anchor.setAttribute('aria-describedby', describedBy);
    }
    if (tip?.matches(':popover-open')) tip.hidePopover();
    tip?.remove();
    tip = null;
    anchor = null;
    describedBy = null;
}
// Centers the tooltip above the anchor, or below it when there is no room, 8px inside the viewport.
function position() {
    if (!tip || !anchor?.isConnected) {
        hideTooltip();
        return;
    }
    const rect = anchor.getBoundingClientRect(),
        box = tip.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left + rect.width / 2 - box.width / 2, innerWidth - box.width - 8));
    const below = rect.top - box.height - 8 < 8;
    tip.dataset.side = below ? 'bottom' : 'top';
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(below ? Math.min(innerHeight - box.height - 8, rect.bottom + 8) : rect.top - box.height - 8)}px`;
    tip.style.setProperty(
        '--tooltip-arrow-x',
        `${Math.max(8, Math.min(box.width - 8, rect.left + rect.width / 2 - left))}px`,
    );
}
/**
 * Shows a tooltip on `element` at once and replaces a visible one.
 * A text provider is read on open and once per second while the tooltip is visible.
 * `duration` hides it after that many milliseconds. 0 keeps it until `hideTooltip()`.
 * A detached element has no effect.
 */
export function showTooltip(element: HTMLElement, content: string | (() => string), duration = 0) {
    if (!element.isConnected) return;
    hideTooltip();
    anchor = element;
    describedBy = element.getAttribute('aria-describedby');
    tip = document.createElement('div');
    tip.id = 'marsTooltip';
    tip.className = 'su-tooltip';
    const text = typeof content === 'function' ? content() : content;
    tip.textContent = text;
    tip.setAttribute('role', 'tooltip');
    tip.setAttribute('popover', 'manual');
    if (element.hasAttribute('data-tooltip-help')) {
        tip.classList.add('su-tooltip-interactive');
        tip.addEventListener('pointerenter', () => clearTimeout(timer));
        tip.addEventListener('pointerleave', () => {
            if (!element.matches(':focus-within, :hover')) timer = setTimeout(hideTooltip, 150);
        });
    }
    // A tooltip that repeats the label is hidden from assistive technology. Other text is linked
    // as a description.
    const label = element.getAttribute('aria-label') ?? element.textContent?.trim() ?? '';
    if (label.includes(text)) tip.setAttribute('aria-hidden', 'true');
    else element.setAttribute('aria-describedby', `${describedBy ? describedBy + ' ' : ''}${tip.id}`);
    (element.closest('dialog') ?? document.body).append(tip);
    tip.showPopover();
    position();
    if (typeof content === 'function')
        refreshTimer = setInterval(() => {
            if (!tip || !element.isConnected || document.hidden) return hideTooltip();
            const text = content();
            if (tip.textContent === text) return;
            tip.textContent = text;
            position();
        }, REFRESH_MS);
    if (duration) timer = setTimeout(hideTooltip, duration);
}
/** Shows a short confirmation on the control that copied something. It hides after 1800 ms. */
export const copyFeedback = (element: HTMLElement, text = 'Copied') => showTooltip(element, text, 1800);

// Turns the `title` of an icon button into `data-tooltip`, and makes sure the button has an `aria-label`.
function migrate(element: Element) {
    if (!(element instanceof HTMLElement) || !element.matches(ICON_BUTTON)) return;
    const title =
        element.getAttribute('title') ??
        (!element.hasAttribute('data-tooltip') ? element.getAttribute('aria-label') : null);
    if (!title) return;
    if (!element.hasAttribute('aria-label')) element.setAttribute('aria-label', title);
    element.dataset.tooltip = title;
    element.removeAttribute('title');
}
/**
 * Installs tooltips for the whole page. Later calls have no effect.
 * It converts current and future icon buttons; a `MutationObserver` watches the body.
 * Delegated listeners show a tooltip after 250 ms of hover or focus. They hide it on leave,
 * Escape, scroll, and page hide. `liveText` can supply a text provider for a particular trigger.
 */
export function installTooltips(liveText?: (element: HTMLElement) => (() => string) | undefined) {
    if (installed) return;
    installed = true;
    for (const element of document.querySelectorAll(ICON_BUTTON)) migrate(element);
    new MutationObserver((records) => {
        for (const record of records) {
            if (record.type === 'attributes') migrate(record.target as Element);
            for (const node of record.addedNodes)
                if (node instanceof Element) {
                    migrate(node);
                    for (const element of node.querySelectorAll(ICON_BUTTON)) migrate(element);
                }
        }
        if (anchor && !anchor.isConnected) hideTooltip();
    }).observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['title', 'aria-label'],
    });
    const target = (event: Event) => (event.target as Element)?.closest<HTMLElement>('[data-tooltip]');
    const enter = (event: Event) => {
        const element = target(event);
        if (!element || anchor === element) return;
        clearTimeout(timer);
        timer = setTimeout(() => showTooltip(element, liveText?.(element) ?? element.dataset.tooltip!), 250);
    };
    const leave = (event: MouseEvent | FocusEvent) => {
        const element = target(event);
        if (
            element &&
            !element.contains(event.relatedTarget as Node | null) &&
            !element.matches(':hover, :focus-within')
        ) {
            if (anchor === element && element.hasAttribute('data-tooltip-help')) timer = setTimeout(hideTooltip, 150);
            else hideTooltip();
        }
    };
    document.addEventListener('pointerover', enter);
    document.addEventListener('focusin', enter);
    document.addEventListener('pointerout', leave);
    document.addEventListener('focusout', leave);
    document.addEventListener('pointerdown', (event) => {
        if (
            anchor?.hasAttribute('data-tooltip-help') &&
            !anchor.contains(event.target as Node) &&
            !tip?.contains(event.target as Node)
        )
            hideTooltip();
    });
    document.addEventListener(
        'keydown',
        (event) => {
            if (event.key !== 'Escape') return;
            if (anchor?.hasAttribute('data-tooltip-help')) {
                event.preventDefault();
                event.stopPropagation();
            }
            hideTooltip();
        },
        true,
    );
    document.addEventListener('scroll', hideTooltip, true);
    window.addEventListener('resize', position);
    window.addEventListener('pagehide', hideTooltip);
}
