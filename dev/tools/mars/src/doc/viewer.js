// Document viewer and editor: rendering, block editing, selection formatting, and review comments.
// The host (main.ts) owns storage, routing, and sharing; see `setHost`.
import { marked } from 'marked';
import { loadEditor } from './editor.js';
import { initDiagrams } from './diagrams.js';
import { snapshot } from '../export/snapshot.ts';
import { validWidth } from '../export/settings.ts';
import { beginInput, cancelInput } from '../io/input.ts';
import { FRONTMATTER_RE, isMarkdownFile, readFileSource } from '../io/source.ts';
import { installTableRanges } from './table-renderer.ts';
import { applyTableLayouts, tableMetadataHtml } from './table-layout.ts';
import { createTableEditor } from './table-editor.ts';
import { readTable, tableCellRange } from './table.ts';
import { download } from '../ui/ui.ts';
import { safeRawHtml, safeRenderedHtml } from './preview-safety.ts';
import { markdownDetails } from './markdown-details.ts';
import { KATEX_CSS_INTEGRITY, KATEX_CSS_URL, KATEX_JS_URL } from './math-assets.ts';

let host = {};
let connectionApplying = false,
    connectionComposing = false;
let connectionDraftBlocked = false;
const connectionEditable = () =>
    !host.readOnly?.() && (!host.connection?.() || ['edit', 'owner'].includes(host.connection().permission));
const connectionReviewEditable = () =>
    !host.readOnly?.() && (!host.connection?.() || host.connection().permission !== 'view');
const connectionOwns = (id) => {
    const c = host.connection?.();
    return (
        !c ||
        id?.startsWith(`${c.participant}:`) ||
        (!id?.includes(':') && (c.permission === 'owner' || c.participant === c.ownerParticipant))
    );
};
const connectionCanDelete = (id) => connectionReviewEditable() && (connectionEditable() || connectionOwns(id));
const connectionCanDeleteThread = (t) =>
    connectionCanDelete(t.id) && (connectionEditable() || t.comments.every((c) => connectionOwns(c.id)));
document.addEventListener(
    'compositionstart',
    () => {
        connectionComposing = true;
    },
    true,
);
document.addEventListener(
    'compositionend',
    () => {
        connectionComposing = false;
    },
    true,
);
export const setHost = (h) => {
    host = h;
};
// Review-changes hooks; see "Review changes hooks" below.
const renderedHooks = [];
const renderedHook = () => {
    for (const fn of renderedHooks) fn();
    applyReveal();
};
let threadHooks = {};
let pendingReveal = null;

const MERMAID_URL = 'https://cdn.jsdelivr.net/npm/@mermaid-js/mermaid-max@13.0.0/dist/mermaid-max.esm.min.mjs';
// Font Awesome labels such as `fa:fa-car`. Mermaid loads a pack only for a diagram that names it.
const MERMAID_ICON_PACKS = {
    fa: 'fa6-solid@1.2.4',
    fas: 'fa6-solid@1.2.4',
    far: 'fa6-regular@1.2.4',
    fab: 'fa6-brands@1.2.6',
};
const TOPOJSON_URL = 'https://esm.sh/topojson-client@3.1.0?bundle';
const MD_FILE_EXT = /\.(md|markdown|txt|mdx)$/i;
const FRONTMATTER_TITLE_RE = /^title:\s*['"]?(.+?)['"]?\s*$/m;

const $ = (id) => document.getElementById(id);
const els = {
    pageHeader: document.querySelector('body > header'),
    previewPane: $('previewPane'),
    previewWrap: $('previewWrap'),
    previewScroll: $('previewScroll'),
    previewArticle: $('previewArticle'),
    emptyState: $('emptyState'),
    loadingState: $('loadingState'),
    editorMount: $('editorMount'),
    docTitle: $('docTitle'),
    docStats: $('docStats'),
    fileInput: $('fileInput'),
    themeToggle: $('themeToggle'),
    skillLink: $('skillLink'),
    openBtn: $('openBtn'),
    viewBtns: Array.from(document.querySelectorAll('.view-btn[data-view]')),
    findBtn: $('findBtn'),
    emptyOpenBtn: $('emptyOpenBtn'),
    emptyWriteBtn: $('emptyWriteBtn'),
    emptyExampleBtn: $('emptyExampleBtn'),
    urlForm: $('urlForm'),
    urlInput: $('urlInput'),
    optionsBtn: $('optionsBtn'),
    optionsPopover: $('optionsPopover'),
    optReadingWidth: $('optReadingWidth'),
    optReadingCustomWrap: $('optReadingCustomWrap'),
    optReadingCustom: $('optReadingCustom'),
    shareBtn: $('shareBtn'),
    shareMenu: $('shareMenu'),
    shortLinkAlert: $('shortLinkAlert'),
    fullscreenBtn: $('fullscreenBtn'),
    fullscreenEnterIcon: $('fullscreenEnterIcon'),
    fullscreenExitIcon: $('fullscreenExitIcon'),
    findBar: $('findBar'),
    findInput: $('findInput'),
    findCount: $('findCount'),
    findPrev: $('findPrev'),
    findNext: $('findNext'),
    findClose: $('findClose'),
    toast: $('toast'),
    toastMsg: $('toastMsg'),
    toastAction: $('toastAction'),
    saveState: $('saveState'),
    optHideDone: $('optHideDone'),
    blockHandle: $('blockHandle'),
    blockAddBtn: $('blockAddBtn'),
    blockGripBtn: $('blockGripBtn'),
    blockDropLine: $('blockDropLine'),
    formatBar: $('formatBar'),
    blockMenu: $('blockMenu'),
    commentsRail: $('commentsRail'),
    railResizer: $('railResizer'),
    commentsBtn: $('commentsBtn'),
    commentsCount: $('commentsCount'),
};

let markdown = '';
let frontmatter = ''; // Stripped before rendering, restored when saving.
let originalSource = null; // Exact loaded Markdown, retained until body/review state changes.
let filename = 'Untitled';
let renderedMarkdown = ''; // Source of the current preview DOM; block ranges are only valid for it.
let savedMarkdown = ''; // Last loaded or saved-to-disk content, for the dirty indicator.
let threads = []; // Review comment threads, stored as a trailing `<!-- su-comments -->` block.
let commentsState = ''; // Serialized `threads`, refreshed by setThreads.
let savedComments = '';
let persistedText = ''; // documentText() last handed to the host for storage.
let persistedName = '';
let fileHandle = null; // File System Access handle (Chromium) for in-place saves.
let fileStamp = 0; // `lastModified` of the file at the last read or write.
let fileConflict = false; // The file changed on disk; autosave stops until an explicit save.
let renderTimer;
let toastTimer;
let viewMode = 'preview'; // 'preview' | 'edit'
const isEdit = () => viewMode === 'edit';
// True while a fragment / ?url= load is in flight; the head-set `su-loading`
// class drives the pre-JS paint, JS takes over from here.
let pendingHydration = document.documentElement.classList.contains('su-loading');
document.documentElement.classList.remove('su-loading');
updatePanes(); // hoisted; mirror the head-set loading class via JS-managed styles

const EXAMPLE_MD = [
    '# Welcome to MARS',
    '',
    'MARS is a **Markdown Annotation & Review System**. Keep your reviews in the sidebar, select text to leave a comment, then **Share** the review with a colleague. Their copy lands in their own sidebar, under **Shared with me**.',
    '',
    '> [!TIP]',
    '> Select any text in this document and click the speech bubble to start a review thread.',
    '',
    '## Features',
    '',
    '- Live preview with GitHub-flavored Markdown (tables, task lists, ~~strikethrough~~)',
    '- ==Highlighted== text via `==marks==`',
    '- Math with KaTeX: inline $E = mc^2$ and display blocks',
    '- Mermaid diagrams rendered to inline SVG',
    '- Interactive GeoJSON / TopoJSON maps and ASCII STL models',
    '- Review threads, folders, short links, and `.md` / `.zip` export',
    '',
    '- [x] Render Markdown',
    '- [ ] Profit',
    '',
    '## Math',
    '',
    'The Gaussian integral:',
    '',
    '$$\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}$$',
    '',
    '## Code',
    '',
    '```js',
    'function greet(name) {',
    '    return `Hello, ${name}!`;',
    '}',
    'console.log(greet("world"));',
    '```',
    '',
    '## Diagram',
    '',
    '```mermaid',
    'flowchart LR',
    '    A[Open Markdown] --> B[Read the preview]',
    '    B --> C{Need to tweak?}',
    '    C -->|Yes| D[Edit source]',
    '    C -->|No| E[Share or Export]',
    '```',
    '',
    '## Map',
    '',
    '```geojson',
    '{"type":"Feature","properties":{"name":"Example region"},"geometry":{"type":"Polygon","coordinates":[[[-90,35],[-90,30],[-85,30],[-85,35],[-90,35]]]}}',
    '```',
    '',
    '## Topology',
    '',
    '```topojson',
    '{"type":"Topology","objects":{"route":{"type":"LineString","arcs":[0]}},"arcs":[[[0,0],[5,10],[10,0]]]}',
    '```',
    '',
    '## 3D model',
    '',
    '```stl',
    'solid corner',
    'facet normal 0 0 1',
    'outer loop',
    'vertex 0 0 0',
    'vertex 1 0 0',
    'vertex 0 1 0',
    'endloop',
    'endfacet',
    'facet normal 0 1 0',
    'outer loop',
    'vertex 0 0 0',
    'vertex 0 0 1',
    'vertex 1 0 0',
    'endloop',
    'endfacet',
    'endsolid corner',
    '```',
    '',
    '## Table',
    '',
    '| Feature                | Status |',
    '|------------------------|--------|',
    '| GFM (GitHub-flavoured) | yes    |',
    '| Syntax highlighting    | yes    |',
    '| Diagrams (Mermaid)     | yes    |',
    '| Math (KaTeX)           | yes    |',
    '',
    '## Quote',
    '',
    '> "The best Markdown is the one you can just read."',
    '',
    'See the [project on GitHub](https://github.com/secutils-dev/secutils) for source and discussions.',
    '',
].join('\n');

(() => {
    const root = document.documentElement;
    const setTheme = (t) => {
        root.setAttribute('data-theme', t);
        try {
            localStorage.setItem('su-tool-theme', t);
        } catch {}
    };
    els.themeToggle.addEventListener('click', () => {
        setTheme(root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
    });
    if (els.skillLink) {
        const p = location.pathname;
        els.skillLink.href = p === '/' || p === '' ? '/llms.txt' : p.replace(/\/$/, '') + '.md';
    }
    try {
        const saved = localStorage.getItem('su-tool-theme');
        if (saved) setTheme(saved);
        else if (window.matchMedia('(prefers-color-scheme: light)').matches) setTheme('light');
    } catch {}
})();

(() => {
    const dlg = $('privacyDialog');
    $('privacyOpen').addEventListener('click', () => dlg.showModal());
    $('privacyClose').addEventListener('click', () => dlg.close());
})();

(() => {
    const dlg = $('creditsDialog');
    $('creditsOpen').addEventListener('click', () => dlg.showModal());
    $('creditsClose').addEventListener('click', () => dlg.close());
})();

// Safari fallback for closedby="any" (Newly Baseline elsewhere; limited in Safari as of Q2 2026).
if (!('closedBy' in HTMLDialogElement.prototype)) {
    for (const dlg of document.querySelectorAll('dialog.su-dialog')) {
        dlg.addEventListener('click', (e) => {
            if (e.target !== dlg) return;
            const r = dlg.getBoundingClientRect();
            if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dlg.close();
        });
    }
}

marked.use({
    gfm: true,
    breaks: false,
    hooks: {
        processAllTokens(tokens) {
            escapeUnmatchedInlineHtml(tokens);
            return tokens;
        },
    },
    extensions: [
        markdownDetails,
        {
            name: 'highlight',
            level: 'inline',
            start(src) {
                return src.indexOf('==');
            },
            tokenizer(src) {
                if (!src.startsWith('==') || this.lexer.state.inRawBlock) return;
                // Parse before HTML splits the delimiters across text nodes. Skip
                // escaped characters and complete code spans when finding the end.
                const delimiters = /\\[\s\S]|`+|==/g;
                delimiters.lastIndex = 2;
                let match;
                while ((match = delimiters.exec(src))) {
                    if (match[0].startsWith('`')) {
                        const code = this.lexer.tokenizer.codespan(src.slice(match.index));
                        if (code) delimiters.lastIndex = match.index + code.raw.length;
                        continue;
                    }
                    if (match[0] !== '==') continue;
                    const text = src.slice(2, match.index);
                    const raw = src.slice(0, match.index + 2);
                    // Consume an empty pair as literal text so its closing marker
                    // cannot become the opener of a later highlight.
                    if (!text.trim()) return { type: 'text', raw, text: raw };
                    return {
                        type: 'highlight',
                        raw,
                        tokens: this.lexer.inlineTokens(text),
                    };
                }
            },
            renderer(token) {
                return `<mark class="su-hl">${this.parser.parseInline(token.tokens)}</mark>`;
            },
        },
    ],
});

const escHTML = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// marked emits the text inside a raw inline block (<code>, <kbd>, <pre>, <script>) unescaped.
// A renderer that escapes or sanitizes raw HTML tags must escape that text too. Otherwise
// `<code><img onerror=...></code>` reaches innerHTML as markup.
function escapeRawBlockText(renderer) {
    const text = renderer.text;
    renderer.text = function (token) {
        return token.escaped && !token.tokens ? escHTML(token.text) : text.call(this, token);
    };
    return renderer;
}

const HTML_VOID_TAGS = new Set([
    'area',
    'base',
    'br',
    'col',
    'embed',
    'hr',
    'img',
    'input',
    'link',
    'meta',
    'param',
    'source',
    'track',
    'wbr',
]);
function escapeUnmatchedInlineHtml(value) {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
        const open = [];
        for (const token of value) {
            if (token?.type !== 'html' || token.block) continue;
            const tag = token.text.match(/^<(\/?)([a-z][\w:-]*)\b[^>]*>$/i);
            if (!tag) continue;
            const name = tag[2].toLowerCase();
            if (HTML_VOID_TAGS.has(name)) continue;
            if (!tag[1]) {
                open.push({ name, token });
            } else {
                const index = open.findLastIndex((entry) => entry.name === name);
                if (index < 0) token.text = escHTML(token.text);
                else open.splice(index, 1);
            }
        }
        // Match within one inline token list, so a prose <Button> cannot
        // capture a later paragraph (or match an unrelated button there).
        for (const { token } of open) token.text = escHTML(token.text);
    }
    for (const child of Object.values(value)) escapeUnmatchedInlineHtml(child);
}

// Yield to the event loop between highlight passes so long documents
// don't block input. See dev/tools/shared/guides/javascript.md -> "Long tasks (scheduler.yield)".
const yieldToMain = () =>
    'scheduler' in window && typeof scheduler.yield === 'function'
        ? scheduler.yield()
        : new Promise((r) => setTimeout(r, 0));

// ---- Mermaid (lazy-loaded ESM, pre-rendered to static SVG) ----
let _mermaidPromise;
function ensureMermaid() {
    if (!_mermaidPromise) {
        _mermaidPromise = import(MERMAID_URL)
            .then((m) => {
                const mermaid = m.default;
                // The host owns error UI; Mermaid otherwise leaves its error SVG in document.body.
                mermaid.initialize({
                    startOnLoad: false,
                    securityLevel: 'strict',
                    theme: 'default',
                    suppressErrorRendering: true,
                });
                mermaid.registerIconPacks(
                    Object.entries(MERMAID_ICON_PACKS).map(([name, pack]) => ({
                        name,
                        loader: () =>
                            fetch(`https://cdn.jsdelivr.net/npm/@iconify-json/${pack}/icons.json`).then((r) =>
                                r.json(),
                            ),
                    })),
                );
                return mermaid;
            })
            .catch((err) => {
                _mermaidPromise = undefined;
                throw err;
            });
    }
    return _mermaidPromise;
}

function autoQuoteMermaidLabels(src) {
    return src.replace(/(\[)([^\[\]\n]*?[()][^\[\]\n]*?)(\])/g, (m, open, label, close) => {
        const t = label.trim();
        if (/^".*"$/.test(t) || /^'.*'$/.test(t)) return m;
        return `${open}"${t.replace(/"/g, '&quot;')}"${close}`;
    });
}

// Gantt's lexer takes the first colon as the task separator, even inside a clock label.
// Only repair clock text before an explicit, whitespace-prefixed separator. Metadata and
// directives stay intact; Mermaid decodes #58; back to a colon in the SVG, not in the source.
function escapeMermaidGanttTimes(src) {
    return src.replace(
        /^(?![ \t]*(?:(?:title|section|accTitle|accDescr|click|todayMarker)\b|%%))([^\n]*?\S)([ \t]+:[^\n]*)$/gim,
        (line, label, data) => label.replace(/\b(\d{1,2}):(?=\d{2}\b)/g, '$1#58;') + data,
    );
}

async function sanitizeMermaid(mermaid, src) {
    try {
        const parsed = await mermaid.parse(src);
        // Gantt syntax parsing can succeed with malformed task data; the renderer fails later.
        return parsed.diagramType === 'gantt' ? escapeMermaidGanttTimes(src) : src;
    } catch (firstErr) {
        const fixed = autoQuoteMermaidLabels(src);
        if (fixed !== src) {
            try {
                await mermaid.parse(fixed);
                return fixed;
            } catch {
                /* fall through */
            }
        }
        throw firstErr;
    }
}

const _mermaidCache = new Map();
let _mermaidId = 0;
async function renderMermaid(src) {
    if (_mermaidCache.has(src)) return _mermaidCache.get(src);
    let mermaid;
    try {
        mermaid = await ensureMermaid();
    } catch {
        const e = new Error('Mermaid failed to load');
        e.__suMermaidUnavailable = true;
        throw e;
    }
    const cleaned = await sanitizeMermaid(mermaid, src);
    const { svg } = await mermaid.render('su-mermaid-' + _mermaidId++, cleaned);
    _mermaidCache.set(src, svg);
    return svg;
}

async function replaceMermaidBlock(codeEl, forExport) {
    const pre = codeEl.parentElement;
    const src = codeEl.textContent;
    try {
        const svg = await renderMermaid(src);
        const fig = document.createElement('figure');
        fig.className = 'su-mermaid';
        fig.innerHTML = svg;
        if (!forExport) {
            fig.__suMermaidSource = src;
            const viewport = document.createElement('div'),
                stage = document.createElement('div');
            viewport.className = 'su-mermaid-viewport';
            stage.className = 'su-mermaid-stage';
            stage.appendChild(fig.firstElementChild);
            viewport.appendChild(stage);
            fig.appendChild(viewport);
        }
        pre.replaceWith(fig);
    } catch (err) {
        if (err && err.__suMermaidUnavailable) {
            try {
                hljs.highlightElement(codeEl);
            } catch {}
            pre.setAttribute('data-lang', 'mermaid');
            return;
        }
        const box = document.createElement('div');
        box.className = 'su-mermaid-error';
        const msg = err && err.message ? err.message : String(err);
        box.innerHTML =
            `<p class="su-mermaid-error-title">Unable to render Mermaid diagram</p>` +
            `<pre class="su-mermaid-error-msg">${escHTML(msg)}</pre>` +
            `<pre class="su-mermaid-error-src">${escHTML(src)}</pre>`;
        pre.replaceWith(box);
    }
}

// Match unchanged diagrams, not their source offsets (unrelated edits move those offsets).
// Prefix/suffix matches keep duplicate diagrams distinct when one of them is edited.
function mermaidViews(previousRoot, nextRoot) {
    const previous = [...previousRoot.querySelectorAll('figure.su-mermaid')];
    const next = [...nextRoot.querySelectorAll('figure.su-mermaid')];
    const views = new Map();
    const same = (a, b) => a.__suMermaidSource !== undefined && a.__suMermaidSource === b.__suMermaidSource;
    const match = (a, b) => {
        const view = a.__suReadMermaidView?.();
        if (view) views.set(b, view);
    };
    let start = 0,
        oldEnd = previous.length,
        newEnd = next.length;
    while (start < oldEnd && start < newEnd && same(previous[start], next[start])) {
        match(previous[start], next[start]);
        start++;
    }
    while (oldEnd > start && newEnd > start && same(previous[oldEnd - 1], next[newEnd - 1])) {
        match(previous[--oldEnd], next[--newEnd]);
    }
    const remaining = new Map();
    for (const fig of previous.slice(start, oldEnd)) {
        const queue = remaining.get(fig.__suMermaidSource) ?? [];
        queue.push(fig);
        remaining.set(fig.__suMermaidSource, queue);
    }
    for (const fig of next.slice(start, newEnd)) {
        const old = remaining.get(fig.__suMermaidSource)?.shift();
        if (old && same(old, fig)) match(old, fig);
    }
    return views;
}

