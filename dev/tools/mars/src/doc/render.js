// Shared Markdown renderer for the editor preview, HTML/PDF exports, and standalone reader builds.
// The export path has no dependency on editor controls, storage, or the MARS application shell.
import { marked } from 'marked';
import { initDiagrams } from './diagrams.js';
import { installTableRanges } from './table-renderer.ts';
import { applyTableLayouts, tableMetadataHtml } from './table-layout.ts';
import { safeRawHtml, safeRenderedHtml } from './preview-safety.ts';
import { markdownDetails } from './markdown-details.ts';
import { KATEX_CSS_INTEGRITY, KATEX_CSS_URL, KATEX_JS_URL } from './math-assets.ts';

const MERMAID_URL = 'https://cdn.jsdelivr.net/npm/@mermaid-js/mermaid-max@13.0.0/dist/mermaid-max.esm.min.mjs';
// Font Awesome labels such as `fa:fa-car`. Mermaid loads a pack only for a diagram that names it.
const MERMAID_ICON_PACKS = {
    fa: 'fa6-solid@1.2.4',
    fas: 'fa6-solid@1.2.4',
    far: 'fa6-regular@1.2.4',
    fab: 'fa6-brands@1.2.6',
};
const TOPOJSON_URL = 'https://esm.sh/topojson-client@3.1.0?bundle';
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

export const escHTML = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// marked emits the text inside a raw inline block (<code>, <kbd>, <pre>, <script>) unescaped.
// A renderer that escapes or sanitizes raw HTML tags must escape that text too. Otherwise
// `<code><img onerror=...></code>` reaches innerHTML as markup.
export function escapeRawBlockText(renderer) {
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
export const yieldToMain = () =>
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
function modelWithBuffers(result) {
    Object.defineProperty(result.mesh, '__buffers', { value: { positions: result.positions, colors: result.colors } });
    return result.mesh;
}

/** Imports a 3MF archive and caches its decoded mesh for the first Markdown render. */
export async function importModel(buffer, signal) {
    const result = await runModelJob({ buffer }, signal);
    meshParseCache = { source: result.source, mesh: modelWithBuffers(result) };
    return result;
}

async function parseColoredMesh(source, signal) {
    if (meshParseCache?.source === source.trim()) return meshParseCache.mesh;
    const mesh = modelWithBuffers(await runModelJob({ source }, signal));
    meshParseCache = { source: source.trim(), mesh };
    return mesh;
}
window.addEventListener('pagehide', () => {
    for (const cancel of modelJobs) cancel();
});

// Fence metadata is tool-specific; geometry remains unchanged in the fence body.
export function normalizeModelView(value = {}) {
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
export const LIST_ITEM_RE = /^([ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)(\[[ xX]\])?/;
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
/**
 * Renders Markdown for the preview or export. A host can adjust links in an inert fragment.
 * @param {string} md
 * @param {boolean} forExport
 * @param {boolean} comment
 * @param {AbortSignal} [signal]
 * @param {(fragment: DocumentFragment) => void} [prepare]
 */
export async function render(md, forExport = true, comment = false, signal = undefined, prepare = undefined) {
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
        const safeHtml = safeRenderedHtml(renderedHtml);
        if (prepare) {
            const template = document.createElement('template');
            template.innerHTML = safeHtml;
            prepare(template.content);
            el.append(template.content);
        } else {
            el.innerHTML = safeHtml;
        }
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
