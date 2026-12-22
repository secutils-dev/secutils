// Preview document navigation. The sidebar supplies its rendered rows and activation flow,
// so sorting, collapsed folders, search passages, and persistence keep their existing semantics.
// Bare arrows belong to the reader only when no editor, selection, overlay, or widget owns them.
import * as app from '../app.ts';
import * as viewer from '../doc/viewer.js';
import { $ } from '../ui/ui.ts';

/**
 * Installs previous/next controls and Preview shortcuts. Returns the sidebar's render hook.
 * Navigation stops at the ends and ignores repeated requests while an activation is pending.
 * A failed activation keeps the current document and reports a fixed error message.
 */
export function createDocumentNavigation(tree: HTMLElement, activate: (row: HTMLElement) => Promise<void>) {
    const controls = $('documentNavigation');
    const previous = $('previousDocument');
    const next = $('nextDocument');
    const status = $('documentNavigationStatus');
    let busy = false;
    const neighbor = (direction: -1 | 1) => {
        const rows = [...tree.querySelectorAll<HTMLElement>('.tree-row[data-kind="doc"]')];
        const index = rows.findIndex((row) => row.dataset.id === app.state.currentId);
        return index < 0 ? undefined : rows[index + direction];
    };
    const render = () => {
        controls.hidden = !app.state.currentId;
        for (const [button, direction, label, key] of [
            [previous, -1, 'Previous document', '←'],
            [next, 1, 'Next document', '→'],
        ] as const) {
            const row = neighbor(direction);
            const name = app.node(row?.dataset.id ?? null)?.name;
            button.setAttribute('aria-disabled', String(busy || !name));
            button.dataset.tooltip = name ? `${label}: ${name} (${key})` : `${label} (${key})`;
        }
    };
    const navigate = async (direction: -1 | 1) => {
        const row = neighbor(direction);
        if (busy || !row || viewer.getViewMode() !== 'preview') return;
        busy = true;
        render();
        try {
            await activate(row);
            if (app.state.currentId === row.dataset.id) status.textContent = app.current()?.name ?? '';
        } catch {
            viewer.toast('Could not open the document. Your current document is retained.');
        } finally {
            busy = false;
            render();
        }
    };
    previous.addEventListener('click', () => void navigate(-1));
    next.addEventListener('click', () => void navigate(1));
    document.addEventListener('keydown', (event) => {
        if (
            !['ArrowLeft', 'ArrowRight'].includes(event.key) ||
            event.defaultPrevented ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey ||
            event.shiftKey ||
            event.isComposing ||
            viewer.getViewMode() !== 'preview' ||
            viewer.isEditing() ||
            !window.getSelection()?.isCollapsed ||
            document.querySelector(
                'dialog:modal, :popover-open, #marsMenu:not([hidden]), #blockMenu:not([hidden]), .cm-composer',
            )
        )
            return;
        const target = event.target;
        if (!(target instanceof HTMLElement)) return;
        // Header and sidebar controls keep native/widget keys. The navigation buttons are
        // the sole exception, so a keyboard reader can continue after reaching either end.
        if (!controls.contains(target)) {
            if (target !== document.body && !$('previewPane').contains(target)) return;
            if (
                target.closest(
                    'a[href], button, input, textarea, select, summary, [contenteditable]:not([contenteditable="false"]), pre, table, .su-diagram, .su-mermaid, [role="slider"], [role="menu"], [role="tree"]',
                )
            )
                return;
        }
        const direction = event.key === 'ArrowLeft' ? -1 : 1;
        if (busy || !neighbor(direction)) return;
        event.preventDefault();
        void navigate(direction);
    });
    return render;
}