// Keep SVG sizing and native scrollbars in sync: zoom changes dimensions, never a transform.
// Exported Mermaid stays a static SVG.
function initMermaids(root, views = new Map()) {
    for (const fig of root.querySelectorAll('figure.su-mermaid')) {
        const viewport = fig.querySelector('.su-mermaid-viewport');
        if (!viewport || fig.__suMermaidReady) continue;
        fig.__suMermaidReady = true;
        const stage = viewport.firstElementChild,
            svg = stage.firstElementChild;
        const box = svg.viewBox.baseVal;
        const width = box.width || 800,
            height = box.height || 400;
        const abort = new AbortController();
        const listen = (el, type, fn, options = {}) =>
            el.addEventListener(type, fn, { ...options, signal: abort.signal });
        viewport.tabIndex = 0;
        viewport.setAttribute('role', 'region');
        viewport.setAttribute(
            'aria-label',
            'Mermaid diagram. Arrow keys pan. Plus and minus zoom. Zero fits the diagram.',
        );
        const tools = document.createElement('div');
        tools.className = 'su-mermaid-tools';
        tools.setAttribute('role', 'group');
        tools.setAttribute('aria-label', 'Diagram controls');
        const hint = document.createElement('span');
        hint.className = 'su-mermaid-hint';
        hint.textContent = 'Drag to pan · Ctrl/⌘ + scroll to zoom';
        tools.appendChild(hint);
        fig.appendChild(tools);
        const button = (label, text, action) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.title = label;
            b.setAttribute('aria-label', label);
            b.textContent = text;
            listen(b, 'click', action);
            tools.appendChild(b);
            return b;
        };
        const initial = views.get(fig);
        const state = initial ?? { zoom: 1, fitting: true, left: 0, top: 0 };
        let { zoom, fitting } = state;
        let size = '',
            drag = null,
            restore = !!initial;
        const saveView = () => {
            state.zoom = zoom;
            state.fitting = fitting;
            // Hidden Source/HTML views have no scroll geometry. Keep the last visible pan.
            if (!restore && viewport.clientWidth && viewport.clientHeight) {
                state.left = viewport.scrollLeft;
                state.top = viewport.scrollTop;
            }
        };
        fig.__suReadMermaidView = () => {
            saveView();
            return { ...state };
        };
        fig.__suSuspendMermaid = () => {
            saveView();
            restore = true;
            size = '';
        };
        listen(viewport, 'scroll', saveView, { passive: true });
        const fitScale = () =>
            Math.max(0.001, Math.min(1, (viewport.offsetWidth - 32) / width, (viewport.offsetHeight - 32) / height));
        const offset = (scale) => [
            Math.max(16, (viewport.clientWidth - width * scale) / 2),
            Math.max(16, (viewport.clientHeight - height * scale) / 2),
        ];
        const draw = () => {
            // Rounded client dimensions can make a fitted stage overflow by a fraction of a pixel.
            // Let CSS match the scrollport, and grow the stage only when the user zooms.
            stage.style.width = fitting ? '100%' : `max(100%, ${width * zoom + 32}px)`;
            stage.style.height = fitting ? '100%' : `max(100%, ${height * zoom + 32}px)`;
            const [x, y] = offset(zoom);
            svg.style.width = `${width * zoom}px`;
            svg.style.height = `${height * zoom}px`;
            svg.style.maxWidth = 'none';
            svg.style.margin = `${y}px 0 0 ${x}px`;
            actual.textContent = `${Math.round(zoom * 1000) / 10}%`;
            actual.setAttribute('aria-label', `Zoom ${actual.textContent}. Show actual size`);
            out.disabled = zoom <= Math.min(0.1, fitScale());
            inside.disabled = zoom >= 8;
        };
        const scale = (next, point = [viewport.clientWidth / 2, viewport.clientHeight / 2]) => {
            const old = offset(zoom);
            const anchor = [
                (viewport.scrollLeft + point[0] - old[0]) / zoom,
                (viewport.scrollTop + point[1] - old[1]) / zoom,
            ];
            zoom = Math.max(Math.min(0.1, fitScale()), Math.min(8, next));
            fitting = false;
            restore = false;
            draw();
            const now = offset(zoom);
            viewport.scrollLeft = anchor[0] * zoom + now[0] - point[0];
            viewport.scrollTop = anchor[1] * zoom + now[1] - point[1];
            saveView();
        };
        const fit = () => {
            fitting = true;
            restore = false;
            zoom = fitScale();
            draw();
            viewport.scrollLeft = viewport.scrollTop = 0;
            saveView();
        };
        const out = button('Zoom out', '−', () => scale(zoom / 1.25));
        const actual = button('Show actual size', '100%', () => scale(1));
        actual.className = 'su-mermaid-zoom';
        const inside = button('Zoom in', '+', () => scale(zoom * 1.25));
        button('Fit diagram', 'Fit', fit);
        const full = button('Toggle diagram fullscreen', '', async () => {
            try {
                if (document.fullscreenElement === fig) await document.exitFullscreen();
                else await fig.requestFullscreen();
            } catch (error) {
                toast(`Fullscreen failed: ${error?.message ?? error}`);
            }
        });
        // EUI fullScreen / fullScreenExit glyphs, matching the shared catalog.
        const fullscreenState = () => {
            const on = document.fullscreenElement === fig;
            full.setAttribute('aria-pressed', String(on));
            full.title = on ? 'Exit diagram fullscreen' : 'Toggle diagram fullscreen';
            full.innerHTML = `<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">${
                on
                    ? '<path d="M6 12H5v-2H3V9h3v3Zm7-2h-2v2h-1V9h3v1ZM6 7H3V6h2V4h1v3Zm5-1h2v1h-3V4h1v2Z"/><path fill-rule="evenodd" d="M14.102 2.005A1 1 0 0 1 15 3v10a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1h12l.102.005ZM2 13h12V3H2v10Z"/>'
                    : '<path d="M2 13h2v1H1v-3h1v2Zm13 1h-3v-1h2v-2h1v3Z"/><path fill-rule="evenodd" d="M12.102 4.005A1 1 0 0 1 13 5v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h8l.102.005ZM4 11h8V5H4v6Z"/><path d="M4 3H2v2H1V2h3v1Zm11 2h-1V3h-2V2h3v3Z"/>'
            }</svg>`;
        };
        fullscreenState();
        listen(document, 'fullscreenchange', fullscreenState);
        let resizeFrame = 0;
        const resize = new ResizeObserver(() => {
            // Size writes in the observer delivery can trigger a resize-loop error in WebKit.
            cancelAnimationFrame(resizeFrame);
            resizeFrame = requestAnimationFrame(() => {
                const viewportWidth = viewport.offsetWidth;
                if (!viewportWidth || !viewport.offsetHeight) return;
                // Scrollbar changes must not resize the diagram viewport or the blocks below it.
                viewport.style.setProperty(
                    '--su-mermaid-height',
                    `${Math.min(480, Math.max(120, height * Math.min(1, (viewportWidth - 32) / width) + 32))}px`,
                );
                const nextSize = `${viewportWidth}:${viewport.offsetHeight}`;
                if (size === nextSize) return;
                size = nextSize;
                if (restore && !fitting) {
                    draw();
                    viewport.scrollLeft = state.left;
                    viewport.scrollTop = state.top;
                } else if (fitting) fit();
                else scale(zoom);
                restore = false;
                saveView();
            });
        });
        resize.observe(viewport);
        // Leave touch scrolling and touch page-zoom native, including momentum and scrollbars.
        listen(viewport, 'pointerdown', (event) => {
            const r = viewport.getBoundingClientRect();
            if (
                event.pointerType !== 'mouse' ||
                event.button !== 0 ||
                event.target.closest('a') ||
                event.clientX - r.left >= viewport.clientWidth ||
                event.clientY - r.top >= viewport.clientHeight
            )
                return;
            event.preventDefault();
            viewport.focus({ preventScroll: true });
            drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
            viewport.setPointerCapture(event.pointerId);
            viewport.classList.add('su-panning');
        });
        listen(viewport, 'pointermove', (event) => {
            if (!drag || drag.id !== event.pointerId) return;
            viewport.scrollLeft -= event.clientX - drag.x;
            viewport.scrollTop -= event.clientY - drag.y;
            drag.x = event.clientX;
            drag.y = event.clientY;
        });
        const endDrag = () => {
            drag = null;
            viewport.classList.remove('su-panning');
        };
        listen(viewport, 'pointerup', endDrag);
        listen(viewport, 'pointercancel', endDrag);
        listen(viewport, 'lostpointercapture', endDrag);
        listen(
            viewport,
            'wheel',
            (event) => {
                if (!event.ctrlKey && !event.metaKey) return;
                event.preventDefault();
                const r = viewport.getBoundingClientRect();
                const delta =
                    event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1);
                scale(zoom * Math.exp(-Math.max(-100, Math.min(100, delta)) * 0.01), [
                    event.clientX - r.left,
                    event.clientY - r.top,
                ]);
            },
            { passive: false },
        );
        listen(viewport, 'keydown', (event) => {
            if (event.target !== viewport || event.ctrlKey || event.metaKey || event.altKey) return;
            if (event.key === '+' || event.key === '=') {
                event.preventDefault();
                scale(zoom * 1.25);
            } else if (event.key === '-') {
                event.preventDefault();
                scale(zoom / 1.25);
            } else if (event.key === '0') {
                event.preventDefault();
                fit();
            }
            // Arrow keys scroll natively. Do not intercept Tab or Escape.
        });
        listen(viewport, 'dblclick', (event) => {
            if (event.target.closest('a')) return;
            event.preventDefault();
            const r = viewport.getBoundingClientRect();
            scale(zoom * (event.shiftKey ? 0.5 : 2), [event.clientX - r.left, event.clientY - r.top]);
        });
        fig.__suDispose = () => {
            abort.abort();
            resize.disconnect();
            cancelAnimationFrame(resizeFrame);
        };
    }
}

// Maps use SVG; models use SVG or WebGL. Exported renderers work offline.
let topojsonPromise;
let stlParseCache;
let meshParseCache, modelWorkerSourcePromise;
const modelJobs = new Set();
async function modelWorkerSource() {
    modelWorkerSourcePromise ??= (async () => {
        // Select the script element itself: a heading can produce the same id in the preview.
        const el = document.querySelector('script[data-su-bundle="three-mf"]');
        if (!el.textContent) throw new Error('The 3MF importer bundle is not loaded.');
        let source = el.textContent.trim();
        if (el.dataset.suBundleEncoding === 'gzip-base64') {
            const bytes = Uint8Array.from(atob(source), (c) => c.charCodeAt(0));
            source = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
        }
        const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
        try {
            return (await import(url)).workerSource;
        } finally {
            URL.revokeObjectURL(url);
        }
    })().catch((error) => {
        modelWorkerSourcePromise = undefined;
        throw error;
    });
    return modelWorkerSourcePromise;
}
async function runModelJob(input, signal) {
    const source = await modelWorkerSource();
    if (signal?.aborted) throw new DOMException('Import cancelled', 'AbortError');
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            cleanup();
            reject(new Error('Model processing exceeded 30 seconds.'));
        }, 30000);
        const cleanup = () => {
            clearTimeout(timeout);
            worker.terminate();
            signal?.removeEventListener('abort', cancel);
            modelJobs.delete(cancel);
        };
        const cancel = () => {
            cleanup();
            reject(new DOMException('Import cancelled', 'AbortError'));
        };
        modelJobs.add(cancel);
        signal?.addEventListener('abort', cancel, { once: true });
        worker.onmessage = ({ data }) => {
            cleanup();
            if (data.error) reject(new Error(data.error));
            else resolve(data);
        };
        worker.onerror = () => {
            cleanup();
            reject(new Error('The 3MF worker failed.'));
        };
        worker.postMessage(input, input.buffer ? [input.buffer] : []);
    });
}
async function parseColoredMesh(source, signal) {
    if (meshParseCache?.source === source.trim()) return meshParseCache.mesh;
    const result = await runModelJob({ source }, signal);
    Object.defineProperty(result.mesh, '__buffers', { value: { positions: result.positions, colors: result.colors } });
    meshParseCache = { source: source.trim(), mesh: result.mesh };
    return result.mesh;
}
window.addEventListener('pagehide', () => {
    for (const cancel of modelJobs) cancel();
});

// Fence metadata is tool-specific; geometry remains unchanged in the fence body.
function normalizeModelView(value = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('Model view must be a JSON object.');
    const defaults = { yaw: -0.6, pitch: 0.5, zoom: 1, panX: 0, panY: 0, mode: 'Solid' };
    const view = { ...defaults, ...value };
    if (Object.keys(value).some((key) => !(key in defaults))) throw new Error('Unknown model view setting.');
    for (const key of ['yaw', 'pitch', 'zoom', 'panX', 'panY']) {
        if (!Number.isFinite(view[key])) throw new Error(`Model view ${key} must be a finite number.`);
    }
    if (view.zoom < 0.1 || view.zoom > 20) throw new Error('Model view zoom must be from 0.1 to 20.');
    if (
        Math.abs(view.yaw) > 1000000 ||
        Math.abs(view.pitch) > 1000000 ||
        Math.abs(view.panX) > 1000000 ||
        Math.abs(view.panY) > 1000000
    )
        throw new Error('Model view rotation or pan exceeds the supported range.');
    if (!['Solid', 'Wireframe', 'Surface angle'].includes(view.mode)) throw new Error('Unknown model view mode.');
    return view;
}
function parseModelView(info) {
    const metadata = info
        .trim()
        .replace(/^(?:stl|su-mesh)\b/i, '')
        .trim();
    if (!metadata) return normalizeModelView();
    if (!metadata.startsWith('view=')) throw new Error('Expected model fence metadata: view={…}');
    return normalizeModelView(JSON.parse(metadata.slice(5)));
}
async function parseStlMesh(src, signal) {
    if (stlParseCache?.source === src) return stlParseCache.data;
    if (!/^\s*solid\b/i.test(src) || !/\bendsolid\b/i.test(src)) throw new Error('Expected an ASCII STL solid.');
    const number = '[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?';
    const vertex = new RegExp(`vertex\\s+(${number})\\s+(${number})\\s+(${number})`, 'gi');
    const count = (src.match(/\bendfacet\b/gi) ?? []).length;
    const positions = new Float32Array(count * 9);
    const min = [Infinity, Infinity, Infinity],
        max = [-Infinity, -Infinity, -Infinity];
    let index = 0,
        deadline = performance.now() + 20;
    for (const facet of src.matchAll(/facet\s+normal\b([\s\S]*?)endfacet/gi)) {
        signal?.throwIfAborted();
        let vertices = 0;
        for (const match of facet[1].matchAll(vertex)) {
            for (let axis = 0; axis < 3; axis++) {
                const value = Number(match[axis + 1]);
                if (!Number.isFinite(value) || !Number.isFinite(Math.fround(value)))
                    throw new Error('STL vertices must be finite.');
                positions[index++] = value;
                min[axis] = Math.min(min[axis], value);
                max[axis] = Math.max(max[axis], value);
            }
            vertices++;
        }
        if (vertices !== 3) throw new Error('Each STL facet needs three vertices.');
        if (performance.now() >= deadline) {
            await yieldToMain();
            deadline = performance.now() + 20;
        }
    }
    if (!index || index !== positions.length) throw new Error('The STL solid has no valid triangular facets.');
    let data;
    if (count > 2000) {
        const bytes = new Uint8Array(positions.buffer);
        const chunks = [];
        for (let i = 0; i < bytes.length; i += 24576) {
            signal?.throwIfAborted();
            chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 24576))));
            if (performance.now() >= deadline) {
                await yieldToMain();
                deadline = performance.now() + 20;
            }
        }
        data = { positions: chunks.join(''), count, min, max };
    } else {
        data = [];
        for (let i = 0; i < positions.length; i += 9)
            data.push([
                Array.from(positions.subarray(i, i + 3)),
                Array.from(positions.subarray(i + 3, i + 6)),
                Array.from(positions.subarray(i + 6, i + 9)),
            ]);
    }
    stlParseCache = { source: src, data };
    return data;
}
async function replaceDiagramBlock(codeEl, kind, forExport = true, signal) {
    const src = codeEl.textContent;
    const pre = codeEl.parentElement;
    try {
        let data;
        if (kind === 'stl') {
            data = await parseStlMesh(src, signal);
        } else if (kind === 'su-mesh') {
            data = await parseColoredMesh(src, signal);
        } else {
            data = JSON.parse(src);
            if (kind === 'topojson') {
                if (data.type !== 'Topology' || !data.objects || !Object.keys(data.objects).length)
                    throw new Error('Expected a TopoJSON Topology with objects.');
                topojsonPromise ??= import(TOPOJSON_URL).catch((err) => {
                    topojsonPromise = undefined;
                    throw err;
                });
                const topojson = await topojsonPromise;
                data = {
                    type: 'FeatureCollection',
                    features: Object.values(data.objects).flatMap((object) => {
                        const converted = topojson.feature(data, object);
                        return converted.type === 'FeatureCollection' ? converted.features : [converted];
                    }),
                };
            }
        }
        const fig = document.createElement('figure');
        fig.className = 'su-diagram';
        fig.dataset.kind = kind;
        if (kind === 'stl' || kind === 'su-mesh') {
            fig.dataset.view = JSON.stringify(parseModelView(codeEl.dataset.modelInfo ?? kind));
            if (codeEl.__suSourceRange) fig.__suSourceRange = codeEl.__suSourceRange;
        }
        const payload = document.createElement('script');
        payload.type = 'application/json';
        if (forExport || !data.positions)
            payload.textContent = JSON.stringify({ data, source: src }).replace(/</g, '\\u003c');
        else fig.__suPayload = { data, source: src };
        fig.appendChild(payload);
        // Validate and draw while detached; the serialized SVG is also the print view.
        if (!data.positions) initDiagrams(fig);
        pre.replaceWith(fig);
    } catch (err) {
        if (signal?.aborted) throw err;
        const box = document.createElement('div');
        box.className = 'su-mermaid-error';
        const title = document.createElement('p');
        title.className = 'su-mermaid-error-title';
        title.textContent = `Unable to render ${kind === 'stl' ? 'STL model' : kind === 'su-mesh' ? '3MF model' : `${kind} map`}`;
        const message = document.createElement('p');
        message.textContent = err?.message ?? String(err);
        box.append(title, message, pre.cloneNode(true));
        pre.replaceWith(box);
    }
}

// ---- KaTeX (lazy-loaded ESM; delimiter scanner ported from md-preview) ----
let _katexPromise;
function injectKatexCss() {
    if (document.getElementById('su-katex-css')) return;
    const link = document.createElement('link');
    link.id = 'su-katex-css';
    link.rel = 'stylesheet';
    link.href = KATEX_CSS_URL;
    link.integrity = KATEX_CSS_INTEGRITY;
    link.crossOrigin = 'anonymous';
    link.referrerPolicy = 'no-referrer';
    document.head.appendChild(link);
}
function ensureKatex() {
    if (!_katexPromise) {
        _katexPromise = import(KATEX_JS_URL)
            .then((m) => {
                injectKatexCss();
                return m.default;
            })
            .catch((err) => {
                _katexPromise = undefined;
                throw err;
            });
    }
    return _katexPromise;
}

// True when the document plausibly contains math; gates the KaTeX download.
function needsMath(md) {
    return (
        /\$\$[\s\S]+?\$\$/.test(md) ||
        /\\\([\s\S]+?\\\)/.test(md) ||
        /\\\[[\s\S]+?\\\]/.test(md) ||
        /(^|[^\\])\$[^\s$][\s\S]*?[^\s\\]\$/m.test(md)
    );
}

