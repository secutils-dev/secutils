// Preserve the app's typed API; glyphs and rendering are shared with HTML tools.
// The markup comes from the fixed glyph table only, so it is safe for `innerHTML`.
export { ICONS, icon } from '../../../shared/icons.js';
import { ICONS } from '../../../shared/icons.js';
import { icon } from '../../../shared/icons.js';
/** A glyph name of the shared icon table. */
export type IconName = keyof typeof ICONS;

// The existing EUI refresh path sits in the same 16px viewport as the base glyph; size is in glyph pixels.
const syncMark = (y: number, size = 6) =>
    `<g class="tree-sync-mark" transform="translate(${(16 - size) / 2} ${y}) scale(${size / 16})">${ICONS.refresh}</g>`;
const composite = (paths: string) =>
    `<svg class="eui-icon" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">${paths}</svg>`;

/** EUI copy squares with a font-independent Markdown M and down arrow inside the front square. */
export function copyMarkdownIcon() {
    // The front square's interior is [6, 14] × [2, 10]. Center the mark at (10, 6).
    const markdown =
        '<g class="mars-markdown-mark"><path d="M6.5 7.75v-3.5h1L8.5 5.5l1-1.25h1v3.5h-1v-2l-1 1.25-1-1.25v2z"/><path d="M12.25 7.75 11 6.25h.75v-2h1v2h.75z"/></g>';
    return composite(ICONS.copy + markdown);
}

/** GitHub mark with a lock overlay for folders that cannot publish changes. */
export function githubIcon(readOnly: boolean) {
    const mark = `<g transform="scale(.5)">${ICONS.logoGithub}</g>`;
    const lock = `<rect x="8.5" y="8" width="7.5" height="8" rx="2" fill="var(--surface)"/><g class="tree-github-lock" transform="translate(8.75 8.5) scale(.44)">${ICONS.lock}</g>`;
    return composite(mark + (readOnly ? lock : ''));
}

/** Returns a document glyph with an optional static Sync mark inside its single viewport. */
export function documentIcon(synced = false) {
    return synced ? composite(ICONS.document + syncMark(7)) : icon('document');
}

/**
 * Returns one SVG viewport for a folder. `synced` adds a static Sync mark inside the glyph.
 * `preferred` marks the default destination with a star instead, even when it is synced.
 */
export function folderIcon(open: boolean, preferred = false, synced = false) {
    const name = open ? 'folderOpen' : 'folder';
    // The open folder has less interior space. Keep the smaller mark at the same center (8, 10).
    if (!preferred) return synced ? composite(ICONS[name] + syncMark(open ? 7.5 : 6, open ? 5 : 6)) : icon(name);
    // Both paths share a viewport and rasterization transform at fractional zoom.
    return `<svg class="eui-icon" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">${ICONS[name]}<g class="tree-default-star" transform="translate(5 ${open ? 7 : 6}) scale(0.375)">${ICONS.starFill}</g></svg>`;
}