function hasClassInTree(el, cls) {
    while (el && el !== document.body) {
        if (el.classList && el.classList.contains(cls)) return true;
        el = el.parentElement;
    }
    return false;
}
function shouldSkipTextNode(node) {
    const el = node.parentElement;
    if (!el) return true;
    const tag = el.tagName;
    if (
        tag === 'CODE' ||
        tag === 'PRE' ||
        tag === 'KBD' ||
        tag === 'SAMP' ||
        tag === 'SCRIPT' ||
        tag === 'STYLE' ||
        tag === 'TEXTAREA' ||
        tag === 'A'
    )
        return true;
    return (
        hasClassInTree(el, 'katex') ||
        hasClassInTree(el, 'su-hl') ||
        hasClassInTree(el, 'su-mermaid') ||
        hasClassInTree(el, 'su-mermaid-error') ||
        hasClassInTree(el, 'su-diagram')
    );
}
function isEscaped(text, index) {
    let count = 0;
    for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) count++;
    return count % 2 === 1;
}
function findClosing(text, start, delim) {
    for (let i = start; i < text.length; i++) {
        if (delim === '$') {
            if (text[i] === '$' && !isEscaped(text, i) && text[i - 1] && !/\s/.test(text[i - 1])) return i;
        } else if (text.substr(i, delim.length) === delim && !isEscaped(text, i)) {
            return i;
        }
    }
    return -1;
}
function nextDelimiter(text, index) {
    if (text.substr(index, 2) === '$$' && !isEscaped(text, index)) return { open: '$$', close: '$$', display: true };
    if (text.substr(index, 2) === '\\[' && !isEscaped(text, index)) return { open: '\\[', close: '\\]', display: true };
    if (text.substr(index, 2) === '\\(' && !isEscaped(text, index))
        return { open: '\\(', close: '\\)', display: false };
    if (
        text[index] === '$' &&
        !isEscaped(text, index) &&
        text[index + 1] &&
        text[index + 1] !== '$' &&
        !/\s/.test(text[index + 1])
    ) {
        return { open: '$', close: '$', display: false };
    }
    return null;
}
function mathParts(text) {
    const parts = [];
    let i = 0,
        last = 0;
    while (i < text.length) {
        const delim = nextDelimiter(text, i);
        if (!delim) {
            i++;
            continue;
        }
        const bodyStart = i + delim.open.length;
        const closeAt = findClosing(text, bodyStart, delim.close);
        if (closeAt < 0) {
            i += delim.open.length;
            continue;
        }
        if (i > last) parts.push({ text: text.slice(last, i) });
        parts.push({ math: text.slice(bodyStart, closeAt), display: delim.display });
        i = closeAt + delim.close.length;
        last = i;
    }
    if (!parts.length) return null;
    if (last < text.length) parts.push({ text: text.slice(last) });
    return parts;
}
async function enhanceMath(root) {
    let katex;
    try {
        katex = await ensureKatex();
    } catch {
        return;
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode: (node) => {
            if (shouldSkipTextNode(node)) return NodeFilter.FILTER_REJECT;
            return /(\$|\\\(|\\\[)/.test(node.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        },
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
        const parts = mathParts(node.nodeValue);
        if (!parts) continue;
        const frag = document.createDocumentFragment();
        for (const part of parts) {
            if (part.text !== undefined) {
                frag.appendChild(document.createTextNode(part.text));
                continue;
            }
            const span = document.createElement('span');
            try {
                katex.render(part.math, span, {
                    displayMode: part.display,
                    throwOnError: false,
                    strict: 'warn',
                    trust: false,
                });
            } catch (err) {
                span.className = 'su-math-error';
                span.textContent = part.display ? `$$${part.math}$$` : `$${part.math}$`;
                span.title = err && err.message ? err.message : 'KaTeX render error';
            }
            frag.appendChild(span);
        }
        node.parentNode.replaceChild(frag, node);
    }
}

// ---- GitHub alerts ([!NOTE] etc.) ----
const ALERT_LABELS = { note: 'Note', tip: 'Tip', important: 'Important', warning: 'Warning', caution: 'Caution' };
function enhanceAlerts(root) {
    for (const quote of root.querySelectorAll('blockquote')) {
        const first = quote.firstElementChild || quote;
        if (!first || !first.firstChild || first.firstChild.nodeType !== Node.TEXT_NODE) continue;
        const match = first.firstChild.nodeValue.match(/^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i);
        if (!match) continue;
        const type = match[1].toLowerCase();
        quote.classList.add('markdown-alert', 'markdown-alert-' + type);
        first.firstChild.nodeValue = first.firstChild.nodeValue.slice(match[0].length);
        // Drop a now-empty leading <br> and whitespace.
        while (
            first.firstChild &&
            ((first.firstChild.nodeType === Node.TEXT_NODE && !first.firstChild.nodeValue.trim()) ||
                first.firstChild.nodeName === 'BR')
        ) {
            first.removeChild(first.firstChild);
        }
        if (first !== quote && !first.children.length && !first.textContent.trim()) quote.removeChild(first);
        const title = document.createElement('p');
        title.className = 'markdown-alert-title';
        title.textContent = ALERT_LABELS[type];
        quote.insertBefore(title, quote.firstChild);
    }
}

// ---- Wide-table horizontal scroll wrap ----
function enhanceWideTables(root) {
    for (const table of root.querySelectorAll('table')) {
        if (table.parentElement && table.parentElement.classList.contains('mdp-table-wrap')) continue;
        const firstRow = table.querySelector('tr');
        if (!firstRow || firstRow.children.length < 4) continue;
        const wrap = document.createElement('div');
        wrap.className = 'mdp-table-wrap';
        table.parentNode.insertBefore(wrap, table);
        wrap.appendChild(table);
    }
}

// ---- Heading anchors (slug ids + hover anchor link) ----
function slugify(s) {
    return String(s || '')
        .toLowerCase()
        .trim()
        .replace(/[^\w\s-]/g, '')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');
}
function enhanceHeadingAnchors(root) {
    const seen = new Map();
    for (const h of root.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
        if (h.querySelector('.su-anchor')) continue;
        const base = slugify(h.textContent) || 'section';
        const n = seen.get(base) || 0;
        seen.set(base, n + 1);
        if (!h.id) h.id = n ? `${base}-${n}` : base;
        const a = document.createElement('a');
        a.className = 'su-anchor';
        a.href = `#${h.id}`;
        a.setAttribute('aria-label', `Link to "${h.textContent.trim()}"`);
        a.textContent = '#';
        h.appendChild(a);
    }
}

// ---- Source-mapped preview blocks ----
// The preview wraps every top-level block in an element that carries its exact
// source range, so edits splice the Markdown instead of re-serializing it.
const LIST_ITEM_RE = /^([ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)(\[[ xX]\])?/;
// Nested list tokens are dedented by marked. Recover their original lines without
// discarding source indentation or including the next sibling's leading spaces.
function listItemSourceRange(md, raw, from, limit = md.length, allowInline = false) {
    if (typeof raw !== 'string' || !raw) return null;
    const lines = raw.split('\n');
    const first = lines[0].trimStart();
    if (!first) return null;
    const pos = md.indexOf(first, from);
    if (pos < 0 || pos >= limit) return null;
    const start = md.lastIndexOf('\n', pos - 1) + 1;
    const indent = md.slice(start, pos);
    const inline = !!indent.trim();
    if (inline && !allowInline) return null;
    const columns = (text) => [...text].reduce((n, c) => n + (c === '\t' ? 4 - (n % 4) : 1), 0);
    const enclosing = columns(indent) - columns(lines[0].slice(0, lines[0].length - first.length));
    if (enclosing < 0) return null;
    const normalize = (text, remove = 0) =>
        text.replace(/^[ \t]*/, (prefix) => ' '.repeat(Math.max(0, columns(prefix) - remove)));
    let end = inline ? pos : start;
    for (const [i, line] of lines.entries()) {
        if (i === lines.length - 1 && !line) break;
        const newline = md.indexOf('\n', end);
        const stop = newline < 0 ? md.length : newline;
        const original = md.slice(end, stop);
        const content = inline && !i ? normalize(original) : normalize(original, enclosing);
        const expected = inline && !i ? line.trimStart() : normalize(line);
        if (line.trim() ? content !== expected : original.trim()) return null;
        if (i < lines.length - 1) {
            if (newline < 0) return null;
            end = newline + 1;
        } else end = stop;
        if (end > limit) return null;
    }
    return { start, end, pos };
}

function renderSourceBlocks(md, renderer) {
    const tokens = marked.lexer(md);
    escapeUnmatchedInlineHtml(tokens);
    const options = { ...marked.defaults, renderer };
    const defaultListitem = renderer.listitem;
    let cursor = 0,
        itemCursor = 0,
        itemLimit = md.length,
        itemHeader = null;
    const tableRanges = installTableRanges(renderer, md);
    // Literal list markers inside code/HTML must not be mistaken for later items.
    for (const kind of ['code', 'html']) {
        const renderToken = renderer[kind];
        renderer[kind] = function (token) {
            let from = itemCursor;
            if (itemHeader && itemCursor <= itemHeader.end && typeof token.raw === 'string') {
                const first = token.raw.split('\n', 1)[0].trimStart();
                const pos = md.indexOf(first, itemHeader.start);
                if (first && pos >= itemHeader.start && pos < itemHeader.end) from = itemHeader.start;
            }
            const range = listItemSourceRange(md, token.raw, from, itemLimit, true);
            if (range) itemCursor = range.end;
            if (range) tableRanges.skip(range.end, token);
            return renderToken.call(this, token);
        };
    }
    renderer.listitem = function (item) {
        const firstLine = item.raw.split('\n', 1)[0].trimStart();
        const pos = md.indexOf(firstLine, itemCursor);
        if (pos < 0 || pos >= itemLimit) return defaultListitem.call(this, item);
        itemCursor = pos + firstLine.length;
        const range = listItemSourceRange(md, item.raw, pos, itemLimit);
        const marker = firstLine.match(LIST_ITEM_RE);
        const attrs = [];
        if (item.task && marker?.[2]) attrs.push(`data-check="${pos + marker[1].length}"`);
        // Items in blockquotes remain checkbox-only; their quote prefix is not a list indent.
        if (range) attrs.push(`data-start="${range.start}" data-end="${range.end}"`);
        const previousHeader = itemHeader;
        itemHeader = { start: pos, end: itemCursor };
        const html = defaultListitem.call(this, item);
        itemHeader = previousHeader;
        if (range) itemCursor = Math.max(itemCursor, range.end);
        return attrs.length ? html.replace(/^<li/, `<li ${attrs.join(' ')}`) : html;
    };
    let html = '';
    for (const token of tokens) {
        if (token.type === 'space') continue;
        // Link definitions are dropped from the token list, so locate each block
        // instead of summing raw lengths. Unlocatable blocks render read-only.
        const start = md.indexOf(token.raw, cursor);
        itemCursor = start < 0 ? cursor : start;
        itemLimit = start < 0 ? md.length : start + token.raw.length;
        tableRanges(itemCursor, itemLimit);
        const out = marked.parser(Object.assign([token], { links: tokens.links }), options);
        if (start < 0) {
            html += out;
            continue;
        }
        cursor = start + token.raw.length;
        const depth = token.type === 'heading' ? ` data-depth="${token.depth}"` : '';
        html += `<div class="su-block" data-start="${start}" data-end="${cursor}"${depth}>${out}</div>`;
    }
    return html;
}

// Keep the review open when following a document link. Fragment links still scroll locally.
function enhancePreviewLinks(root) {
    for (const a of root.querySelectorAll('a[href]')) {
        if (a.getAttribute('href').startsWith('#')) continue;
        a.setAttribute('target', '_blank');
        const rel = new Set((a.getAttribute('rel') ?? '').split(/\s+/).filter(Boolean));
        rel.delete('opener');
        rel.add('noopener');
        rel.add('noreferrer');
        a.setAttribute('rel', [...rel].join(' '));
    }
}

// `comment` escapes raw HTML and skips heading ids, which would collide with the document's.
async function render(md, forExport = true, comment = false, signal) {
    const el = document.createElement('div');
    // Direct model imports are one fence. Avoid escaping and reparsing tens of
    // megabytes through marked and the HTML parser just to recover the source.
    const standaloneModel = md.length > 1000000 && md.match(/^(`{3,})(stl|su-mesh)([^\r\n]*)\r?\n([\s\S]*)\r?\n\1\s*$/);
    if (standaloneModel) {
        const pre = document.createElement('pre'),
            code = document.createElement('code');
        code.className = `language-${standaloneModel[2]}`;
        code.textContent = standaloneModel[4];
        code.dataset.modelInfo = `${standaloneModel[2]}${standaloneModel[3]}`;
        if (!forExport)
            code.__suSourceRange = {
                start: standaloneModel[1].length,
                end: md.indexOf('\n'),
                fence: standaloneModel[1],
            };
        pre.appendChild(code);
        el.appendChild(pre);
    } else {
        let sourceCursor = 0;
        const renderer = new marked.Renderer();
        // Every document can come from another person (a link, a URL, Sync, or a Live link),
        // and the page holds the library and its connection keys. Raw HTML is always sanitized.
        // The source-mapped preview wraps each block, so only inline tags stay open across tokens there.
        const mapped = !(forExport || md.length > 10000000 || md.includes('\r'));
        if (comment) renderer.html = ({ text }) => escHTML(text);
        else renderer.html = ({ text, block }) => tableMetadataHtml(text) ?? safeRawHtml(text, !block || !mapped);
        escapeRawBlockText(renderer);
        const defaultCode = renderer.code;
        renderer.code = function (token) {
            if (!/^(?:stl|su-mesh)(?:\s|$)/i.test(token.lang ?? '')) return defaultCode.call(this, token);
            const start = md.indexOf(token.raw, sourceCursor);
            const opening = token.raw.match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)\r?\n/);
            let range = '';
            if (start >= 0 && opening) {
                sourceCursor = start + token.raw.length;
                const infoStart = start + opening[0].indexOf(opening[1]) + opening[1].length;
                if (!forExport)
                    range = ` data-model-range="${escHTML(JSON.stringify({ start: infoStart, end: start + opening[0].length - (opening[0].endsWith('\r\n') ? 2 : 1), fence: opening[1] })).replace(/"/g, '&quot;')}"`;
            }
            return `<pre><code class="language-${token.lang.split(/\s/)[0].toLowerCase()}" data-model-info="${escHTML(token.lang).replace(/"/g, '&quot;')}"${range}>${escHTML(token.text)}</code></pre>`;
        };
        // marked normalizes CRLF, so source offsets only hold for LF text (see loadDocument).
        const renderedHtml = mapped ? renderSourceBlocks(md, renderer) : marked.parse(md, { renderer });
        el.innerHTML = safeRenderedHtml(renderedHtml);
        for (const code of el.querySelectorAll('code[data-model-range]')) {
            try {
                code.__suSourceRange = JSON.parse(code.dataset.modelRange);
            } catch {}
            delete code.dataset.modelRange;
        }
    }
    if (forExport && !comment) {
        // Export-only sanitization, before any reader runtime is assembled. Keep inert
        // diagram payloads generated below, not scripts or app annotations from raw HTML.
        for (const node of el.querySelectorAll('script, style, iframe, object, embed, base, meta, link')) node.remove();
        let deadline = performance.now() + 50;
        for (const node of el.querySelectorAll('*')) {
            for (const attribute of [...node.attributes]) {
                if (
                    /^on/i.test(attribute.name) ||
                    /^data-(?:start|end|check|depth|model-range|table-start|table-end)$/.test(attribute.name) ||
                    (['href', 'src', 'xlink:href', 'action', 'formaction'].includes(attribute.name) &&
                        /^javascript:/i.test(attribute.value.replace(/[\u0000-\u0020]/g, '')))
                )
                    node.removeAttribute(attribute.name);
            }
            if (performance.now() >= deadline) {
                signal?.throwIfAborted();
                await yieldToMain();
                deadline = performance.now() + 50;
            }
        }
    }
    let deadline = performance.now() + 50;
    for (const block of el.querySelectorAll('pre code')) {
        signal?.throwIfAborted();
        const langCls = [...block.classList].find((c) => c.startsWith('language-'));
        if (langCls === 'language-mermaid') {
            await replaceMermaidBlock(block, forExport);
            continue;
        }
        const diagramKind = langCls?.slice('language-'.length).toLowerCase();
        if (['geojson', 'topojson', 'stl', 'su-mesh'].includes(diagramKind)) {
            await replaceDiagramBlock(block, diagramKind, forExport, signal);
            continue;
        }
        try {
            hljs.highlightElement(block);
        } catch {}
        if (langCls) block.parentElement.setAttribute('data-lang', langCls.replace('language-', ''));
        if (performance.now() >= deadline) {
            await yieldToMain();
            deadline = performance.now() + 50;
        }
    }
    enhanceAlerts(el);
    if (needsMath(md)) {
        try {
            await enhanceMath(el);
        } catch {}
    }
    if (!comment) applyTableLayouts(el, forExport);
    enhanceWideTables(el);
    if (!comment) enhanceHeadingAnchors(el);
    if (!forExport) {
        enhancePreviewLinks(el);
        return el;
    }
    signal?.throwIfAborted();
    initDiagrams(el);
    const html = el.innerHTML;
    for (const fig of el.querySelectorAll('.su-diagram')) fig.__suDispose?.();
    return html;
}

els.previewArticle.addEventListener('su-save-model-view', (event) => {
    const fig = event.target.closest('figure.su-diagram');
    const range = fig?.__suSourceRange;
    if (!range || fig.__suDocument !== markdown) {
        toast('The document changed. Save the view after the preview updates.');
        return;
    }
    try {
        const view = normalizeModelView(event.detail);
        const info = `${fig.dataset.kind} view=${JSON.stringify(view)}`;
        setMarkdown(`${markdown.slice(0, range.start)}${info}${markdown.slice(range.end)}`);
        toast('Current view saved to source');
    } catch (error) {
        toast(error.message);
    }
});

// Splits off what the preview doesn't render: YAML frontmatter and the comments block.
function parseSource(md) {
    const m = md.match(FRONTMATTER_RE);
    frontmatter = m?.[0] ?? '';
    const t = m?.[1].match(FRONTMATTER_TITLE_RE);
    if (t) filename = t[1];
    const body = m ? md.slice(m[0].length) : md;
    const c = matchCommentBlock(body);
    let parsed = null;
    try {
        parsed = c && JSON.parse(c[1]);
    } catch {}
    // A malformed block stays in the body, where Source view can repair it.
    setThreads(Array.isArray(parsed) ? parsed.filter(isThread) : []);
    if (host.connection?.() && Array.isArray(parsed))
        setThreads(
            parsed.filter(
                (t) =>
                    isThread(t) ||
                    (typeof t?.id === 'string' &&
                        typeof t.quote === 'string' &&
                        !!t.quote &&
                        Array.isArray(t.comments) &&
                        t.comments.length === 0),
            ),
        );
    return Array.isArray(parsed) ? body.slice(0, c.index) : body;
}

function setDocTitle() {
    if (document.activeElement === els.docTitle) return;
    const named = !!markdown.trim() || !!host.currentId?.();
    els.docTitle.textContent = named ? filename : '';
    els.docTitle.contentEditable = named && connectionEditable() ? 'plaintext-only' : 'false';
}
els.docTitle.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
        e.preventDefault();
        els.docTitle.blur();
    } else if (e.key === 'Escape') {
        e.stopPropagation();
        els.docTitle.textContent = filename;
        els.docTitle.blur();
    }
});
els.docTitle.addEventListener('blur', () => {
    const name = els.docTitle.textContent.trim().replace(MD_FILE_EXT, '');
    if (name && name !== filename) {
        // Host hook: title and sidebar renames share persistence and Undo feedback.
        if (host.rename && host.currentId?.()) void host.rename(name);
        else {
            filename = name;
            persistSoon();
        }
    }
    setDocTitle();
});

function updatePanes() {
    const hasContent = !!markdown.trim();
    els.loadingState.style.display = pendingHydration && !hasContent ? 'flex' : 'none';
    els.emptyState.style.display = !pendingHydration && !hasContent ? 'flex' : 'none';
    if (hasContent) els.shortLinkAlert.hidden = true;
    els.previewArticle.style.display = hasContent ? '' : 'none';
}

let previewGeneration = 0;
let documentEpoch = 0,
    renderedDocumentEpoch = -1;
async function updatePreview() {
    if (tableEditor.flush()) return;
    const generation = ++previewGeneration;
    pendingHydration = false;
    if (!markdown.trim()) {
        tableEditor.cancel();
        for (const fig of els.previewArticle.querySelectorAll('.su-diagram, .su-mermaid')) fig.__suDispose?.();
        els.previewArticle.innerHTML = '';
        renderedMarkdown = markdown;
        renderedDocumentEpoch = documentEpoch;
        blockEditor = null;
        updatePanes();
        renderedHook();
        anchorThreads();
        renderRail();
        els.docStats.textContent = 'empty';
        setDocTitle();
        setExportEnabled(false);
        persistSoon();
        return;
    }
    const source = markdown;
    const epoch = documentEpoch;
    const content = await render(source, false);
    if (generation !== previewGeneration || epoch !== documentEpoch) return;
    if (source.length > 1000000) await yieldToMain();
    if (generation !== previewGeneration || epoch !== documentEpoch) return;
    const views = epoch === renderedDocumentEpoch ? mermaidViews(els.previewArticle, content) : new Map();
    for (const fig of els.previewArticle.querySelectorAll('.su-diagram, .su-mermaid')) fig.__suDispose?.();
    for (const fig of content.querySelectorAll('figure.su-diagram')) fig.__suDocument = source;
    const hovered =
        hoverTarget && `${hoverTarget.matches('li') ? 'li' : '.su-block'}[data-start="${hoverTarget.dataset.start}"]`;
    els.previewArticle.replaceChildren(...content.childNodes);
    renderedMarkdown = source;
    renderedDocumentEpoch = epoch;
    tableEditor.attach(source, epoch);
    if (blockEditor && !blockEditor.wrap.isConnected) blockEditor = null;
    initDiagrams(els.previewArticle);
    initMermaids(els.previewArticle, views);
    decorateBlocks();
    restoreScrollAnchor();
    updatePanes();
    renderedHook();
    anchorThreads();
    renderRail();
    restoreFormatSelection();
    if (queuedFormat) {
        const kind = queuedFormat;
        queuedFormat = null;
        applyFormat(kind);
    }
    const target = hovered && els.previewArticle.querySelector(hovered);
    if (target) showHandle(target);
    else hideHandle();
    const wordCount = source.length > 1000000 ? null : source.trim().split(/\s+/).length;
    els.docStats.textContent =
        wordCount === null
            ? `${(source.length / 1000000).toFixed(1)} MB`
            : `${wordCount} word${wordCount === 1 ? '' : 's'}${progressSummary()}`;
    setDocTitle();
    setExportEnabled(true);
    if (els.findBar && !els.findBar.hidden) runSearch(els.findInput.value);
    persistSoon();
}

function setExportEnabled(on) {
    els.shareBtn.disabled = !on;
    $('exportBtn').disabled = !on;
    if (!on) hidePopoverEl(els.shareMenu);
}

function scheduleRender() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(updatePreview, 150);
}

let pendingEditorText = null;
function setMarkdown(text) {
    cancelFileImport();
    if (text.length > 1000000 && viewMode !== 'edit') {
        pendingEditorText = text;
        markdown = text;
        updatePreview();
        return;
    }
    pendingEditorText = null;
    if (window.__suEditorAPI) {
        window.__suEditorAPI.setText(text); // triggers __suOnEditorChange -> render
    } else {
        window.__suInitialDoc = text;
        markdown = text;
        updatePreview();
    }
}

window.__suOnEditorChange = (text) => {
    cancelFileImport();
    markdown = text;
    persistSoon();
    scheduleRender();
};

window.__suEditorReady = () => {
    if (pendingEditorText !== null) return;
    if (window.__suInitialDoc) {
        markdown = window.__suInitialDoc;
        updatePreview();
    }
    refreshConnection();
};

// ---- View mode (preview / source) ----
/** The active view. Preview can still contain a block or table-cell editor. */
export const getViewMode = () => viewMode;
export function setViewMode(mode) {
    if (mode === 'edit') cancelInput();
    if (mode !== 'preview') {
        tableEditor.cancel();
        endDrag();
        commitBlockEditor();
        closeBlockMenu();
        hideHandle();
        hideFormatBar();
        for (const fig of els.previewArticle.querySelectorAll('figure.su-mermaid')) fig.__suSuspendMermaid?.();
    }
    viewMode = mode;
    document.body.classList.toggle('su-view-edit', mode === 'edit');
    for (const b of els.viewBtns) {
        const on = b.dataset.view === mode;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    if (mode !== 'preview') closeFind();
    if (mode === 'edit') {
        if (pendingEditorText !== null && window.__suEditorAPI) {
            const text = pendingEditorText;
            pendingEditorText = null;
            window.__suEditorAPI.setText(text);
        }
        window.__suEditorAPI?.focus();
    }
}

for (const b of els.viewBtns) {
    b.addEventListener('click', () => {
        if (b.disabled) return;
        // Clicking the active Source segment returns to the preview.
        setViewMode(b.dataset.view === viewMode && viewMode !== 'preview' ? 'preview' : b.dataset.view);
    });
}

// ---- Fullscreen ----
els.fullscreenBtn.addEventListener('click', async () => {
    try {
        if (!document.fullscreenElement) await els.previewPane.requestFullscreen();
        else await document.exitFullscreen();
    } catch (e) {
        toast(`Fullscreen failed: ${e?.message ?? e}`);
    }
});
document.addEventListener('fullscreenchange', () => {
    const entering = !!document.fullscreenElement;
    els.fullscreenEnterIcon.style.display = entering ? 'none' : 'block';
    els.fullscreenExitIcon.style.display = entering ? 'block' : 'none';
});

// ---- Anchor links inside the preview (slug navigation + copy) ----
els.previewArticle.addEventListener('click', (e) => {
    const a = e.target.closest ? e.target.closest('a[href^="#"]') : null;
    if (!a) return;
    e.preventDefault();
    const id = decodeURIComponent(a.getAttribute('href').slice(1));
    const target = document.getElementById(id) || document.getElementById(a.getAttribute('href').slice(1));
    if (target) target.scrollIntoView({ block: 'start', behavior: 'smooth' });
    // The URL fragment holds the document itself, so anchors only scroll.
    const url = `${location.origin}${location.pathname}#${id}`;
    if (a.classList.contains('su-anchor')) {
        navigator.clipboard
            ?.writeText(url)
            .then(() => toast('Anchor link copied'))
            .catch(() => {});
    }
});

// ---- Block editing in the preview ----
// Edits splice `markdown` at a block's source range (data-start/data-end from
// renderSourceBlocks), so untouched bytes stay identical. Headings act on their section.
const UNDO_LIMIT = 100;
const BLOCK_TARGET = 'li[data-start], .su-block[data-start]';
function tableSelectionBlock(el, range) {
    const cell = el.closest('td, th'),
        table = cell?.closest('table[data-table-start]');
    if (
        !cell ||
        !table ||
        cell.closest('table') !== table ||
        !cell.contains(range.startContainer) ||
        !cell.contains(range.endContainer)
    )
        return null;
    const model = readTable(markdown, { start: Number(table.dataset.tableStart), end: Number(table.dataset.tableEnd) });
    if (
        !model ||
        table.rows.length !== model.rows.length + 1 ||
        [...table.rows].some(
            (row) =>
                row.cells.length !== model.header.cells.length ||
                [...row.cells].some((cell) => cell.colSpan !== 1 || cell.rowSpan !== 1),
        )
    )
        return null;
    const span = tableCellRange(model, cell.parentElement.rowIndex, cell.cellIndex);
    if (!span) return null;
    cell.dataset.start = String(span.start);
    cell.dataset.end = String(span.end);
    return cell;
}
function tableSelectionSelector(cell) {
    const table = cell.closest('table'),
        row = cell.parentElement.rowIndex;
    return `table[data-table-start="${table.dataset.tableStart}"] ${row ? `tbody tr:nth-child(${row})` : 'thead tr'} :is(td,th):nth-child(${cell.cellIndex + 1})`;
}
const undoStack = [];
const redoStack = [];
const expandedDone = new Set();
let hoverTarget = null;
let menuTarget = null;
let blockEditor = null;
let scrollAnchor = null;
const tableEditor = createTableEditor(els.previewArticle, els.previewPane, {
    text: () => markdown,
    enabled: () =>
        connectionEditable() && viewMode === 'preview' && !blockEditor && !drag && markdown === renderedMarkdown,
    edit: editSource,
    toast,
    startCell: () => {
        closeBlockMenu();
        hideHandle();
        hideFormatBar();
    },
    blocked: () => connectionDraftBlocked,
});

const isHeadingBlock = (el) => !!el?.matches?.('.su-block[data-depth]');
const blockRange = (el) => [Number(el.dataset.start), Number(el.dataset.end)];
const headingKey = (block) =>
    [...block.firstElementChild.childNodes]
        .filter((n) => !n.classList?.contains('su-anchor'))
        .map((n) => n.textContent)
        .join('')
        .trim();
const isEditable = (el) =>
    !!el?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .cm-editor');

// The heading's next heading at the same or a higher level, or null at the end.
function sectionBoundary(heading) {
    const depth = Number(heading.dataset.depth);
    for (let el = heading.nextElementSibling; el; el = el.nextElementSibling) {
        if (isHeadingBlock(el) && Number(el.dataset.depth) <= depth) return el;
    }
    return null;
}
const sectionRange = (heading) => [
    Number(heading.dataset.start),
    Number(sectionBoundary(heading)?.dataset.start ?? markdown.length),
];
const targetRange = (el) => (isHeadingBlock(el) ? sectionRange(el) : blockRange(el));

function previewInSync(quiet = false) {
    if (markdown === renderedMarkdown) return true;
    if (!quiet) toast('The preview is updating. Try again in a moment.');
    return false;
}

function editSource(start, end, text, anchor) {
    if (!connectionEditable()) return;
    undoStack.push(markdown);
    // ponytail: undo keeps full snapshots, so large documents keep fewer (~50M chars total).
    while (undoStack.length > Math.min(UNDO_LIMIT, Math.ceil(5e7 / markdown.length))) undoStack.shift();
    redoStack.length = 0;
    applyEdit(`${markdown.slice(0, start)}${text}${markdown.slice(end)}`, anchor);
}

function applyEdit(text, anchor) {
    const block = anchor?.closest?.('.su-block') ?? anchor;
    scrollAnchor = block?.isConnected
        ? { start: Number(block.dataset.start), top: block.getBoundingClientRect().top }
        : null;
    // Edits run inside user gestures, which lets Chromium show its write-permission prompt.
    if (host.fileAutoSave?.() !== false)
        fileHandle
            ?.requestPermission?.({ mode: 'readwrite' })
            .then((state) => {
                if (state === 'granted') persistSoon();
            })
            .catch(() => {});
    setMarkdown(text);
    // Preview edits (and their undo) re-render at once rather than after the typing debounce.
    clearTimeout(renderTimer);
    updatePreview();
}

function restoreScrollAnchor() {
    if (!scrollAnchor) return;
    const { start, top } = scrollAnchor;
    scrollAnchor = null;
    const block = [...els.previewArticle.querySelectorAll(':scope > .su-block')].find(
        (b) => Number(b.dataset.start) >= start,
    );
    if (block) els.previewScroll.scrollTop += block.getBoundingClientRect().top - top;
}

// ponytail: full-string snapshots (capped, so ~100x document size in memory).
// Switch to CodeMirror change sets if large documents need deep history.
function undoEdit(redo = false) {
    if (!connectionEditable()) return;
    if (host.connection?.()) {
        void flush().then(() => host.undoConnection?.(redo));
        return;
    }
    const [from, to] = redo ? [redoStack, undoStack] : [undoStack, redoStack];
    if (!from.length) {
        toast(redo ? 'Nothing to redo' : 'Nothing to undo');
        return;
    }
    to.push(markdown);
    applyEdit(from.pop());
    toast(redo ? 'Redone' : 'Undone');
}

// The splice that removes [start, end) from `text` and collapses the blank lines left at the seam.
function deletionSplice(text, start, end) {
    const lead = text.slice(0, start).match(/\n*$/)[0].length;
    const trail = text.slice(end).match(/^\n*/)[0].length;
    const from = start - lead,
        to = end + trail;
    const seam = from === 0 ? 0 : to === text.length ? 1 : Math.min(lead + trail, 2);
    return [from, to, '\n'.repeat(seam)];
}

function deleteSource(start, end, anchor) {
    editSource(...deletionSplice(markdown, start, end), anchor);
}

// Removes each disjoint [start, end) range, last first so earlier offsets stay valid.
// Source between the ranges, such as link definitions, is kept.
function deleteSourceRanges(text, ranges) {
    for (const [start, end] of [...ranges].sort((a, b) => b[0] - a[0])) {
        const [from, to, seam] = deletionSplice(text, start, end);
        text = `${text.slice(0, from)}${seam}${text.slice(to)}`;
    }
    return text;
}

function deleteTarget(el) {
    if (!connectionEditable()) return;
    const [start, end] = targetRange(el);
    deleteSource(start, end, el);
    toast(isHeadingBlock(el) ? 'Section deleted' : 'Block deleted', { label: 'Undo', run: () => undoEdit() });
}

function toggleDone(el) {
    if (!connectionEditable()) return;
    if (el.matches('li[data-check]')) {
        const at = Number(el.dataset.check) + 1;
        editSource(at, at + 1, markdown[at] === ' ' ? 'x' : ' ', el);
        return;
    }
    if (!isHeadingBlock(el)) return;
    const [start, end] = blockRange(el);
    const raw = markdown.slice(start, end);
    const lineEnd = raw.includes('\n') ? raw.indexOf('\n') : raw.length;
    const line = raw.slice(0, lineEnd);
    // ATX headings keep their markers; a setext heading's first line is its text.
    const [, prefix = '', text = line, suffix = ''] = line.match(/^( {0,3}#{1,6}[ \t]+)(.*?)([ \t]+#+[ \t]*)?$/) ?? [];
    const struck = text.match(/^~~(.*)~~$/);
    expandedDone.delete(struck ? struck[1] : text);
    editSource(start, start + lineEnd, `${prefix}${struck ? struck[1] : `~~${text}~~`}${suffix}`, el);
}

// Headings swap whole sections with a sibling section of the same level; other
// blocks and list items swap with their neighbour.
function siblingTarget(el, dir) {
    if (isHeadingBlock(el)) {
        const depth = Number(el.dataset.depth);
        if (dir > 0) {
            const next = sectionBoundary(el);
            return next && Number(next.dataset.depth) === depth ? next : null;
        }
        for (let prev = el.previousElementSibling; prev; prev = prev.previousElementSibling) {
            if (!isHeadingBlock(prev) || Number(prev.dataset.depth) > depth) continue;
            return Number(prev.dataset.depth) === depth ? prev : null;
        }
        return null;
    }
    const sibling = dir > 0 ? el.nextElementSibling : el.previousElementSibling;
    return sibling?.matches(el.matches('li') ? 'li[data-start]' : '.su-block[data-start]') ? sibling : null;
}

// Renumber only the item marker. Continuation and nested content keep their indentation
// relative to the marker, including when a move crosses 9/10 or 99/100.
function renumberListItem(raw, number) {
    const marker = raw.match(/^([ \t]*)(\d{1,9})([.)])([ \t]+)/);
    if (!marker) return raw;
    const [, indent, old, delimiter, gap] = marker;
    const columns = (text) => [...text].reduce((n, c) => n + (c === '\t' ? 4 - (n % 4) : 1), 0);
    const oldWidth = columns(`${indent}${old}${delimiter}${gap}`);
    const delta = columns(`${indent}${number}${delimiter}${gap}`) - oldWidth;
    const lines = raw.split('\n');
    lines[0] = `${indent}${number}${delimiter}${gap}${lines[0].slice(marker[0].length)}`;
    if (delta)
        for (let i = 1; i < lines.length; i++) {
            if (!lines[i].trim()) continue;
            const prefix = lines[i].match(/^[ \t]*/)[0];
            const width = columns(prefix);
            if (width < oldWidth) continue; // Lazy continuation lines need no reindent.
            const target = width + delta;
            let kept = prefix;
            while (columns(kept) > target) kept = kept.slice(0, -1);
            lines[i] = `${kept}${' '.repeat(target - columns(kept))}${lines[i].slice(prefix.length)}`;
        }
    return lines.join('\n');
}

function moveOrderedItem(el, dir, count) {
    const list = el.matches('li') && el.parentElement;
    if (!list || list.tagName !== 'OL') return false;
    const items = [...list.children].filter((item) => item.matches('li'));
    if (items.some((item) => !item.hasAttribute('data-start'))) return false;
    const ranges = items.map(blockRange);
    if (ranges.some(([start, end], i) => end < start || (i && start < ranges[i - 1][1]))) return false;
    if (list.start + items.length - 1 > 999999999) {
        toast('Cannot renumber this list beyond nine-digit Markdown markers.');
        return true;
    }
    const cores = ranges.map(([start, end]) => markdown.slice(start, end).replace(/\n*$/, ''));
    const gaps = ranges.map(([start], i) =>
        markdown.slice(start + cores[i].length, ranges[i + 1]?.[0] ?? ranges[i][1]),
    );
    const from = items.indexOf(el),
        to = Math.max(0, Math.min(items.length - 1, from + dir * count));
    const reordered = [...cores];
    reordered.splice(to, 0, ...reordered.splice(from, 1));
    const text = reordered.map((core, i) => renumberListItem(core, list.start + i) + gaps[i]).join('');
    editSource(ranges[0][0], ranges.at(-1)[1], text, el);
    return true;
}

// Unordered blocks use length-preserving swaps; ordered lists use one renumbered edit.
function moveTarget(el, dir, count = 1) {
    if (!siblingTarget(el, dir)) {
        toast(dir < 0 ? 'Already at the top' : 'Already at the bottom');
        return;
    }
    if (moveOrderedItem(el, dir, count)) return;
    const range = isHeadingBlock(el) ? sectionRange : blockRange;
    // Trailing newlines stay in place so separators survive the swap.
    const split = (s) => {
        const tail = s.match(/\n*$/)[0];
        return [s.slice(0, s.length - tail.length), tail];
    };
    let text = markdown,
        [s0, s1] = range(el),
        lo = s0,
        hi = s1;
    for (let other = el; count-- > 0 && (other = siblingTarget(other, dir));) {
        const [x0, x1, y0, y1] = dir < 0 ? [...range(other), s0, s1] : [s0, s1, ...range(other)];
        const [xCore, xTail] = split(text.slice(x0, x1)),
            [yCore, yTail] = split(text.slice(y0, y1));
        text = `${text.slice(0, x0)}${yCore}${xTail}${text.slice(x1, y0)}${xCore}${yTail}${text.slice(y1)}`;
        [s0, s1] = dir < 0 ? [x0, x0 + yCore.length + xTail.length] : [y1 - xCore.length - yTail.length, y1];
        lo = Math.min(lo, x0);
        hi = Math.max(hi, y1);
    }
    editSource(lo, hi, text.slice(lo, hi), el);
}

async function copyTarget(el, source = false) {
    let text;
    if (source) {
        // Copy only this block, not a heading's section. Keep its source syntax and whitespace.
        text = markdown.slice(...blockRange(el));
    } else {
        els.previewArticle.classList.add('su-copying');
        text = el.innerText.trim();
        els.previewArticle.classList.remove('su-copying');
    }
    await copyText(text, source);
}

// Start the write in the activation gesture. Both block and selection copies use the same feedback.
async function copyText(text, source = false) {
    try {
        await navigator.clipboard.writeText(text);
        toast(source ? 'Copied source' : 'Copied text');
    } catch {
        toast('Failed to copy');
    }
}

// Checkbox state, done sections (struck-through headings), and collapsing.
function decorateBlocks() {
    const root = els.previewArticle;
    // Wide ordered markers must fit inside the list, not spill into its controls.
    for (const list of root.querySelectorAll('ol')) {
        let number = list.start,
            digits = String(number).length;
        for (const item of list.children)
            if (item.matches('li')) {
                if (item.hasAttribute('value')) number = item.value;
                digits = Math.max(digits, String(number++).length);
            }
        list.style.setProperty('--su-list-marker-width', `${digits + 2}ch`);
    }
    for (const box of root.querySelectorAll('li[data-check] input[type="checkbox"]')) {
        const li = box.closest('li');
        if (!li.hasAttribute('data-check')) continue;
        box.disabled = !connectionEditable();
        box.title = 'Toggle done';
        li.classList.toggle('su-checked', box.checked);
    }
    let doneDepth = 0,
        collapsed = false;
    for (const el of root.children) {
        el.classList.remove('su-done', 'su-done-section', 'su-collapsed', 'su-expanded');
        const depth = isHeadingBlock(el) ? Number(el.dataset.depth) : 0;
        if (doneDepth && (!depth || depth > doneDepth)) {
            el.classList.add('su-done-section');
            el.classList.toggle('su-collapsed', collapsed);
            continue;
        }
        doneDepth = 0;
        if (!depth) continue;
        const key = headingKey(el);
        const del = el.firstElementChild.querySelector(':scope > del');
        if (!del || del.textContent.trim() !== key) continue;
        doneDepth = depth;
        collapsed = !expandedDone.has(key);
        el.classList.add('su-done', 'su-done-section');
        el.classList.toggle('su-expanded', !collapsed);
    }
}

// "N of M left" counts task items plus top-level sections (shallowest heading
// below h1). Shown once the document has tasks or a section is marked done.
function progressSummary() {
    const root = els.previewArticle;
    const tasks = [...root.querySelectorAll('li[data-check]')];
    const headings = [...root.querySelectorAll(':scope > .su-block[data-depth]')].filter(
        (h) => h.dataset.depth !== '1',
    );
    const depth = Math.min(...headings.map((h) => Number(h.dataset.depth)));
    const sections = headings.filter((h) => Number(h.dataset.depth) === depth);
    const doneSections = sections.filter((h) => h.classList.contains('su-done')).length;
    if (!tasks.length && !doneSections) return '';
    const left = tasks.filter((li) => !li.classList.contains('su-checked')).length + sections.length - doneSections;
    return ` · ${left} of ${tasks.length + sections.length} left`;
}

// ---- Block handle (+ and grip) and actions menu ----
function blockViewport() {
    const rect = els.previewScroll.getBoundingClientRect();
    const header = document.fullscreenElement ? 0 : (els.pageHeader?.getBoundingClientRect().bottom ?? 0);
    return { top: Math.max(rect.top, header, 0), bottom: Math.min(rect.bottom, window.innerHeight) };
}

function showHandle(target) {
    if (!connectionEditable()) {
        hideHandle();
        return;
    }
    hoverTarget = target;
    const scroll = els.previewScroll.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    const left = (target.matches('li') ? target.parentElement : target).getBoundingClientRect().left;
    els.blockHandle.style.top = `${rect.top - scroll.top + els.previewScroll.scrollTop}px`;
    els.blockHandle.hidden = false;
    const viewport = blockViewport();
    const top = Math.min(Math.max(rect.top, viewport.top + 4), viewport.bottom - els.blockHandle.offsetHeight - 4);
    els.blockHandle.style.top = `${top - scroll.top + els.previewScroll.scrollTop}px`;
    els.blockHandle.style.left = `${left - scroll.left + els.previewScroll.scrollLeft - els.blockHandle.offsetWidth - 8}px`;
}
function hideHandle() {
    hoverTarget = null;
    els.blockHandle.hidden = true;
}
function closeBlockMenu() {
    els.blockMenu.hidden = true;
    els.blockGripBtn.setAttribute('aria-expanded', 'false');
    menuTarget = null;
}
function openBlockMenu() {
    if (!connectionEditable()) return;
    if (!hoverTarget || !previewInSync()) return;
    menuTarget = hoverTarget;
    const heading = isHeadingBlock(menuTarget);
    const task = menuTarget.matches('li[data-check]');
    const done = heading ? menuTarget.classList.contains('su-done') : menuTarget.classList.contains('su-checked');
    const item = (action) => els.blockMenu.querySelector(`[data-action="${action}"]`);
    item('done').hidden = !heading && !task;
    item('done').textContent = done ? 'Mark not done' : 'Mark done';
    item('delete').textContent = heading ? 'Delete section' : 'Delete';
    item('up').textContent = heading ? 'Move section up' : 'Move up';
    item('down').textContent = heading ? 'Move section down' : 'Move down';
    const r = els.blockGripBtn.getBoundingClientRect();
    els.blockMenu.style.top = `${Math.round(Math.min(r.bottom + 4, window.innerHeight - 260))}px`;
    els.blockMenu.style.left = `${Math.round(r.left)}px`;
    els.blockMenu.hidden = false;
    els.blockGripBtn.setAttribute('aria-expanded', 'true');
    els.blockMenu.querySelector('button:not([hidden])')?.focus();
}

const blockActions = {
    edit: (el) => openBlockEditor(el),
    done: toggleDone,
    copy: copyTarget,
    copySource: (el) => copyTarget(el, true),
    up: (el) => moveTarget(el, -1),
    down: (el) => moveTarget(el, 1),
    delete: deleteTarget,
};

// Gaps belong to adjacent siblings, not to the list/ancestor block. Keep the
// currently hovered neighbor until the pointer enters another item's content.
function listHoverTarget(rows, y, preferred) {
    const byItem = new Map(rows.map((row) => [row.item, row]));
    let hit = null,
        gap = null;
    for (const row of rows) {
        if (row.bottom <= row.top) continue;
        if (y >= row.top && y < row.bottom) hit = row.item;
        let next = byItem.get(row.next);
        while (next && next.bottom <= next.top) next = byItem.get(next.next);
        if (next && y >= row.bottom && y < next.top) {
            gap =
                preferred === row.item || preferred === next.item
                    ? preferred
                    : y <= (row.bottom + next.top) / 2
                      ? row.item
                      : next.item;
        }
    }
    // A nested gap must win over the containing parent item's bounding box.
    return gap ?? hit;
}

function blockTargetAt(el, x, y) {
    const article = els.previewArticle.getBoundingClientRect();
    const scroll = els.previewScroll.getBoundingClientRect();
    if (x < scroll.left || x > article.right || !article.width) return null;
    if (els.blockHandle.contains(el) && hoverTarget?.isConnected) return hoverTarget;
    let target = el.closest?.(BLOCK_TARGET);
    if (!target || !els.previewArticle.contains(target)) {
        target = [...els.previewArticle.children].find((block) => {
            if (!block.matches('.su-block[data-start]')) return false;
            const r = block.getBoundingClientRect();
            return r.height > 0 && y >= r.top && y < r.bottom;
        });
    }
    if (!target) return null;
    const owner = target.matches('li') ? target.parentElement : target;
    const rows = [...owner.querySelectorAll('li[data-start]')].map((item) => {
        const r = item.getBoundingClientRect();
        return { item, next: item.nextElementSibling, top: r.top, bottom: r.bottom };
    });
    return listHoverTarget(rows, y, hoverTarget) ?? target;
}
els.previewScroll.addEventListener('mousemove', (e) => {
    if (tableEditor.editing()) return;
    if (blockEditor || !els.blockMenu.hidden || drag) return;
    const target = blockTargetAt(e.target, e.clientX, e.clientY);
    if (target) showHandle(target);
    else hideHandle();
});
els.previewScroll.addEventListener('mouseleave', (e) => {
    if (els.blockMenu.hidden && !drag && !els.blockHandle.contains(e.relatedTarget)) hideHandle();
});

// Dragging the grip reorders the block among the siblings Move up/down would
// visit; a plain click opens the menu.
let drag = null;
let gripDragged = false;
let dragScrollFrame = 0;
function dropPosition(source, y) {
    const list = [source];
    for (let s = siblingTarget(source, -1); s; s = siblingTarget(s, -1)) list.unshift(s);
    for (let s = siblingTarget(source, 1); s; s = siblingTarget(s, 1)) list.push(s);
    const visible = (el) => el.getClientRects().length > 0;
    let index = list.findIndex((el) => {
        if (!visible(el)) return false;
        const r = el.getBoundingClientRect();
        return y < r.top + r.height / 2;
    });
    if (index < 0) index = list.length;
    const last = list.findLast(visible);
    const boundary = isHeadingBlock(last) && sectionBoundary(last);
    const lineY =
        index < list.length
            ? list[index].getBoundingClientRect().top
            : boundary
              ? boundary.getBoundingClientRect().top
              : (isHeadingBlock(last)
                    ? [...els.previewArticle.children].findLast(visible)
                    : last
                ).getBoundingClientRect().bottom;
    const from = list.indexOf(source);
    return index > from ? { dir: 1, count: index - from - 1, lineY } : { dir: -1, count: from - index, lineY };
}
function endDrag() {
    cancelAnimationFrame(dragScrollFrame);
    if (drag?.active) gripDragged = true;
    drag?.source.classList.remove('su-dragging');
    els.blockGripBtn.classList.remove('su-grip-dragging');
    els.blockDropLine.hidden = true;
    drag = null;
}
function updateDragDrop() {
    if (!drag?.active) return;
    const scroll = els.previewScroll.getBoundingClientRect();
    drag.drop = dropPosition(drag.source, drag.clientY);
    const rect = drag.source.getBoundingClientRect();
    Object.assign(els.blockDropLine.style, {
        top: `${drag.drop.lineY - scroll.top + els.previewScroll.scrollTop - 1}px`,
        left: `${rect.left - scroll.left + els.previewScroll.scrollLeft}px`,
        width: `${rect.width}px`,
    });
    els.blockDropLine.hidden = false;
}
function scrollDrag(time) {
    if (!drag?.active) return;
    if (!drag.source.isConnected || markdown !== renderedMarkdown || viewMode !== 'preview') {
        endDrag();
        return;
    }
    const r = blockViewport();
    const pressure =
        drag.clientY < r.top + 40
            ? -Math.min(1, (r.top + 40 - drag.clientY) / 40)
            : drag.clientY > r.bottom - 40
              ? Math.min(1, (drag.clientY - r.bottom + 40) / 40)
              : 0;
    const scroller =
        els.previewScroll.scrollHeight > els.previewScroll.clientHeight ? els.previewScroll : document.scrollingElement;
    const before = scroller.scrollTop;
    scroller.scrollTop += (pressure * 640 * Math.max(0, Math.min(time - drag.time, 50))) / 1000;
    drag.time = time;
    if (scroller.scrollTop !== before) updateDragDrop();
    dragScrollFrame = requestAnimationFrame(scrollDrag);
}
els.blockGripBtn.addEventListener('pointerdown', (e) => {
    if (!connectionEditable()) return;
    gripDragged = false;
    if (e.button !== 0 || !hoverTarget) return;
    e.preventDefault();
    els.blockGripBtn.focus({ preventScroll: true });
    drag = {
        source: hoverTarget,
        x: e.clientX,
        y: e.clientY,
        clientY: e.clientY,
        active: false,
        drop: null,
        time: performance.now(),
    };
    els.blockGripBtn.setPointerCapture(e.pointerId);
});
els.blockGripBtn.addEventListener('pointermove', (e) => {
    if (!drag) return;
    drag.clientY = e.clientY;
    if (!drag.active) {
        if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 4 || !previewInSync()) return;
        drag.active = true;
        closeBlockMenu();
        drag.source.classList.add('su-dragging');
        els.blockGripBtn.classList.add('su-grip-dragging');
        drag.time = performance.now();
        dragScrollFrame = requestAnimationFrame(scrollDrag);
    }
    updateDragDrop();
});
els.blockGripBtn.addEventListener('pointerup', () => {
    const { active, source, drop } = drag ?? {};
    endDrag();
    if (!active) return;
    gripDragged = true;
    if (drop?.count && source.isConnected && previewInSync()) moveTarget(source, drop.dir, drop.count);
});
els.blockGripBtn.addEventListener('pointercancel', endDrag);
els.blockGripBtn.addEventListener('lostpointercapture', endDrag);
window.addEventListener('blur', endDrag);
els.blockGripBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (gripDragged) {
        gripDragged = false;
        return;
    }
    if (els.blockMenu.hidden) openBlockMenu();
    else closeBlockMenu();
});
els.blockAddBtn.addEventListener('click', () => {
    if (hoverTarget && previewInSync()) openBlockEditor(hoverTarget, true);
});
els.blockMenu.addEventListener('click', (e) => {
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (action && !['copy', 'copySource'].includes(action) && !connectionEditable()) return;
    const target = menuTarget;
    closeBlockMenu();
    if (action && target?.isConnected && previewInSync()) blockActions[action](target);
});
document.addEventListener('click', (e) => {
    if (!els.blockMenu.hidden && !els.blockMenu.contains(e.target)) closeBlockMenu();
});
els.previewScroll.addEventListener(
    'scroll',
    () => {
        if (!els.blockMenu.hidden) closeBlockMenu();
    },
    { passive: true },
);

els.previewArticle.addEventListener('click', (e) => {
    if (e.target.matches?.('input[type="checkbox"]')) {
        const li = e.target.closest('li');
        if (!li?.hasAttribute('data-check')) return;
        if (!previewInSync()) {
            e.preventDefault();
            return;
        }
        toggleDone(li);
        return;
    }
    const heading = e.target.closest?.('.su-done > :is(h1, h2, h3, h4, h5, h6)');
    if (!heading || e.target.closest('a')) return;
    const key = headingKey(heading.parentElement);
    if (!expandedDone.delete(key)) expandedDone.add(key);
    decorateBlocks();
});

els.previewArticle.addEventListener('dblclick', (e) => {
    if (e.target.closest('.su-table-cell-editor')) return;
    if (e.target.closest('a, input, button, .su-diagram, .su-mermaid, .su-block-editor')) return;
    const target = e.target.closest(BLOCK_TARGET);
    if (!target || !previewInSync()) return;
    window.getSelection()?.removeAllRanges();
    openBlockEditor(target);
});

// ---- Selection formatting toolbar ----
// A format wraps (or unwraps) exactly the selected characters in the block source.
const FORMATS = {
    bold: { tag: 'strong', markers: ['**', '__'] },
    italic: { tag: 'em', markers: ['*', '_'] },
    strike: { tag: 'del', markers: ['~~', '~'] },
    highlight: { tag: 'mark.su-hl', markers: ['=='] },
    code: { tag: 'code', markers: ['`'] },
};
const FORMAT_IGNORED = '.su-anchor, .markdown-alert-title';
const QUOTE_PREFIX_RE = /^(?: {0,3}>[ \t]?)+/gm;
const QUOTE_ALERT_RE = /^(?: {0,3}>[ \t]?)+\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*/gim;
let selectingWithMouse = false;
let formatTimer;
let pendingSelection = null;
let queuedFormat = null; // A format clicked while the previous one re-renders.
let toolbarSelection = null; // Retains the selection when a toolbar button receives keyboard focus.

function selectionTarget() {
    const sel = window.getSelection();
    if (viewMode !== 'preview' || blockEditor || !sel?.rangeCount || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    const node = range.commonAncestorContainer;
    const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    let block = el?.closest(BLOCK_TARGET);
    if (el?.closest('table')) {
        block = tableSelectionBlock(el, range);
        if (!block) return null;
    }
    if (
        !block ||
        !els.previewArticle.contains(block) ||
        el.closest('pre, .katex, .su-diagram, .su-mermaid, .su-anchor')
    )
        return null;
    // Alert titles are generated from the directive, not editable source text.
    if ([...block.querySelectorAll('.markdown-alert-title')].some((title) => range.intersectsNode(title))) return null;
    const text = range.toString().trim();
    return text ? { range, el, block, text } : null;
}

const formatTextNode = (node, root) => {
    const parent = node.parentElement ?? root;
    return (
        !parent.closest(FORMAT_IGNORED) && (node.nodeValue.trim() || !parent.matches('.su-block, blockquote, ul, ol'))
    );
};

// Rendered text of `block` up to a boundary point, without generated labels or layout whitespace.
function renderedText(block, container = block, offset = block.childNodes.length) {
    const range = document.createRange();
    range.setStart(block, 0);
    range.setEnd(container, offset);
    const frag = range.cloneContents();
    for (const generated of frag.querySelectorAll(FORMAT_IGNORED)) generated.remove();
    const walker = document.createTreeWalker(frag, NodeFilter.SHOW_TEXT);
    let text = '';
    for (let node; (node = walker.nextNode());) if (formatTextNode(node, block)) text += node.nodeValue;
    return text;
}

function inlineText(md) {
    const tpl = document.createElement('template');
    tpl.innerHTML = marked.parseInline(md);
    return tpl.content.textContent;
}

// Rendered characters are matched in order against the block source (skipping
// markup), then the span grows until it renders to exactly the text it covers,
// so markers inside it stay balanced. A selection that starts or ends inside a
// formatted run grows to cover the whole run. With `fits`, the span then widens over
// markup that renders nothing (`word` -> `~~word~~`) to the largest span `fits` accepts.
function selectionSourceRange({ range, block }, fits) {
    const [start, end] = blockRange(block);
    const raw = markdown.slice(start, end);
    const quoted = !!block.querySelector(':scope > blockquote');
    // Mask quote syntax without moving offsets, including the removed alert directive.
    const mask = (s) => '\0'.repeat(s.length);
    const source = quoted ? raw.replace(QUOTE_ALERT_RE, mask).replace(QUOTE_PREFIX_RE, mask) : raw;
    const sourceText = (s) => inlineText(quoted ? s.replace(QUOTE_PREFIX_RE, '') : s);
    const text = renderedText(block);
    let rs = renderedText(block, range.startContainer, range.startOffset).length;
    let re = renderedText(block, range.endContainer, range.endOffset).length;
    while (rs < re && /\s/.test(text[rs])) rs++;
    while (re > rs && /\s/.test(text[re - 1])) re--;
    // ponytail: greedy matching can land on markup that repeats the next character
    // (a link URL, say); the render check below rejects most such misses.
    const map = [];
    const space = /\s/g;
    const prefix = block.matches('li') ? (raw.match(LIST_ITEM_RE)?.[0].length ?? 0) : 0;
    for (let i = 0, j = prefix; i < text.length; i++) {
        space.lastIndex = j;
        const k = /\s/.test(text[i]) ? (space.exec(source)?.index ?? -1) : source.indexOf(text[i], j);
        map.push(k);
        if (k >= 0) j = k + 1;
    }
    const a = map[rs],
        b = map[re - 1] + 1;
    if (re <= rs || a < 0 || b <= 0) return null;
    const covered = (s, e) => map.reduce((t, k, i) => (k >= s && k < e ? t + text[i] : t), '');
    // List continuations lose their indentation in the preview; compare visible whitespace,
    // but keep the original source offsets so formatting preserves every untouched byte.
    const normalize = (s) => s.replace(/\s+/g, ' ').trim();
    const renders = (s, e) =>
        source[s] !== '\0' &&
        source[e - 1] !== '\0' &&
        normalize(sourceText(raw.slice(s, e))) === normalize(covered(s, e));
    const widen = (s, e) => {
        const mapped = new Set(map);
        // ponytail: widening stops at 16 unrendered characters per side, enough for nested markers.
        let lo = s,
            hi = e;
        while (lo > 0 && s - lo < 16 && !mapped.has(lo - 1) && source[lo - 1] !== '\0') lo--;
        while (hi < raw.length && hi - e < 16 && !mapped.has(hi) && source[hi] !== '\0') hi++;
        let best = [s, e];
        for (let x = lo; x <= s; x++) {
            for (let y = hi; y >= e; y--) {
                if (y - x > best[1] - best[0] && fits(start + x, start + y) && renders(x, y)) best = [x, y];
            }
        }
        return [start + best[0], start + best[1]];
    };
    // ponytail: growth stops at 64 characters; a longer miss shows the toast.
    for (let grow = 0; grow <= 64; grow++) {
        for (let before = Math.min(grow, a); before >= 0; before--) {
            const s = a - before,
                e = b + grow - before;
            if (e <= raw.length && renders(s, e)) return fits ? widen(s, e) : [start + s, start + e];
        }
    }
    return null;
}

// Wraps text in a marker, keeping edge whitespace outside it (`~~ a~~` is not strikethrough).
function wrapMarker(text, marker) {
    const core = text.trim();
    return core ? `${text.match(/^\s*/)[0]}${marker}${core}${marker}${text.match(/\s*$/)[0]}` : text;
}

// Runs that already have the format and touch the selection, with the source
// span of their contents and the marker around it.
function formatRuns(sel, format) {
    return [...sel.block.querySelectorAll(format.tag)]
        .filter((el) => sel.range.intersectsNode(el))
        .flatMap((el) => {
            const contents = document.createRange();
            contents.selectNodeContents(el);
            // Markers go longest first, so `~~a~~` is not read as `~` around `~a~`.
            const between = (m) => (s, e) => markdown.slice(s - m.length, s) === m && markdown.startsWith(m, e);
            for (const marker of format.markers) {
                const span = selectionSourceRange({ range: contents, block: sel.block }, between(marker));
                if (span && between(marker)(...span)) return [{ start: span[0], end: span[1], marker }];
            }
            return [];
        });
}

// The bar stays up after a format: the re-render restores the selection from its
// rendered-text offsets, which formatting never changes.
function restoreFormatSelection() {
    const pending = pendingSelection;
    pendingSelection = null;
    const block = pending && els.previewArticle.querySelector(pending.selector);
    if (!block) return;
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => (formatTextNode(n, block) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
    });
    const points = [];
    for (let pos = 0, node; points.length < 4 && (node = walker.nextNode()); pos += node.length) {
        if (!points.length && pos + node.length > pending.start) points.push(node, pending.start - pos);
        if (points.length && pos + node.length >= pending.end) points.push(node, pending.end - pos);
    }
    if (points.length !== 4) return;
    window.getSelection().setBaseAndExtent(...points);
    updateFormatBar();
}

function applyFormat(kind) {
    const sel = selectionTarget();
    if (!sel) {
        hideFormatBar();
        return;
    }
    // The selection still marks the right text; apply once the preview catches up.
    if (markdown !== renderedMarkdown) {
        queuedFormat = kind;
        return;
    }
    const minimal = selectionSourceRange(sel);
    if (!minimal) {
        hideFormatBar();
        toast('Could not find the selected text in the source. Double-click the block to edit it.');
        return;
    }
    const format = FORMATS[kind];
    const runs = formatRuns(sel, format);
    // The selection takes in the markers of other formats it covers, staying inside a run of this format.
    const within = runs.find((r) => minimal[0] >= r.start && minimal[1] <= r.end);
    const [at, end] = selectionSourceRange(sel, within ? (s, e) => s >= within.start && e <= within.end : () => true);
    const text = markdown.slice(at, end);
    pendingSelection = {
        selector: `${sel.block.matches('li') ? 'li' : '.su-block'}[data-start="${sel.block.dataset.start}"]`,
        start: renderedText(sel.block, sel.range.startContainer, sel.range.startOffset).length,
        end: renderedText(sel.block, sel.range.endContainer, sel.range.endOffset).length,
    };
    if (sel.block.matches('td, th')) pendingSelection.selector = tableSelectionSelector(sel.block);
    // Inside a run that already has the format: remove it from the selection,
    // re-wrapping whatever is left of the run on either side.
    const outer = runs.find((r) => at >= r.start && end <= r.end);
    if (outer) {
        const m = outer.marker;
        editSource(
            outer.start - m.length,
            outer.end + m.length,
            `${wrapMarker(markdown.slice(outer.start, at), m)}${text}${wrapMarker(markdown.slice(end, outer.end), m)}`,
            sel.block,
        );
        return;
    }
    // Runs inside the selection lose their markers, so the result is one run.
    const cuts = runs
        .filter((r) => r.start - r.marker.length >= at && r.end + r.marker.length <= end)
        .flatMap((r) => [
            [r.start - r.marker.length, r.start],
            [r.end, r.end + r.marker.length],
        ])
        .sort((x, y) => x[0] - y[0]);
    let inner = '',
        pos = at;
    for (const [s, e] of cuts) {
        inner += markdown.slice(pos, s);
        pos = e;
    }
    inner += markdown.slice(pos, end);
    // Inline-code conversion must not turn quote prefixes into literal code or drop them.
    let codeText = text;
    if (kind === 'code') {
        const quoted = !!sel.block.querySelector(':scope > blockquote');
        const prefixes = quoted ? [...text.matchAll(/\n((?: {0,3}>[ \t]?)+)/g)].map((m) => m[1]) : [];
        codeText = inlineText(quoted ? text.replace(QUOTE_PREFIX_RE, '') : text).replace(
            /\n/g,
            () => `\n${prefixes.shift() ?? ''}`,
        );
    }
    // ponytail: rendered text containing a backtick needs a longer code fence.
    editSource(at, end, wrapMarker(kind === 'code' ? codeText : inner, format.markers[0]), sel.block);
}

const COARSE_POINTER = matchMedia('(pointer: coarse)');
function hideFormatBar() {
    if (els.formatBar.contains(document.activeElement)) {
        els.previewArticle.setAttribute('tabindex', '-1');
        els.previewArticle.focus({ preventScroll: true });
        els.previewArticle.addEventListener('blur', () => els.previewArticle.removeAttribute('tabindex'), {
            once: true,
        });
    }
    els.formatBar.hidden = true;
    toolbarSelection = null;
}
function updateFormatBar() {
    const sel = selectionTarget();
    const range = sel?.range ?? commentableRange();
    if (!range) {
        if (toolbarSelection && els.formatBar.contains(document.activeElement)) return;
        hideFormatBar();
        return;
    }
    toolbarSelection = { range: range.cloneRange(), text: '', source: renderedMarkdown };
    els.formatBar.querySelector('[data-comment]').hidden = !connectionReviewEditable();
    els.formatBar.querySelector('[data-delete-selection]').hidden =
        !connectionEditable() || !previewInSync(true) || !selectedBlocks(range);
    // Selections across blocks or inside code can be commented on, not formatted.
    for (const el of els.formatBar.querySelectorAll('[data-format], [data-format-sep]')) el.hidden = !sel;
    if (!connectionEditable())
        for (const el of els.formatBar.querySelectorAll('[data-format], [data-format-sep]')) el.hidden = true;
    const viewport = window.visualViewport;
    const pane = els.previewScroll.getBoundingClientRect();
    const left = Math.max(viewport?.offsetLeft ?? 0, pane.left) + 8;
    const right = Math.min((viewport?.offsetLeft ?? 0) + (viewport?.width ?? innerWidth), pane.right) - 8;
    const top = Math.max(viewport?.offsetTop ?? 0, pane.top) + 8;
    const bottom = Math.min((viewport?.offsetTop ?? 0) + (viewport?.height ?? innerHeight), pane.bottom) - 8;
    const visible = [...range.getClientRects()].filter(
        (r) => r.bottom > top && r.top < bottom && r.right > left && r.left < right,
    );
    const r = visible.at(-1);
    if (!r || right <= left || bottom <= top) {
        hideFormatBar();
        return;
    }
    els.formatBar.style.maxWidth = `${right - left}px`;
    els.formatBar.hidden = false;
    const buttons = [...els.formatBar.querySelectorAll('button')];
    const current =
        buttons.find((button) => !button.hidden && (button === document.activeElement || button.tabIndex === 0)) ??
        buttons.find((button) => !button.hidden);
    for (const button of buttons) button.tabIndex = button === current ? 0 : -1;
    const { width, height } = els.formatBar.getBoundingClientRect();
    // Touch browsers draw their own selection menu above the text, so ours goes below the handles.
    const below = COARSE_POINTER.matches ? r.bottom + 32 : r.top - height - 8 < top ? r.bottom + 8 : null;
    const y = below !== null && below + height <= bottom ? below : r.top - height - 8;
    els.formatBar.style.top = `${Math.round(Math.max(top, Math.min(y, bottom - height)))}px`;
    els.formatBar.style.left = `${Math.round(Math.max(left, Math.min(r.left + r.width / 2 - width / 2, right - width)))}px`;
    toolbarSelection.text = window.getSelection().toString();
}
document.addEventListener('selectionchange', () => {
    clearTimeout(formatTimer);
    if (!selectingWithMouse) formatTimer = setTimeout(updateFormatBar, 100);
});
// Only mouse drags defer the bar: a touch long-press selects text and ends in
// `pointercancel`, never `pointerup`.
els.previewArticle.addEventListener('pointerdown', (e) => {
    selectingWithMouse = e.pointerType === 'mouse' && !COARSE_POINTER.matches;
    hideFormatBar();
});
const endPointerSelection = () => {
    selectingWithMouse = false;
    clearTimeout(formatTimer);
    formatTimer = setTimeout(updateFormatBar, 0);
};
document.addEventListener('pointerup', endPointerSelection);
document.addEventListener('pointercancel', endPointerSelection);
document.addEventListener('contextmenu', endPointerSelection);
window.addEventListener('blur', endPointerSelection);
const positionFormatBar = () => {
    if (!els.formatBar.hidden) updateFormatBar();
};
els.previewScroll.addEventListener('scroll', positionFormatBar, { passive: true });
window.addEventListener('resize', positionFormatBar);
window.visualViewport?.addEventListener('resize', positionFormatBar);
window.visualViewport?.addEventListener('scroll', positionFormatBar);

// Clip a selection to one source-mapped block, excluding a next-block boundary with no selected text.
function selectionInBlock(range, block) {
    const clipped = document.createRange();
    clipped.selectNodeContents(block);
    if (clipped.comparePoint(range.startContainer, range.startOffset) === 0)
        clipped.setStart(range.startContainer, range.startOffset);
    if (clipped.comparePoint(range.endContainer, range.endOffset) === 0)
        clipped.setEnd(range.endContainer, range.endOffset);
    return range.intersectsNode(block) && clipped.toString().trim() ? clipped : null;
}

// A selected complete block keeps its syntax. Partial endpoints map within their own block or cell.
function copySelectionSourceRange(range) {
    const blocks = [...els.previewArticle.querySelectorAll(':scope > .su-block[data-start]')].filter((block) =>
        selectionInBlock(range, block),
    );
    if (!blocks.length) return null;
    const boundary = (block, end) => {
        let clipped = selectionInBlock(range, block);
        const all = renderedText(block);
        const before = renderedText(block, clipped.startContainer, clipped.startOffset);
        const after = renderedText(block, clipped.endContainer, clipped.endOffset);
        if (!before.trim() && after.trim() === all.trim()) return blockRange(block)[end ? 1 : 0];
        const container = end ? clipped.endContainer : clipped.startContainer;
        const element = container.nodeType === Node.ELEMENT_NODE ? container : container.parentElement;
        const item = element.closest('li[data-start]');
        if (item && block.contains(item)) {
            block = item;
            clipped = selectionInBlock(range, block);
        }
        const cell = element.closest('td, th');
        if (cell && block.contains(cell)) {
            const cellRange = selectionInBlock(range, cell);
            block = tableSelectionBlock(cell, cellRange) ?? block;
            clipped = selectionInBlock(range, block);
        }
        const code = element.closest('pre code');
        let span;
        if (code && block.contains(code)) {
            const [start, stop] = blockRange(block);
            const raw = markdown.slice(start, stop);
            const selected = selectionInBlock(range, code);
            span = codeSelectionSourceRange(
                raw,
                code.textContent,
                renderedText(code, selected.startContainer, selected.startOffset).length,
                renderedText(code, selected.endContainer, selected.endOffset).length,
            );
            if (span) span = span.map((offset) => start + offset);
        } else {
            const title = block.querySelector('.markdown-alert-title');
            if (title && title.contains(container)) {
                const [start, stop] = blockRange(block);
                const directive = markdown.slice(start, stop).match(/\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i);
                if (directive) return end ? start + directive.index + directive[0].length : start;
            }
            span = selectionSourceRange({ range: clipped, block }, () => true);
        }
        return span?.[end ? 1 : 0] ?? null;
    };
    const start = boundary(blocks[0], false),
        end = boundary(blocks.at(-1), true);
    return start !== null && end !== null && end > start ? [start, end] : null;
}

// Code text is literal, but indented fences lose their indentation in the preview.
function codeSelectionSourceRange(raw, text, from, to) {
    let cursor = raw.match(/^ {0,3}(?:`{3,}|~{3,})[^\n]*\n/)?.[0].length ?? 0;
    let offset = 0,
        start = null,
        end = null;
    const lines = text.split('\n');
    for (const [index, line] of lines.entries()) {
        const newline = raw.indexOf('\n', cursor);
        const stop = newline < 0 ? raw.length : newline;
        const original = raw.slice(cursor, stop);
        const at = stop - line.length;
        if (!original.endsWith(line) || at < cursor) return null;
        const length = line.length + (index < lines.length - 1 ? 1 : 0);
        if (from >= offset && from < offset + length) start = at + from - offset;
        if (to > offset && to <= offset + length) end = at + to - offset;
        if (start !== null && end !== null) return [start, end];
        offset += length;
        cursor = stop + 1;
    }
    return null;
}

// The live selection, or the toolbar's saved one after focus moved to a toolbar button.
// Null with a toast when the preview changed since the selection was made.
function toolbarRange() {
    const live = commentableRange();
    const saved = toolbarSelection;
    // A second selection can be activated before the selectionchange debounce updates the toolbar.
    const same =
        live &&
        saved &&
        ['startContainer', 'startOffset', 'endContainer', 'endOffset'].every((key) => live[key] === saved.range[key]);
    const selected =
        live && !same ? { range: live, text: window.getSelection().toString(), source: renderedMarkdown } : saved;
    if (!selected || !selected.range.startContainer.isConnected || !selected.range.endContainer.isConnected)
        return null;
    if (selected.source !== renderedMarkdown || !previewInSync()) {
        toast('The selection changed. Select the text again.');
        return null;
    }
    return selected;
}

function copySelection(source) {
    const selected = toolbarRange();
    if (!selected) return;
    const span = source ? copySelectionSourceRange(selected.range) : null;
    if (source && !span) {
        toast('Could not find the selected text in the source. Use Source to copy it.');
        return;
    }
    void copyText(source ? markdown.slice(...span) : selected.text, source);
}

// Whole blocks that a selection touches, when it touches more than one. A selection inside one
// top-level list resolves to its top-level items. Headings act on themselves, not their sections.
function selectedBlocks(range) {
    const blocks = [...els.previewArticle.querySelectorAll(':scope > .su-block[data-start]')].filter((block) =>
        selectionInBlock(range, block),
    );
    if (blocks.length > 1) return blocks;
    const items = blocks.length
        ? [...blocks[0].querySelectorAll(':scope > :is(ul, ol) > li[data-start]')].filter((item) =>
              selectionInBlock(range, item),
          )
        : [];
    return items.length > 1 ? items : null;
}

function deleteSelection() {
    if (!connectionEditable()) return;
    const selected = toolbarRange();
    const blocks = selected && selectedBlocks(selected.range);
    if (!blocks) return;
    const next = deleteSourceRanges(markdown, blocks.map(blockRange));
    window.getSelection()?.removeAllRanges();
    hideFormatBar();
    editSource(0, markdown.length, next, blocks[0]);
    toast(`${blocks.length} ${blocks[0].matches('li') ? 'items' : 'blocks'} deleted`, {
        label: 'Undo',
        run: () => undoEdit(),
    });
}

function formatBarAction(target) {
    if (target.closest('[data-delete-selection]')) {
        deleteSelection();
        return;
    }
    const copy = target.closest('[data-copy-selection]');
    if (copy) {
        copySelection(copy.dataset.copySelection === 'source');
        return;
    }
    if (target.closest('[data-comment]')) {
        startDraft();
        return;
    }
    const kind = target.closest('[data-format]')?.dataset.format;
    if (kind) applyFormat(kind);
}
els.formatBar.addEventListener('mousedown', (e) => e.preventDefault());
// A tap would collapse the selection before `click`; cancelling touchstart keeps it
// (and suppresses that click), so taps act on pointerup instead.
els.formatBar.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
els.formatBar.addEventListener('pointerup', (e) => {
    if (e.pointerType !== 'mouse') formatBarAction(e.target);
});
els.formatBar.addEventListener('click', (e) => formatBarAction(e.target));
els.formatBar.addEventListener('focusout', () => setTimeout(updateFormatBar, 0));
els.formatBar.addEventListener('keydown', (e) => {
    const buttons = [...els.formatBar.querySelectorAll('button')].filter((button) => !button.hidden);
    const index = buttons.indexOf(document.activeElement);
    const direction = getComputedStyle(els.formatBar).direction === 'rtl' ? -1 : 1;
    const step = e.key === 'ArrowRight' ? direction : e.key === 'ArrowLeft' ? -direction : 0;
    const next =
        e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? buttons.length - 1
              : step
                ? (index + step + buttons.length) % buttons.length
                : -1;
    if (next < 0) return;
    e.preventDefault();
    for (const button of buttons) button.tabIndex = button === buttons[next] ? 0 : -1;
    buttons[next]?.focus();
});

// ---- Review comments ----
// Threads anchor to the rendered text by quote plus surrounding context (like the
// W3C TextQuoteSelector), so the Markdown body stays byte-identical and formatting
// the quoted words keeps the anchor. Threads persist as one trailing HTML comment,
// which other Markdown renderers hide.
// HTML tokenizes inline script text before JavaScript. Keep comment openers escaped.
const COMMENTS_RE = /(?:^|\r?\n)\x3c!-- su-comments\r?\n([\s\S]*?)\r?\n-->\s*$/;
function matchCommentBlock(text) {
    const markers = /(?:^|\r?\n)\x3c!-- su-comments\r?\n/g;
    let marker,
        start = -1;
    while ((marker = markers.exec(text))) start = marker.index;
    if (start < 0) return null;
    const match = text.slice(start).match(COMMENTS_RE);
    if (match) match.index = start + (match.index ?? 0);
    return match;
}
const COMMENT_CONTEXT = 32;
const COMMENT_QUOTE_MAX = 2000;
const AUTHOR_KEY = 'su-md-author';
const RAIL_WIDTH_KEY = 'su-md-rail-width';
const RAIL_MODE_KEY = 'su-md-rail-mode';
const RAIL_MODES = ['expanded', 'collapsed', 'hidden'];
const RAIL_MODE_VERBS = { expanded: 'expand', collapsed: 'collapse', hidden: 'hide' };
const RAIL_NARROW = matchMedia('(max-width: 900px)');
const ICON = (paths) =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const RESOLVE_SVG = ICON('<path d="M20 6 9 17l-5-5"/>');
const REOPEN_SVG = ICON('<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>');
const WIDEN_SVG = ICON(
    '<path class="i-widen" d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/><path class="i-narrow" d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/>',
);
const TRASH_SVG = ICON(
    '<path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
);
const commentRenderer = escapeRawBlockText(new marked.Renderer());
commentRenderer.html = ({ text }) => escHTML(text);
const relativeTime = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
const escAttr = (s) => escHTML(String(s)).replace(/"/g, '&quot;');
const anchors = new Map(); // thread id -> Range in the preview, or null when the quote is gone
const highlights =
    'highlights' in CSS
        ? Object.fromEntries(
              ['su-comment', 'su-comment-active'].map((name) => {
                  const h = new Highlight();
                  CSS.highlights.set(name, h);
                  return [name, h];
              }),
          )
        : null;
let activeThread = null;
let draft = null; // A thread being composed: { id: 'draft', quote, prefix, suffix, comments: [] }
let railMode = 'expanded';
const collapsedOverrides = new Map(); // thread id -> collapsed, toggled from the card title
const isCollapsed = (t) =>
    collapsedOverrides.get(t.id) ?? (t.id !== activeThread && (!!t.resolved || railMode === 'collapsed'));

const isThread = (t) =>
    typeof t?.id === 'string' &&
    typeof t.quote === 'string' &&
    !!t.quote &&
    Array.isArray(t.comments) &&
    t.comments.length > 0 &&
    t.comments.every((c) => typeof c?.body === 'string');

function setThreads(next) {
    threads = next;
    // `<` and `>` only occur inside JSON strings, so escaping them keeps `-->` out of the comment.
    commentsState = next.length
        ? JSON.stringify(next, null, 2).replace(/[<>]/g, (ch) => (ch === '<' ? '\\u003c' : '\\u003e'))
        : '';
}

function documentText(text = markdown) {
    if (
        originalSource &&
        text === originalSource.body &&
        frontmatter === originalSource.frontmatter &&
        commentsState === originalSource.comments
    )
        return originalSource.text;
    const block = commentsState ? `${text.endsWith('\n') ? '' : '\n'}\n<!-- su-comments\n${commentsState}\n-->\n` : '';
    return withEol(`${frontmatter}${text}${block}`);
}

// Stable ids let shared copies merge their threads and comments back (see share/merge.ts).
const newId = () =>
    host.connection?.() ? `${host.connection().participant}:${crypto.randomUUID()}` : crypto.randomUUID().slice(0, 8);
const authorName = (name) => (typeof name === 'string' && name.trim()) || 'Anonymous';
const savedAuthor = () => {
    try {
        return localStorage.getItem(AUTHOR_KEY) ?? '';
    } catch {
        return '';
    }
};

function avatarHtml(name) {
    const full = authorName(name);
    const words = full.split(/\s+/);
    const initials = [...new Set([words[0], words.at(-1)])]
        .map((w) => [...w][0])
        .join('')
        .toUpperCase();
    let hue = 0;
    for (const ch of full) hue = (hue * 31 + ch.codePointAt(0)) % 360;
    return `<span class="cm-avatar" style="--hue:${hue}" aria-hidden="true">${escHTML(initials)}</span>`;
}

function timeAgo(date) {
    const ms = date - Date.now();
    for (const [unit, size] of [
        ['year', 31536e6],
        ['month', 2592e6],
        ['week', 6048e5],
        ['day', 864e5],
        ['hour', 36e5],
        ['minute', 6e4],
    ]) {
        if (Math.abs(ms) >= size) return relativeTime.format(Math.round(ms / size), unit);
    }
    return 'just now';
}

// Flattened preview text with the text node that starts at each offset.
function textIndex(root = els.previewArticle) {
    const nodes = [],
        starts = new Map();
    let text = '';
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode: (node) =>
            node.parentElement.closest('.su-anchor, .su-block-editor, .katex-mathml, style, script')
                ? NodeFilter.FILTER_REJECT
                : NodeFilter.FILTER_ACCEPT,
    });
    for (let node; (node = walker.nextNode());) {
        starts.set(node, text.length);
        nodes.push(node);
        text += node.data;
    }
    return { text, nodes, starts };
}

function textOffset(index, node, offset) {
    if (index.starts.has(node)) return index.starts.get(node) + offset;
    // An element boundary (or skipped text): the next indexed text node starts there.
    const point = document.createRange();
    point.setStart(node, offset);
    const next = index.nodes.find((n) => point.comparePoint(n, 0) >= 0);
    return next ? index.starts.get(next) : index.text.length;
}

function textPoint(index, pos, end = false) {
    const node =
        index.nodes.findLast((n) => (end ? index.starts.get(n) < pos : index.starts.get(n) <= pos)) ?? index.nodes[0];
    return [node, pos - index.starts.get(node)];
}

const sharedLength = (a, b, fromEnd = false) => {
    let n = 0;
    while (n < a.length && n < b.length && (fromEnd ? a[a.length - 1 - n] === b[b.length - 1 - n] : a[n] === b[n])) n++;
    return n;
};

// ponytail: exact quote match only; any edit inside the quoted text detaches the
// thread (shown struck through). Add fuzzy matching if detaching becomes common.
function locate(index, thread) {
    const { text } = index,
        { quote, prefix = '', suffix = '' } = thread;
    let best = -1,
        bestScore = -1;
    for (let i = text.indexOf(quote); i >= 0; i = text.indexOf(quote, i + 1)) {
        const end = i + quote.length;
        const score =
            sharedLength(text.slice(Math.max(0, i - COMMENT_CONTEXT), i), prefix, true) +
            sharedLength(text.slice(end, end + COMMENT_CONTEXT), suffix);
        if (score > bestScore) [best, bestScore] = [i, score];
    }
    if (best < 0) return null;
    const range = document.createRange();
    range.setStart(...textPoint(index, best));
    range.setEnd(...textPoint(index, best + quote.length, true));
    return range;
}

const allThreads = () => (draft ? [...threads, draft] : threads);
const railHidden = () => document.body.classList.contains('su-rail-hidden');
const threadCard = (id) => els.commentsRail.querySelector(`.cm-card[data-id="${CSS.escape(id)}"]`);

function anchorThreads() {
    anchors.clear();
    if (allThreads().length && renderedMarkdown.trim()) {
        const index = textIndex();
        for (const t of allThreads()) anchors.set(t.id, locate(index, t) ?? threadHooks.fallbackAnchor?.(t) ?? null);
    }
    updateHighlights();
}

function updateHighlights() {
    if (!highlights) return;
    for (const h of Object.values(highlights)) h.clear();
    if (railHidden()) return;
    for (const t of allThreads()) {
        const range = anchors.get(t.id);
        if (range && !t.resolved) highlights[t.id === activeThread ? 'su-comment-active' : 'su-comment'].add(range);
    }
}

function commentableRange() {
    const sel = window.getSelection();
    if (viewMode !== 'preview' || blockEditor || !sel?.rangeCount || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    return els.previewArticle.contains(range.commonAncestorContainer) && range.toString().trim() ? range : null;
}

function startDraft() {
    if (!connectionReviewEditable()) return;
    const range = commentableRange();
    if (!range || !previewInSync()) return;
    const index = textIndex();
    let start = textOffset(index, range.startContainer, range.startOffset);
    let end = textOffset(index, range.endContainer, range.endOffset);
    while (start < end && /\s/.test(index.text[start])) start++;
    while (end > start && /\s/.test(index.text[end - 1])) end--;
    if (end <= start) return;
    if (end - start > COMMENT_QUOTE_MAX) {
        toast('Select a shorter passage to comment on');
        return;
    }
    window.getSelection().removeAllRanges();
    hideFormatBar();
    draft = {
        id: 'draft',
        quote: index.text.slice(start, end),
        prefix: index.text.slice(Math.max(0, start - COMMENT_CONTEXT), start),
        suffix: index.text.slice(end, end + COMMENT_CONTEXT),
        comments: [],
    };
    activeThread = draft.id;
    if (railMode === 'hidden') setRailMode(savedRailMode());
    anchorThreads();
    renderRail();
    const card = threadCard(draft.id);
    card?.querySelector('textarea').focus({ preventScroll: true });
    if (RAIL_NARROW.matches) card?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function discardDraft() {
    draft = null;
    if (activeThread === 'draft') activeThread = null;
    anchorThreads();
    renderRail();
}

const commentHtml = (c, i) => {
    const date = new Date(c.at);
    const dated = Number.isFinite(date.getTime());
    return `<div class="cm-comment" data-index="${i}">
<div class="cm-meta">${avatarHtml(c.author)}<span class="cm-name">${escHTML(authorName(c.author))}</span>${threadHooks.isNew?.(c) ? '<span class="cm-tag cm-new">New</span>' : ''}${dated ? `<time class="cm-time" datetime="${date.toISOString()}" title="${escAttr(date.toLocaleString())}">${timeAgo(date)}${c.edited ? ' · edited' : ''}</time>` : ''}<span class="cm-actions"><button type="button" data-act="edit" ${connectionReviewEditable() && connectionOwns(c.id) ? '' : 'disabled'}>Edit</button>${i || host.connection?.() ? `<button type="button" data-act="delete" ${connectionCanDelete(c.id) ? '' : 'disabled'}>Delete</button>` : ''}</span></div>
<div class="cm-body preview-article"></div>
</div>`;
};

const composerHtml = (label, text = '') =>
    !connectionReviewEditable()
        ? ''
        : `<form class="cm-composer">
<textarea rows="1" placeholder="${label === 'Reply' ? 'Reply…' : 'Comment… Markdown works'}" aria-label="${label}">${escHTML(text)}</textarea>
<div class="cm-foot">${avatarHtml(savedAuthor())}<input class="cm-author" value="${escAttr(savedAuthor())}" placeholder="Your name" aria-label="Your name" maxlength="60" autocomplete="nickname"><button type="button" class="btn btn-sm" data-act="cancel">Cancel</button><button type="submit" class="btn btn-primary btn-sm">${label}</button></div>
</form>`;

// Comments use the document pipeline (Mermaid, models, maps, math, alerts) through its
// static export output, which renders once per body and rehydrates on every rebuild.
// ponytail: unbounded cache keyed by comment text; fine for a review session.
const renderedComments = new Map(); // comment Markdown -> HTML, or a Promise while rendering
function fillCommentBody(body, md) {
    const cached = renderedComments.get(md);
    if (typeof cached === 'string') {
        body.innerHTML = cached;
        initDiagrams(body);
        initMermaids(body);
    } else {
        body.innerHTML = safeRenderedHtml(marked.parse(md, { renderer: commentRenderer }));
        for (const code of body.querySelectorAll('pre code')) {
            try {
                hljs.highlightElement(code);
            } catch {}
        }
        const pending =
            cached ??
            render(md, true, true).then((html) => {
                renderedComments.set(md, html);
                return html;
            });
        renderedComments.set(md, pending);
        pending.then(
            () => {
                if (body.isConnected) fillCommentBody(body, md);
            },
            () => renderedComments.delete(md),
        );
    }
    for (const a of body.querySelectorAll('a[href]')) {
        if (!/^(?:https?:|mailto:|#)/i.test(a.getAttribute('href'))) a.removeAttribute('href');
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
    }
}

function buildCard(t) {
    const card = document.createElement('section');
    const isDraft = t === draft,
        anchored = !!anchors.get(t.id);
    card.className = `cm-card${isDraft ? ' draft' : ''}${t.resolved ? ' resolved' : ''}${anchored ? '' : ' orphan'}`;
    card.dataset.id = t.id;
    card.setAttribute('aria-label', `Comments on “${t.quote.slice(0, 80)}”`);
    const actions = isDraft
        ? ''
        : `${t.resolved ? '<span class="cm-tag">Resolved</span>' : ''}
<button type="button" class="icon-btn" data-act="resolve" ${connectionReviewEditable() ? '' : 'disabled'} title="${t.resolved ? 'Reopen' : 'Resolve'}" aria-label="${t.resolved ? 'Reopen thread' : 'Resolve thread'}">${t.resolved ? REOPEN_SVG : RESOLVE_SVG}</button>
<button type="button" class="icon-btn cm-widen" data-act="widen" title="Widen or narrow comments" aria-label="Widen or narrow comments">${WIDEN_SVG}</button>
<button type="button" class="icon-btn" data-act="delete-thread" ${connectionCanDeleteThread(t) ? '' : 'disabled'} title="Delete thread" aria-label="Delete thread">${TRASH_SVG}</button>`;
    const authors = [...new Set(t.comments.map((c) => authorName(c.author)))];
    const summary = `<span class="cm-summary" aria-hidden="true">${authors.slice(0, 3).map(avatarHtml).join('')}${t.comments.length > 1 ? `<span class="cm-count">${t.comments.length}</span>` : ''}</span>`;
    const note = isDraft ? '' : threadHooks.note?.(t);
    card.innerHTML = `<div class="cm-head"><button type="button" class="cm-quote" data-act="toggle" title="${anchored ? 'Collapse or expand' : 'The commented text was changed or removed'}">${escHTML(t.quote)}</button>${summary}${actions}</div>
${note ? `<div class="cm-note">${escHTML(note)}</div>` : ''}
${t.comments.map(commentHtml).join('')}
${composerHtml(isDraft ? 'Comment' : 'Reply')}`;
    for (const [i, body] of card.querySelectorAll('.cm-body').entries()) fillCommentBody(body, t.comments[i].body);
    syncCard(card, t);
    return card;
}

function syncCard(card, t = allThreads().find((x) => x.id === card.dataset.id)) {
    const collapsed = !!t && isCollapsed(t);
    card.classList.toggle('active', card.dataset.id === activeThread);
    card.classList.toggle('collapsed', collapsed);
    card.querySelector('.cm-quote').setAttribute('aria-expanded', String(!collapsed));
}

const fitTextarea = (ta) => {
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight + 2}px`;
};

function renderRail() {
    const all = allThreads();
    document.body.classList.toggle('su-has-comments', all.length > 0 && !!markdown.trim());
    const open = threads.filter((t) => !t.resolved).length;
    els.commentsBtn.hidden = !threads.length;
    els.commentsCount.textContent = open || '';
    const next = RAIL_MODES[(RAIL_MODES.indexOf(railMode) + 1) % RAIL_MODES.length];
    els.commentsBtn.dataset.mode = railMode;
    els.commentsBtn.title = `Comments ${railMode} (${open} open). Click to ${RAIL_MODE_VERBS[next]}.`;
    els.commentsBtn.setAttribute('aria-label', els.commentsBtn.title);
    // Unsent replies survive rebuilds triggered elsewhere.
    const pending = [...els.commentsRail.querySelectorAll('.cm-composer:not([data-edit]) textarea')]
        .filter((ta) => ta.value)
        .map((ta) => [ta.closest('.cm-card').dataset.id, ta.value]);
    for (const fig of els.commentsRail.querySelectorAll('.su-diagram, .su-mermaid')) fig.__suDispose?.();
    els.commentsRail.replaceChildren(els.railResizer, ...all.map(buildCard));
    for (const [id, value] of pending) {
        const ta = threadCard(id)?.querySelector('.cm-composer textarea');
        if (ta) ta.value = value;
    }
    railObserver.disconnect();
    railObserver.observe(els.previewArticle);
    for (const card of els.commentsRail.querySelectorAll('.cm-card')) railObserver.observe(card);
    for (const ta of els.commentsRail.querySelectorAll('textarea')) if (ta.value) fitTextarea(ta);
    layoutRail();
}

// Cards sit beside their highlighted text. The active card stays level with its
// text and the others move out of its way; detached threads go last.
function layoutRail() {
    const cards = [...els.commentsRail.querySelectorAll('.cm-card')];
    if (RAIL_NARROW.matches || !cards.length || railHidden()) {
        for (const card of cards) card.style.top = '';
        els.commentsRail.style.minHeight = '';
        return;
    }
    const base = els.commentsRail.getBoundingClientRect().top;
    const items = cards
        .map((card) => {
            const rect = anchors.get(card.dataset.id)?.getClientRects()[0];
            return { card, y: rect ? rect.top - base : Infinity, h: card.offsetHeight };
        })
        .sort((a, b) => a.y - b.y);
    const pos = items.map((item) => (Number.isFinite(item.y) ? item.y : 0));
    const active = items.findIndex((item) => item.card.dataset.id === activeThread);
    for (let i = active - 1; i >= 0; i--) pos[i] = Math.min(pos[i], pos[i + 1] - items[i].h - 10);
    let floor = 0;
    for (const [i, item] of items.entries()) {
        pos[i] = Math.max(pos[i], floor);
        item.card.style.top = `${pos[i]}px`;
        floor = pos[i] + item.h + 10;
    }
    els.commentsRail.style.minHeight = `${floor}px`;
}
let railFrame = 0;
const railObserver = new ResizeObserver(() => {
    cancelAnimationFrame(railFrame);
    railFrame = requestAnimationFrame(layoutRail);
});

function activateThread(id) {
    const emptyDraft = draft && id !== draft.id && !threadCard(draft.id)?.querySelector('textarea').value.trim();
    activeThread = id;
    collapsedOverrides.delete(id);
    if (emptyDraft) {
        discardDraft();
        return;
    }
    for (const card of els.commentsRail.querySelectorAll('.cm-card')) syncCard(card);
    updateHighlights();
    layoutRail();
}

function commentsChanged() {
    setThreads(threads);
    anchorThreads();
    renderRail();
    persistSoon();
}

function changeThreads(change, message) {
    const before = structuredClone(threads);
    change();
    commentsChanged();
    const after = structuredClone(threads),
        documentId = host.currentId?.(),
        connected = !!host.connection?.();
    if (message)
        toast(message, {
            label: 'Undo',
            run: () => {
                if (connected)
                    void (documentId === host.currentId?.() ? flush() : Promise.resolve())
                        .then(() => host.undoReview?.(before, after, documentId))
                        .catch(() =>
                            toast(
                                'Could not undo this review change. Your current copy is retained. Try again while the connection is active.',
                            ),
                        );
                else if (documentId === host.currentId?.()) {
                    threads = before;
                    commentsChanged();
                } else toast('Open the original document before undoing this review action.');
            },
        });
}

function setRailWidth(px) {
    const width = Math.round(Math.min(Math.max(px, 240), window.innerWidth * 0.75));
    document.documentElement.style.setProperty('--su-rail-w', `${width}px`);
    return width;
}
try {
    const width = Number(localStorage.getItem(RAIL_WIDTH_KEY));
    if (width) setRailWidth(width);
} catch {}

function toggleRailWide() {
    document.body.classList.toggle('su-rail-wide');
    layoutRail();
}

els.railResizer.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    els.railResizer.setPointerCapture(e.pointerId);
    const startX = e.clientX,
        startWidth = els.commentsRail.offsetWidth;
    document.body.classList.remove('su-rail-wide');
    els.railResizer.onpointermove = (ev) => {
        const width = setRailWidth(startWidth + startX - ev.clientX);
        try {
            localStorage.setItem(RAIL_WIDTH_KEY, String(width));
        } catch {}
    };
});
els.railResizer.addEventListener('pointerup', () => {
    els.railResizer.onpointermove = null;
});
els.railResizer.addEventListener('dblclick', toggleRailWide);

// Hidden is a momentary choice; only expanded/collapsed are remembered.
const savedRailMode = () => {
    try {
        return localStorage.getItem(RAIL_MODE_KEY) === 'collapsed' ? 'collapsed' : 'expanded';
    } catch {
        return 'expanded';
    }
};
function setRailMode(mode) {
    railMode = mode;
    collapsedOverrides.clear();
    document.body.classList.toggle('su-rail-hidden', mode === 'hidden');
    if (mode !== 'hidden')
        try {
            localStorage.setItem(RAIL_MODE_KEY, mode);
        } catch {}
}
railMode = savedRailMode();

els.commentsBtn.addEventListener('click', () => {
    setRailMode(RAIL_MODES[(RAIL_MODES.indexOf(railMode) + 1) % RAIL_MODES.length]);
    renderRail();
    updateHighlights();
});

// Clicking highlighted text opens its thread; the shortest match wins when threads overlap.
els.previewArticle.addEventListener('click', (e) => {
    if (
        !allThreads().length ||
        railHidden() ||
        !window.getSelection()?.isCollapsed ||
        e.target.closest('a, input, button')
    )
        return;
    const caret = document.caretPositionFromPoint?.(e.clientX, e.clientY);
    const range = caret ? null : document.caretRangeFromPoint?.(e.clientX, e.clientY);
    const [node, offset] = caret ? [caret.offsetNode, caret.offset] : [range?.startContainer, range?.startOffset];
    let hit = null,
        hitLength = Infinity;
    for (const t of threads) {
        const r = anchors.get(t.id);
        if (t.resolved || !r || !node || !r.isPointInRange(node, offset)) continue;
        const length = r.toString().length;
        if (length < hitLength) [hit, hitLength] = [t.id, length];
    }
    if (hit === activeThread) return;
    activateThread(hit);
    if (hit && RAIL_NARROW.matches) threadCard(hit)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
});

els.commentsRail.addEventListener('click', (e) => {
    const card = e.target.closest('.cm-card');
    if (!card) return;
    const id = card.dataset.id;
    const thread = threads.find((t) => t.id === id);
    const act = e.target.closest('[data-act]')?.dataset.act;
    const wasCollapsed = card.classList.contains('collapsed');
    if (id !== activeThread && act !== 'cancel') activateThread(id);
    if (!card.isConnected) return; // Activating discarded an empty draft and rebuilt the rail.
    const comment = e.target.closest('.cm-comment');
    const index = Number(comment?.dataset.index);
    if (!act && card.classList.contains('collapsed')) {
        collapsedOverrides.delete(id);
        syncCard(card);
    }
    if (act === 'toggle') {
        if (id !== 'draft') {
            collapsedOverrides.set(id, !wasCollapsed);
            syncCard(card);
        }
        if (!card.classList.contains('collapsed'))
            anchors.get(id)?.startContainer.parentElement.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    } else if (act === 'widen') toggleRailWide();
    else if (act === 'resolve') {
        changeThreads(
            () => {
                if (thread.resolved) delete thread.resolved;
                else thread.resolved = true;
            },
            thread.resolved ? null : 'Thread resolved',
        );
        if (thread.resolved) activateThread(null);
    } else if (act === 'delete-thread')
        changeThreads(() => threads.splice(threads.indexOf(thread), 1), 'Thread deleted');
    else if (act === 'delete') changeThreads(() => thread.comments.splice(index, 1), 'Comment deleted');
    else if (act === 'edit') {
        const tpl = document.createElement('template');
        tpl.innerHTML = composerHtml('Save', thread.comments[index].body);
        const form = tpl.content.firstElementChild;
        form.dataset.edit = String(index);
        comment.querySelector('.cm-body').replaceWith(form);
        const ta = form.querySelector('textarea');
        fitTextarea(ta);
        ta.focus();
    } else if (act === 'cancel') {
        const form = e.target.closest('form');
        if (id === 'draft') discardDraft();
        else if (form.dataset.edit) renderRail();
        else {
            form.querySelector('textarea').value = '';
            e.target.blur();
        }
    }
});

els.commentsRail.addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.target,
        ta = form.querySelector('textarea');
    const body = ta.value.trim();
    if (!body) {
        ta.focus();
        return;
    }
    const author = form.querySelector('.cm-author').value.trim();
    try {
        if (author) localStorage.setItem(AUTHOR_KEY, author);
    } catch {}
    const at = new Date().toISOString();
    const id = form.closest('.cm-card').dataset.id;
    const thread = threads.find((t) => t.id === id);
    ta.value = '';
    if (form.dataset.edit) {
        Object.assign(thread.comments[Number(form.dataset.edit)], { body, edited: at });
    } else if (id === 'draft') {
        const { quote, prefix, suffix } = draft;
        const created = {
            id: newId(),
            quote,
            prefix,
            suffix,
            comments: [{ id: newId(), author: authorName(author), at, body }],
        };
        // Keep threads in document order, so the stored block reads top to bottom.
        const range = anchors.get('draft');
        const next = range
            ? threads.findIndex((t) => anchors.get(t.id)?.compareBoundaryPoints(Range.START_TO_START, range) > 0)
            : -1;
        threads.splice(next < 0 ? threads.length : next, 0, created);
        draft = null;
        activeThread = created.id;
    } else {
        thread.comments.push({ id: newId(), author: authorName(author), at, body });
    }
    commentsChanged();
});

els.commentsRail.addEventListener('input', (e) => {
    if (e.target.matches('textarea')) fitTextarea(e.target);
    else if (e.target.matches('.cm-author')) e.target.previousElementSibling.outerHTML = avatarHtml(e.target.value);
});

els.commentsRail.addEventListener('keydown', (e) => {
    const form = e.target.closest?.('.cm-composer');
    if (!form) return;
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        form.requestSubmit();
    } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        form.querySelector('[data-act="cancel"]').click();
    }
});

// Clicking the empty space below the last block starts a new block at the end.
els.previewScroll.addEventListener('click', (e) => {
    if (e.target !== els.previewScroll && e.target !== els.previewArticle) return;
    const last = els.previewArticle.lastElementChild;
    if (!markdown.trim() || viewMode !== 'preview' || !last || e.clientY < last.getBoundingClientRect().bottom) return;
    if (previewInSync()) openBlockEditor(null, true);
});

// ---- Inline block editor ----
function createTextareaEditor(parent, text) {
    const ta = document.createElement('textarea');
    ta.className = 'editor-fallback';
    ta.spellcheck = false;
    ta.setAttribute('aria-label', 'Edit Markdown block');
    ta.value = text;
    const fit = () => {
        ta.style.height = 'auto';
        ta.style.height = `${ta.scrollHeight}px`;
    };
    ta.addEventListener('input', fit);
    parent.append(ta);
    requestAnimationFrame(fit);
    return {
        getText: () => ta.value,
        focus: () => {
            ta.focus();
            ta.setSelectionRange(ta.value.length, ta.value.length);
        },
        destroy: () => {},
    };
}

// Insert mode places new text after `target` (or at the end of the document).
// List items prefill a sibling marker; other blocks start empty.
function openBlockEditor(target, insert = false) {
    if (!connectionEditable()) return;
    tableEditor.cancel();
    commitBlockEditor();
    closeBlockMenu();
    hideHandle();
    let start,
        end,
        text = '',
        tail = '';
    if (insert) {
        start = end = target ? Number(target.dataset.end) : markdown.length;
        const marker = target?.matches('li') && markdown.slice(...blockRange(target)).match(LIST_ITEM_RE);
        if (marker) text = `${marker[1].replace(/\d+/, (n) => Number(n) + 1)}${marker[2] ? '[ ] ' : ''}`;
    } else {
        [start, end] = blockRange(target);
        const raw = markdown.slice(start, end);
        text = raw.replace(/\n+$/, '');
        tail = raw.slice(text.length);
    }
    const wrap = document.createElement('div');
    wrap.className = 'su-block-editor';
    if (target) target.after(wrap);
    else els.previewArticle.append(wrap);
    if (target && !insert) target.hidden = true;
    const editor = window.__suCreateBlockEditor?.(wrap, text) ?? createTextareaEditor(wrap, text);
    blockEditor = { wrap, target, insert, start, end, text, tail, editor, listItem: !!target?.matches('li') };
    wrap.addEventListener(
        'keydown',
        (e) => {
            if (e.key !== 'Escape' && !(e.key === 'Enter' && (e.metaKey || e.ctrlKey))) return;
            e.preventDefault();
            e.stopPropagation();
            commitBlockEditor();
        },
        true,
    );
    wrap.addEventListener('focusout', (e) => {
        if (!wrap.contains(e.relatedTarget)) commitBlockEditor();
    });
    wrap.scrollIntoView({ block: 'nearest' });
    editor.focus();
}

// Separates inserted text from its neighbours: list items join the list, other
// blocks get blank lines on both sides.
function insertionText(pos, value, listItem) {
    const before = markdown.slice(0, pos),
        after = markdown.slice(pos);
    if (listItem) return before.endsWith('\n') ? `${value}\n` : `\n${value}`;
    const lead = !before || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
    const trail = !after || after.startsWith('\n') ? '\n' : '\n\n';
    return `${lead}${value}${trail}`;
}

function commitBlockEditor() {
    if (connectionDraftBlocked) return;
    tableEditor.flush();
    const ed = blockEditor;
    if (!ed) return;
    blockEditor = null;
    const value = ed.editor.getText();
    ed.editor.destroy();
    ed.wrap.remove();
    if (ed.target) ed.target.hidden = false;
    // Unchanged or emptied blocks are no-ops; Delete in the menu removes a block.
    if (!value.trim() || value === ed.text || markdown !== renderedMarkdown) return;
    if (ed.insert) editSource(ed.start, ed.start, insertionText(ed.start, value, ed.listItem), ed.target);
    else editSource(ed.start, ed.end, `${value}${ed.tail}`, ed.target);
}

els.optHideDone.addEventListener('change', () => {
    els.previewArticle.classList.toggle('su-hide-done', els.optHideDone.checked);
    hideHandle();
});

// ---- Find in document ----
let searchHits = [];
let currentHit = -1;
function clearSearch() {
    for (const mark of searchHits) {
        const parent = mark.parentNode;
        if (!parent) continue;
        parent.replaceChild(document.createTextNode(mark.textContent), mark);
        parent.normalize();
    }
    searchHits = [];
    currentHit = -1;
    updateSearchCount();
    // Rewrapping text nodes collapses the comment ranges inside them.
    anchorThreads();
}
function updateSearchCount() {
    els.findCount.textContent = searchHits.length ? `${currentHit + 1}/${searchHits.length}` : '0/0';
}
function selectHit(index) {
    if (!searchHits.length) {
        updateSearchCount();
        return;
    }
    if (currentHit >= 0 && searchHits[currentHit]) searchHits[currentHit].classList.remove('current');
    currentHit = (index + searchHits.length) % searchHits.length;
    const hit = searchHits[currentHit];
    hit.classList.add('current');
    hit.scrollIntoView({ block: 'center', inline: 'nearest' });
    updateSearchCount();
}
function runSearch(query) {
    clearSearch();
    query = String(query || '').trim();
    if (!query) return;
    const needle = query.toLowerCase();
    const walker = document.createTreeWalker(els.previewArticle, NodeFilter.SHOW_TEXT, {
        acceptNode: (node) => {
            if (!node.nodeValue || node.nodeValue.toLowerCase().indexOf(needle) < 0) return NodeFilter.FILTER_REJECT;
            const parent = node.parentElement;
            if (!parent || parent.closest('script,style,svg,mark.find-hit,.katex,.su-mermaid,.su-diagram,.su-anchor'))
                return NodeFilter.FILTER_REJECT;
            return NodeFilter.FILTER_ACCEPT;
        },
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
        const text = node.nodeValue;
        const lower = text.toLowerCase();
        const frag = document.createDocumentFragment();
        let start = 0,
            index;
        while ((index = lower.indexOf(needle, start)) >= 0) {
            if (index > start) frag.appendChild(document.createTextNode(text.slice(start, index)));
            const mark = document.createElement('mark');
            mark.className = 'find-hit';
            mark.textContent = text.slice(index, index + query.length);
            searchHits.push(mark);
            frag.appendChild(mark);
            start = index + query.length;
        }
        if (start < text.length) frag.appendChild(document.createTextNode(text.slice(start)));
        node.parentNode.replaceChild(frag, node);
    }
    anchorThreads();
    selectHit(0);
}
function openFind() {
    if (viewMode !== 'preview') setViewMode('preview');
    if (!markdown.trim()) return;
    els.findBar.hidden = false;
    els.findInput.focus();
    els.findInput.select();
    if (els.findInput.value) runSearch(els.findInput.value);
}
function closeFind() {
    els.findBar.hidden = true;
    clearSearch();
}
els.findBtn.addEventListener('click', () => (els.findBar.hidden ? openFind() : closeFind()));
els.findClose.addEventListener('click', closeFind);
els.findPrev.addEventListener('click', () => selectHit(currentHit - 1));
els.findNext.addEventListener('click', () => selectHit(currentHit + 1));
els.findInput.addEventListener('input', () => runSearch(els.findInput.value));
els.findInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
        e.preventDefault();
        selectHit(currentHit + (e.shiftKey ? -1 : 1));
    } else if (e.key === 'Escape') {
        e.preventDefault();
        closeFind();
        els.previewScroll.focus?.();
    }
});

// ---- Popover tether (native popover + commandfor), with fallback ----
const hidePopoverEl = (el) => {
    if (typeof el.hidePopover === 'function') {
        if (el.matches(':popover-open')) el.hidePopover();
    } else el.hidden = true;
};
const positionPopover = (popover, invoker) => {
    if (typeof popover.showPopover !== 'function') return;
    const r = invoker.getBoundingClientRect();
    popover.style.position = 'fixed';
    popover.style.top = `${Math.round(r.bottom + 6)}px`;
    popover.style.left = 'auto';
    popover.style.right = `${Math.round(window.innerWidth - r.right)}px`;
    popover.style.bottom = 'auto';
};
const wireTether = (invoker, popover) => {
    invoker.addEventListener('click', () => positionPopover(popover, invoker));
    popover.addEventListener('beforetoggle', (e) => {
        if (e.newState === 'open') positionPopover(popover, invoker);
    });
};
wireTether(els.optionsBtn, els.optionsPopover);
wireTether(els.shareBtn, els.shareMenu);

if (!('popover' in HTMLElement.prototype) || !('commandForElement' in HTMLButtonElement.prototype)) {
    const pops = document.querySelectorAll('[popover]');
    for (const p of pops) {
        p.hidden = true;
        p.style.position = 'absolute';
        p.style.top = 'calc(100% + 6px)';
        p.style.right = '0';
    }
    const setState = (p, open) => {
        if (p.hidden === !open) return;
        p.hidden = !open;
        p.dispatchEvent(Object.assign(new Event('toggle'), { newState: open ? 'open' : 'closed' }));
    };
    const closeAll = () => {
        for (const p of pops) setState(p, false);
        for (const i of document.querySelectorAll('[commandfor]')) i.setAttribute('aria-expanded', 'false');
    };
    for (const inv of document.querySelectorAll('[commandfor]')) {
        const t = document.getElementById(inv.getAttribute('commandfor'));
        if (!t) continue;
        inv.addEventListener('click', (e) => {
            if (inv.disabled) return;
            e.stopPropagation();
            const opening = t.hidden;
            closeAll();
            if (opening) {
                setState(t, true);
                inv.setAttribute('aria-expanded', 'true');
            }
        });
    }
    document.addEventListener('click', (e) => {
        for (const p of pops) if (!p.hidden && !p.contains(e.target)) closeAll();
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeAll();
    });
}

const READING_WIDTH_MIN = 320;
const READING_WIDTH_MAX = 2400;
const READING_WIDTH_KEY = 'su-md-reading-width';
let customReadingWidth = 800;

function normalizeReadingWidth(value) {
    if (value === 'full') return 'full';
    const width = Number(value);
    return Number.isInteger(width) && width >= READING_WIDTH_MIN && width <= READING_WIDTH_MAX ? width : 800;
}

function readReadingWidth() {
    return els.optReadingWidth.value === 'custom'
        ? customReadingWidth
        : normalizeReadingWidth(els.optReadingWidth.value);
}

function applyReadingWidth(remember = false) {
    const width = readReadingWidth();
    document.documentElement.style.setProperty('--su-reading-width', width === 'full' ? 'none' : `${width}px`);
    document.documentElement.style.setProperty('--su-reading-track', width === 'full' ? '1fr' : `${width}px`);
    if (remember)
        try {
            localStorage.setItem(READING_WIDTH_KEY, JSON.stringify({ width, customWidth: customReadingWidth }));
        } catch {}
}

function restoreReadingWidth() {
    customReadingWidth = normalizeReadingWidth(els.optReadingCustom.value);
    let width = readReadingWidth();
    try {
        const raw = localStorage.getItem(READING_WIDTH_KEY);
        if (raw !== null) {
            const saved = JSON.parse(raw);
            width = normalizeReadingWidth(saved?.width);
            const custom = normalizeReadingWidth(saved?.customWidth);
            customReadingWidth = typeof custom === 'number' ? custom : 800;
        }
    } catch {}
    const value = String(width);
    els.optReadingWidth.value = [...els.optReadingWidth.options].some((option) => option.value === value)
        ? value
        : 'custom';
    if (els.optReadingWidth.value === 'custom') customReadingWidth = width;
    els.optReadingCustom.value = String(customReadingWidth);
    els.optReadingCustomWrap.hidden = els.optReadingWidth.value !== 'custom';
    applyReadingWidth();
}

els.optReadingWidth.addEventListener('change', () => {
    els.optReadingCustomWrap.hidden = els.optReadingWidth.value !== 'custom';
    applyReadingWidth(true);
    if (!els.optReadingCustomWrap.hidden) els.optReadingCustom.focus();
});
els.optReadingCustom.addEventListener('input', () => {
    const width = Number(els.optReadingCustom.value);
    if (
        els.optReadingCustom.value.trim() &&
        Number.isInteger(width) &&
        width >= READING_WIDTH_MIN &&
        width <= READING_WIDTH_MAX
    ) {
        customReadingWidth = width;
        applyReadingWidth(true);
    }
});
els.optReadingCustom.addEventListener('change', () => {
    els.optReadingCustom.value = String(customReadingWidth);
});
// Apply before rendering, then again after native form restoration or a bfcache return.
restoreReadingWidth();
window.addEventListener('pageshow', restoreReadingWidth);

// ---- Shared reading layout ----
// Incoming documents keep their width without changing the saved browser preference.
let documentReadingWidth;
let preferredReadingLayout = { width: 800, customWidth: 800 };
function restorePreferredReadingLayout() {
    try {
        const saved = JSON.parse(localStorage.getItem(READING_WIDTH_KEY));
        if (validWidth(saved?.width))
            preferredReadingLayout = {
                width: saved.width,
                customWidth:
                    typeof saved.customWidth === 'number' && validWidth(saved.customWidth) ? saved.customWidth : 800,
            };
    } catch {}
}
restorePreferredReadingLayout();
export const defaultReadingWidth = () => preferredReadingLayout.width;
export function setDocumentReadingWidth(width) {
    if (documentReadingWidth === undefined && !validWidth(width))
        preferredReadingLayout = { width: readReadingWidth(), customWidth: customReadingWidth };
    documentReadingWidth = validWidth(width) ? width : undefined;
    const effective = documentReadingWidth ?? preferredReadingLayout.width;
    const value = String(effective);
    els.optReadingWidth.value = [...els.optReadingWidth.options].some((option) => option.value === value)
        ? value
        : 'custom';
    customReadingWidth = els.optReadingWidth.value === 'custom' ? effective : preferredReadingLayout.customWidth;
    els.optReadingCustom.value = String(customReadingWidth);
    els.optReadingCustomWrap.hidden = els.optReadingWidth.value !== 'custom';
    applyReadingWidth();
}
const rememberReadingLayout = () => {
    if (els.optReadingWidth.value === 'custom' && !validWidth(Number(els.optReadingCustom.value))) return;
    preferredReadingLayout = { width: readReadingWidth(), customWidth: customReadingWidth };
    if (documentReadingWidth !== undefined) {
        documentReadingWidth = readReadingWidth();
        host.readingWidthChanged?.(documentReadingWidth)?.catch(() =>
            toast('Could not save the document reading width'),
        );
    }
};
els.optReadingWidth.addEventListener('change', rememberReadingLayout);
els.optReadingCustom.addEventListener('input', rememberReadingLayout);
window.addEventListener('pageshow', () => {
    // Firefox can restore a shared document's form values before the host opens it.
    // Only saved preferences or explicit user input can change the preferred layout.
    restorePreferredReadingLayout();
    if (documentReadingWidth !== undefined) setDocumentReadingWidth(documentReadingWidth);
});

// ---- File open / drop / paste / URL ----
async function stlFileToAscii(buffer) {
    const view = new DataView(buffer);
    // Binary headers can start with "solid" too. The count and record size
    // distinguish those files from ASCII without decoding the binary payload.
    const count = buffer.byteLength >= 84 ? view.getUint32(80, true) : 0;
    if (buffer.byteLength >= 84 && 84 + count * 50 === buffer.byteLength) {
        if (!count) throw new Error('The STL file has no triangular facets.');
        const facets = ['solid model\n'];
        let deadline = performance.now() + 50;
        for (let i = 0; i < count; i++) {
            const values = [];
            for (let j = 0; j < 12; j++) {
                const value = view.getFloat32(84 + i * 50 + j * 4, true);
                if (!Number.isFinite(value)) throw new Error('The STL file contains a non-finite normal or vertex.');
                values.push(value);
            }
            facets.push(
                `  facet normal ${values.slice(0, 3).join(' ')}\n    outer loop\n      vertex ${values.slice(3, 6).join(' ')}\n      vertex ${values.slice(6, 9).join(' ')}\n      vertex ${values.slice(9, 12).join(' ')}\n    endloop\n  endfacet\n`,
            );
            if (performance.now() >= deadline) {
                await yieldToMain();
                deadline = performance.now() + 50;
            }
        }
        facets.push('endsolid model');
        return facets.join('');
    }
    const text = new TextDecoder()
        .decode(buffer)
        .replace(/^\uFEFF/, '')
        .trim();
    if (!/^solid\b/i.test(text) || !/\bendsolid\b/i.test(text) || text.includes('\0')) {
        throw new Error('Invalid or truncated STL file.');
    }
    return text;
}

let fileImportGeneration = 0;
let fileImportAbort;
function cancelFileImport() {
    fileImportGeneration++;
    fileImportAbort?.abort();
    fileImportAbort = null;
    $('modelImportStatus').hidden = true;
    els.previewPane.removeAttribute('aria-busy');
}
$('cancelModelImport').addEventListener('click', () => {
    cancelFileImport();
    setExportEnabled(!!markdown.trim());
});
// `handle` (File System Access) enables in-place saves for Markdown files only;
// HTML, STL, and 3MF sources are converted, so saving never overwrites them.
async function handleFile(file, handle = null, input = beginInput()) {
    cancelFileImport();
    await flush();
    if (!input.current()) return;
    const generation = ++fileImportGeneration;
    const abort = new AbortController();
    fileImportAbort = abort;
    const cancel = () => {
        if (generation === fileImportGeneration) cancelFileImport();
    };
    input.signal.addEventListener('abort', cancel, { once: true });
    try {
        const stl = /\.stl$/i.test(file.name);
        if (/\.3mf$/i.test(file.name)) {
            $('modelImportStatus').hidden = false;
            els.previewPane.setAttribute('aria-busy', 'true');
            setExportEnabled(false);
            if (file.size > 128 * 1024 * 1024) throw new Error('3MF archive exceeds 128 MiB.');
            const buffer = await file.arrayBuffer();
            if (generation !== fileImportGeneration || !input.current()) return;
            const result = await runModelJob({ buffer }, abort.signal);
            if (generation !== fileImportGeneration || !input.current()) return;
            Object.defineProperty(result.mesh, '__buffers', {
                value: { positions: result.positions, colors: result.colors },
            });
            meshParseCache = { source: result.source, mesh: result.mesh };
            filename = file.name.replace(/\.3mf$/i, '');
            frontmatter = '';
            setThreads([]);
            loadDocument(`\`\`\`su-mesh\n${result.source}\n\`\`\`\n`);
            setViewMode('preview');
            if (result.mesh.warnings.length) toast(result.mesh.warnings.join(' '));
            return;
        }
        const raw = stl ? await stlFileToAscii(await file.arrayBuffer()) : await file.text();
        if (generation !== fileImportGeneration || !input.current()) return;
        if (stl) {
            filename = file.name.replace(/\.stl$/i, '');
            let fenceLength = 3;
            for (const match of raw.matchAll(/`+/g)) fenceLength = Math.max(fenceLength, match[0].length + 1);
            const fence = '`'.repeat(fenceLength);
            frontmatter = '';
            setThreads([]);
            loadDocument(`${fence}stl\n${raw}\n${fence}\n`);
        } else {
            const source = readFileSource(raw, file.name);
            const editable = !source.embedded && isMarkdownFile(file.name);
            if (host.openFile) {
                await host.openFile(
                    {
                        name: source.name,
                        text: source.text,
                        handle: editable ? handle : null,
                        stamp: file.lastModified,
                    },
                    input,
                );
                if (input.current()) setViewMode('preview');
                return;
            }
            filename = source.name;
            loadDocument(parseSource(source.text), editable ? handle : null, file.lastModified);
        }
        setViewMode('preview');
    } catch (err) {
        if (generation === fileImportGeneration && input.current() && err?.name !== 'AbortError') {
            endLoading();
            toast(`Failed to open file: ${err?.message ?? err}`);
        }
    } finally {
        input.signal.removeEventListener('abort', cancel);
        if (fileImportAbort === abort) {
            cancelFileImport();
            setExportEnabled(!!markdown.trim());
        }
    }
}

// Chromium's picker returns a handle for in-place saves; elsewhere use the input.
async function openFile() {
    const input = beginInput();
    if (!('showOpenFilePicker' in window)) {
        els.fileInput.click();
        return;
    }
    try {
        const [handle] = await showOpenFilePicker({
            types: [
                ...MD_PICKER_TYPES,
                {
                    description: 'HTML, STL, or 3MF',
                    accept: { 'text/html': ['.html', '.htm'], 'model/stl': ['.stl'], 'model/3mf': ['.3mf'] },
                },
            ],
        });
        const file = await handle.getFile();
        if (input.current()) handleFile(file, handle, input);
    } catch (err) {
        if (input.current() && err?.name !== 'AbortError') els.fileInput.click();
    }
}
els.openBtn.addEventListener('click', openFile);
els.emptyOpenBtn.addEventListener('click', openFile);
els.fileInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) handleFile(file);
    els.fileInput.value = '';
});

els.emptyWriteBtn.addEventListener('click', () => {
    cancelInput();
    setViewMode('edit');
});
els.emptyExampleBtn.addEventListener('click', () => {
    cancelInput();
    cancelFileImport();
    filename = 'Welcome to MARS';
    frontmatter = '';
    setThreads([]);
    loadDocument(EXAMPLE_MD);
});

async function loadFromUrl(url) {
    cancelFileImport();
    toast('Fetching Markdown…');
    try {
        await host.openUrl?.(url);
    } catch (error) {
        if (error?.name !== 'AbortError') {
            endLoading();
            toast(error?.message ?? 'Fetch failed (CORS or network). Try a raw, CORS-enabled URL.');
        }
    }
}
els.urlForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const url = els.urlInput.value.trim();
    if (url) loadFromUrl(url);
});

// Drag-and-drop onto the preview or editor.
for (const zone of [els.previewWrap, els.editorMount]) {
    zone.addEventListener('dragover', (e) => {
        if (e.dataTransfer?.types.includes('Files')) {
            e.preventDefault();
            zone.classList.add('dragover');
        }
    });
    zone.addEventListener('dragleave', () => zone.classList.remove('dragover'));
    zone.addEventListener('drop', (e) => {
        e.preventDefault();
        zone.classList.remove('dragover');
        const file = e.dataTransfer?.files?.[0];
        if (!file) return;
        const input = beginInput();
        // The handle must be requested synchronously, while the drop data is readable.
        const item = [...e.dataTransfer.items].find((i) => i.kind === 'file');
        const pending = item?.getAsFileSystemHandle?.();
        if (!pending) {
            handleFile(file, null, input);
            return;
        }
        pending.then(
            (handle) => {
                if (input.current()) handleFile(file, handle?.kind === 'file' ? handle : null, input);
            },
            () => {
                if (input.current()) handleFile(file, null, input);
            },
        );
    });
}

// Quick paste: when nothing is loaded and focus isn't in an input/editor,
// a paste drops straight into the preview.
document.addEventListener('paste', (e) => {
    if (markdown.trim() || viewMode !== 'preview') return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    const text = e.clipboardData?.getData('text/plain');
    if (!text || !text.trim()) return;
    e.preventDefault();
    cancelInput();
    if (!host.currentId?.()) filename = 'Pasted';
    loadDocument(parseSource(text));
});

function toast(msg, action) {
    clearTimeout(toastTimer);
    els.toastMsg.textContent = msg;
    els.toastAction.hidden = !action;
    els.toastAction.textContent = action?.label ?? '';
    els.toastAction.onclick = action
        ? () => {
              els.toast.style.display = 'none';
              action.run();
          }
        : null;
    els.toast.style.display = 'flex';
    toastTimer = setTimeout(
        () => {
            els.toast.style.display = 'none';
        },
        action ? 6000 : 2200,
    );
}

// ---- Keyboard shortcuts ----
document.addEventListener('keydown', (e) => {
    if (document.querySelector('dialog:modal')) return;
    const mod = e.metaKey || e.ctrlKey;
    if (e.key === 'Escape') {
        if (!els.blockMenu.hidden) {
            closeBlockMenu();
            return;
        }
        if (!els.formatBar.hidden) {
            window.getSelection()?.removeAllRanges();
            hideFormatBar();
            return;
        }
        if (activeThread) {
            activateThread(null);
            return;
        }
        if (!els.findBar.hidden) {
            closeFind();
            return;
        }
        if (viewMode !== 'preview') {
            setViewMode('preview');
            return;
        }
    }
    const previewKeys = viewMode === 'preview' && !blockEditor && !isEditable(e.target);
    if (previewKeys && e.altKey && !mod && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        const target = menuTarget ?? hoverTarget;
        if (target && previewInSync()) {
            e.preventDefault();
            closeBlockMenu();
            moveTarget(target, e.key === 'ArrowUp' ? -1 : 1);
        }
        return;
    }
    if (
        previewKeys &&
        !mod &&
        !e.altKey &&
        (e.key === 'Delete' || e.key === 'Backspace') &&
        connectionEditable() &&
        markdown === renderedMarkdown
    ) {
        const range =
            commentableRange() ?? (els.formatBar.contains(document.activeElement) ? toolbarSelection?.range : null);
        if (range && selectedBlocks(range)) {
            e.preventDefault();
            deleteSelection();
            return;
        }
    }
    if (!mod) return;
    if (e.altKey && e.code === 'KeyM') {
        if (commentableRange()) {
            e.preventDefault();
            startDraft();
        }
        return;
    }
    const k = e.key.toLowerCase();
    if (k === 'z' && previewKeys) {
        e.preventDefault();
        undoEdit(e.shiftKey);
    } else if ((k === 'b' || k === 'i') && previewKeys && selectionTarget()) {
        e.preventDefault();
        applyFormat(k === 'b' ? 'bold' : 'italic');
    } else if (k === 'o') {
        e.preventDefault();
        openFile();
    } else if (k === 'f') {
        e.preventDefault();
        openFind();
    } else if (k === 'e') {
        e.preventDefault();
        setViewMode(isEdit() ? 'preview' : 'edit');
    } else if (k === 's') {
        e.preventDefault();
        commitBlockEditor();
        saveDocument();
    }
});

function saveMarkdown() {
    if (!markdown) return;
    download(`${filename}.md`, documentText(), 'text/markdown;charset=utf-8');
    toast(`Saved ${filename}.md`);
}

// ---- Persistence: host storage (IndexedDB) + File System Access saves ----
// Every change goes to the host, which keeps the review tree in IndexedDB. Chromium
// can also write back to a linked file; elsewhere Ctrl/Cmd+S downloads a copy.
const MD_PICKER_TYPES = [
    { description: 'Markdown', accept: { 'text/markdown': ['.md', '.markdown', '.mdx', '.txt'] } },
];
let persistTimer;
let writeQueue = Promise.resolve();
let pendingPersistence = Promise.resolve();
let connectionPersists = 0;
let eol = '\n';
// ponytail: a file with mixed line endings is saved with CRLF throughout.
const withEol = (text) => (eol === '\n' ? text : text.replaceAll('\n', eol));

// Edits work on LF text; CRLF documents get their line endings back on save.
function adoptEol(text) {
    eol = (frontmatter + text).includes('\r\n') ? '\r\n' : '\n';
    frontmatter = frontmatter.replace(/\r\n?/g, '\n');
    return text.replace(/\r\n?/g, '\n');
}

// Starts a new document: resets history and binds (or unbinds) the source file.
// Content opened from the toolbar (file, URL, example) replaces a non-empty document
// with a new tree entry; `fromHost` loads the document the host selected.
function loadDocument(text, handle = null, stamp = 0, fromHost = false) {
    if (!fromHost) setDocumentReadingWidth();
    tableEditor.cancel();
    commitBlockEditor();
    originalSource = null;
    documentEpoch++;
    if (!fromHost && markdown.trim()) host.detach?.();
    text = adoptEol(text);
    fileHandle = handle;
    fileStamp = stamp;
    fileConflict = false;
    undoStack.length = 0;
    redoStack.length = 0;
    expandedDone.clear();
    draft = null;
    activeThread = null;
    setMarkdown(text);
    savedMarkdown = markdown;
    savedComments = commentsState;
    updateSaveState();
}

const isDirty = () => markdown !== savedMarkdown || commentsState !== savedComments;
const isPersisted = () => filename === persistedName && documentText() === persistedText;
const markPersisted = () => {
    persistedText = documentText();
    persistedName = filename;
};
const currentState = () => ({
    text: documentText(),
    name: filename,
    handle: fileHandle,
    stamp: fileStamp,
    dirty: isDirty(),
});

function updateSaveState() {
    const dirty = isDirty();
    let label = '',
        title = '';
    if (host.temporary?.())
        [label, title] = [
            'Temporary',
            'This session is not saved in your browser library. Download the document or save it to the library to keep it.',
        ];
    else if (fileConflict)
        [label, title] = [
            'Changed on disk',
            `${fileHandle.name} changed outside this tab. Press Ctrl/Cmd+S to overwrite it.`,
        ];
    else if (fileHandle)
        [label, title] = dirty
            ? ['Unsaved to disk', `Saved in this browser. Press Ctrl/Cmd+S to save to ${fileHandle.name}`]
            : ['Saved', `Changes are saved to ${fileHandle.name} and this browser`];
    else if (markdown.trim() || host.currentId?.())
        [label, title] = isPersisted() ? ['Saved', 'Saved in this browser'] : ['Saving…', 'Saving in this browser'];
    const connection = host.connection?.();
    if (connection) {
        label = `${isPersisted() ? connection.label : 'Saving locally'}${fileHandle && dirty ? ' · Unsaved to disk' : ''}`;
        title = connection.label.includes('connection ended')
            ? 'The connection is no longer available. This copy and any unsent changes are retained on this device.'
            : 'Connection status describes service acknowledgement, not whether another person read the document.';
    }
    els.saveState.textContent = label;
    els.saveState.title = title;
    els.saveState.classList.toggle('su-warn', fileConflict);
}

function persistSoon() {
    updateSaveState();
    clearTimeout(persistTimer);
    if (host.connection?.() && !connectionApplying) {
        void persistNow();
        return;
    }
    persistTimer = setTimeout(persistNow, 500);
}

async function persistNow() {
    clearTimeout(persistTimer);
    if (!isPersisted() && (markdown.trim() || host.currentId?.())) {
        const doc = currentState();
        markPersisted();
        const task = Promise.resolve().then(() => host.persist?.(doc));
        if (host.connection?.()) connectionPersists++;
        pendingPersistence = task.catch(() => {});
        try {
            await task;
        } catch (err) {
            persistedText = persistedName = '';
            toast(`Could not save in this browser: ${err?.message ?? err}`);
        } finally {
            if (connectionPersists) connectionPersists--;
            if (host.connection?.() && !connectionPersists && isPersisted()) host.connectionSaved?.();
        }
        updateSaveState();
    }
    await pendingPersistence;
    if (
        !host.temporary?.() &&
        host.fileAutoSave?.() !== false &&
        fileHandle &&
        !fileConflict &&
        isDirty() &&
        (await fileHandle.queryPermission?.({ mode: 'readwrite' })) === 'granted'
    )
        await writeToHandle();
}

// ---- Host API ----
export { toast };
export const flush = async () => {
    commitBlockEditor();
    await persistNow();
    await writeQueue;
    if (host.connection?.() && !isPersisted() && !connectionDraftBlocked)
        throw new Error('The connected edit is not saved locally. Download it or retry before leaving this document.');
};
export const currentName = () => filename;
export const currentText = () =>
    connectionDraftBlocked ? (connectionDraft()?.text ?? documentText()) : documentText();
export const currentThreads = () => threads;
export const canPublishConnection = () => isPersisted() && !connectionComposing && !connectionPersists;
export const canApplyConnection = () =>
    isPersisted() &&
    !connectionComposing &&
    !connectionPersists &&
    !blockEditor &&
    !tableEditor.editing() &&
    !document.activeElement?.closest?.('.cm-composer');
export function refreshConnection() {
    window.__suEditorAPI?.setReadOnly?.(!connectionEditable());
    updateSaveState();
    if (!connectionEditable()) {
        closeBlockMenu();
        hideHandle();
        endDrag();
    }
    for (const box of els.previewArticle.querySelectorAll('li[data-check] input[type="checkbox"]'))
        box.disabled = !connectionEditable();
    $('setSharedReadingWidth').hidden = !host.connection?.() || host.connection().ended || !connectionEditable();
}
export const hasConnectionDraftConflict = () => connectionDraftBlocked;
// True while a block or table-cell editor is open. `flush()` commits that editor.
export const isEditing = () => !!blockEditor || tableEditor.editing();
export function connectionDraft() {
    let start, end, text;
    const cell = tableEditor.draft();
    if (cell) ({ start, end, text } = cell);
    else if (blockEditor) {
        const ed = blockEditor,
            value = ed.editor.getText();
        start = ed.start;
        end = ed.end;
        text = ed.insert ? insertionText(start, value, ed.listItem) : value + ed.tail;
    } else return null;
    const body = `${markdown.slice(0, start)}${text}${markdown.slice(end)}`;
    return {
        start: withEol(frontmatter + markdown.slice(0, start)).length,
        end: withEol(frontmatter + markdown.slice(0, end)).length,
        text: documentText(body),
    };
}
export function setConnectionDraftConflict(recover) {
    connectionDraftBlocked = !!recover;
    let banner = $('connectionDraftRecovery');
    if (!recover) {
        banner?.remove();
        return;
    }
    if (!banner) {
        banner = document.createElement('div');
        banner.id = 'connectionDraftRecovery';
        banner.className = 'su-panel';
        banner.setAttribute('role', 'alert');
        const message = document.createElement('p');
        message.textContent =
            'The edited cell or block changed remotely. Your draft stays here. Save it as a copy before applying the remote update.';
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'btn btn-sm';
        copy.textContent = 'Save draft as copy';
        banner.append(message, copy);
        els.previewPane.prepend(banner);
    }
    banner.querySelector('button').onclick = recover;
}
export function discardConnectionDraft() {
    tableEditor.discardDraft();
    if (blockEditor) {
        const ed = blockEditor;
        blockEditor = null;
        ed.editor.destroy();
        ed.wrap.remove();
        if (ed.target) ed.target.hidden = false;
    }
    setConnectionDraftConflict(null);
}
export function applyConnectionProjection({ text, name, readingWidth }) {
    if (!canApplyConnection()) return false;
    const top = els.previewScroll.scrollTop;
    connectionApplying = true;
    try {
        tableEditor.cancel();
        endDrag();
        const body = parseSource(text),
            normalized = adoptEol(body);
        filename = name;
        markdown = normalized;
        window.__suEditorAPI?.applyRemote?.(normalized);
        originalSource = { text, body: markdown, frontmatter, comments: commentsState };
        if (readingWidth !== undefined) setDocumentReadingWidth(readingWidth);
        markPersisted();
        updateSaveState();
        setDocTitle();
        scheduleRender();
        els.previewScroll.scrollTop = top;
    } finally {
        connectionApplying = false;
    }
    return true;
}

// Narrow export API. Commit the active block before flushing/capturing.
export async function captureExportSnapshot() {
    tableEditor.cancel();
    commitBlockEditor();
    const captured = snapshot(host.currentId?.() ?? null, filename, currentText(), readReadingWidth());
    await persistNow();
    // A linked-file reload during the write cannot change the captured input.
    return captured.id || captured.text !== documentText() || captured.name !== filename
        ? captured
        : Object.freeze({ ...captured, id: host.currentId?.() ?? null });
}
export const exportReadingWidth = () => readReadingWidth();
export const renderExportBody = (body, signal) => render(body, true, false, signal);

export function openDocument({
    text = '',
    name = 'Untitled',
    handle = null,
    stamp = 0,
    dirty = false,
    readingWidth,
} = {}) {
    setDocumentReadingWidth(readingWidth);
    commitBlockEditor();
    cancelFileImport();
    clearTimeout(persistTimer);
    if (els.findBar && !els.findBar.hidden) closeFind();
    const applying = connectionApplying;
    connectionApplying = true;
    try {
        // Hydration is not an edit. An already-ready source editor can notify
        // synchronously, before the exact source and persisted baseline are set.
        const body = parseSource(text);
        filename = name;
        loadDocument(body, handle, stamp, true);
        originalSource = { text, body: markdown, frontmatter, comments: commentsState };
        if (dirty) savedComments = null;
        markPersisted();
        updateSaveState();
        setDocTitle();
        refreshConnection();
    } finally {
        connectionApplying = applying;
    }
}

// ---- Review changes hooks ----
// `fn` runs after each preview render, before threads anchor to it.
export const onRendered = (fn) => {
    renderedHooks.push(fn);
};

// Shows a search hit once the open document has rendered: `query` opens Find with it, and
// `start` (a body offset) scrolls to the block that contains it.
export function reveal(target) {
    pendingReveal = target;
    if (markdown.trim() && markdown === renderedMarkdown) applyReveal();
}
function applyReveal() {
    const target = pendingReveal;
    pendingReveal = null;
    if (!target || !markdown.trim()) return;
    if (target.query) {
        els.findInput.value = target.query;
        openFind();
        return;
    }
    const block = [...els.previewArticle.querySelectorAll(':scope > .su-block')].findLast(
        (b) => Number(b.dataset.start) <= target.start,
    );
    if (!block) return;
    block.scrollIntoView({ block: 'center', behavior: 'smooth' });
    block.classList.add('su-reveal');
    setTimeout(() => block.classList.remove('su-reveal'), 1600);
}
// { fallbackAnchor(thread) -> Range | null, note(thread) -> string | null, isNew(comment) -> boolean }
export const setThreadHooks = (hooks) => {
    threadHooks = hooks;
};
export const refreshThreads = () => {
    anchorThreads();
    renderRail();
};
// The body the preview DOM was rendered from; `.su-block` data-start/data-end index into it.
export const renderedSource = () => renderedMarkdown;
export const inSync = () => renderedDocumentEpoch === documentEpoch && markdown === renderedMarkdown;
export async function renderPreviewNow() {
    if (inSync()) return;
    clearTimeout(renderTimer);
    await updatePreview();
}
export const currentAuthor = () => savedAuthor();

// A block's rendered text, and Ranges over offsets into it.
export function blockText(el) {
    const index = textIndex(el);
    const range = (start, end) => {
        const r = document.createRange();
        if (!index.nodes.length) {
            r.selectNodeContents(el);
            return r;
        }
        r.setStart(...textPoint(index, start));
        r.setEnd(...textPoint(index, end, true));
        return r;
    };
    return { text: index.text, range };
}

// Re-quotes threads to new passages: `entries` holds [thread id, preview Range] pairs.
// Quotes are clipped to COMMENT_QUOTE_MAX at a word boundary, so they still match.
export function requote(entries) {
    const index = textIndex();
    let changed = false;
    for (const [id, range] of entries) {
        const t = threads.find((x) => x.id === id);
        if (!t) continue;
        let start = textOffset(index, range.startContainer, range.startOffset);
        let end = textOffset(index, range.endContainer, range.endOffset);
        while (start < end && /\s/.test(index.text[start])) start++;
        while (end > start && /\s/.test(index.text[end - 1])) end--;
        if (end - start > COMMENT_QUOTE_MAX) {
            const cut = index.text.lastIndexOf(' ', start + COMMENT_QUOTE_MAX);
            end = cut > start ? cut : start + COMMENT_QUOTE_MAX;
        }
        if (end <= start) continue;
        Object.assign(t, {
            quote: index.text.slice(start, end),
            prefix: index.text.slice(Math.max(0, start - COMMENT_CONTEXT), start),
            suffix: index.text.slice(end, end + COMMENT_CONTEXT),
        });
        changed = true;
    }
    if (changed) commentsChanged();
}

export function renameDocument(name) {
    filename = name;
    persistedName = name;
    setDocTitle();
}

export function closeDocument() {
    openDocument({ text: '', name: 'Untitled' });
}

// Writes are serialized. Unless `force` is set, a file modified on disk since our
// last read or write is never overwritten.
function writeToHandle(force = false) {
    writeQueue = writeQueue.then(async () => {
        const handle = fileHandle,
            text = markdown,
            comments = commentsState,
            content = documentText();
        if (!handle) return;
        try {
            if (!force && fileStamp && (await handle.getFile()).lastModified !== fileStamp) {
                fileConflict = true;
                toast(`${handle.name} changed on disk. Autosave paused; Ctrl/Cmd+S overwrites it.`);
                return;
            }
            const writable = await handle.createWritable();
            await writable.write(content);
            await writable.close();
            fileStamp = (await handle.getFile()).lastModified;
            savedMarkdown = text;
            savedComments = comments;
            fileConflict = false;
            host.persist?.(currentState());
        } catch (err) {
            toast(`Save failed: ${err?.message ?? err}`);
        } finally {
            updateSaveState();
        }
    });
    return writeQueue;
}

async function saveDocument() {
    if (!markdown.trim()) return;
    if (!fileHandle && 'showSaveFilePicker' in window) {
        try {
            fileHandle = await showSaveFilePicker({ suggestedName: `${filename}.md`, types: MD_PICKER_TYPES });
            fileStamp = 0;
            fileConflict = false;
        } catch (err) {
            if (err?.name === 'AbortError') return;
        }
    }
    if (!fileHandle) {
        saveMarkdown();
        savedMarkdown = markdown;
        savedComments = commentsState;
        updateSaveState();
        return;
    }
    try {
        if ((await fileHandle.requestPermission({ mode: 'readwrite' })) !== 'granted') {
            toast('Write permission was not granted');
            return;
        }
        const changed = fileStamp && (await fileHandle.getFile()).lastModified !== fileStamp;
        if (
            changed &&
            !confirm(`${fileHandle.name} changed on disk since it was opened. Overwrite it with this version?`)
        )
            return;
    } catch (err) {
        toast(`Save failed: ${err?.message ?? err}`);
        return;
    }
    await writeToHandle(true);
    if (!isDirty()) toast(`Saved ${fileHandle.name}`);
}

export function endLoading(alert = false) {
    pendingHydration = false;
    updatePanes();
    els.shortLinkAlert.hidden = !alert;
}

loadEditor(els.editorMount);
