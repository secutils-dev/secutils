// Browser entry point for a read-only host. The host provides the authenticated Markdown and
// the repository path. The article uses the standalone export layout and MARS HTML policy.
import threeMf from 'mars-runtime:three-mf';
import { render } from '../doc/render.js';
import { readerDocument } from './html.ts';
import { defaults } from './settings.ts';
import { snapshot } from './snapshot.ts';

const input = document.querySelector<HTMLScriptElement>('script[type="application/json"][data-mars-document]');
const status = document.querySelector<HTMLElement>('[data-mars-status]');

// A restored history entry must go through the responder again after sign-out or expiry.
window.addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload();
});

/** Resolves repo-relative document and image URLs against the source file, not the pretty URL. */
function resolveLinks(article: ParentNode, path: string) {
    const root = 'https://repo.invalid/';
    const base = new URL(path, root);
    for (const element of article.querySelectorAll('a[href], img[src]')) {
        const attribute = element.tagName === 'A' ? 'href' : 'src';
        const value = element.getAttribute(attribute)!.trim();
        if (!value || value.startsWith('#') || /^(?:[a-z][a-z\d+.-]*:|[/\\]{2})/i.test(value)) continue;
        const target = new URL(value, base);
        if (target.origin !== base.origin) continue;
        const image = /\.(?:avif|gif|jpe?g|png|svg|webp)$/i.test(target.pathname);
        if (image) target.pathname = `/_lifeos/image${target.pathname}`;
        else if (element.tagName === 'A' && !/\.md\.md$/i.test(target.pathname)) {
            target.pathname = target.pathname.endsWith('/')
                ? `${target.pathname}README.md`
                : target.pathname.replace(/\.md$/i, '');
        }
        element.setAttribute(attribute, target.pathname + target.search + target.hash);
    }
}

async function start() {
    if (!input || !status) return;
    const { path, text } = JSON.parse(input.textContent!);
    input.remove();
    const title = decodeURIComponent(path.split('/').at(-1)!).replace(/\.md$/i, '');
    const value = snapshot(null, title, text, 800);
    if (/^\s*(?:`{3,}|~{3,})su-mesh\b/m.test(value.body)) {
        const worker = document.createElement('script');
        worker.type = 'application/octet-stream';
        worker.dataset.suBundle = 'three-mf';
        worker.textContent = threeMf;
        document.head.append(worker);
    }
    const content = await render(value.body, true, false, undefined, (fragment: DocumentFragment) => {
        resolveLinks(fragment, path);
    });
    if (typeof content !== 'string') throw new Error('Expected HTML export output');
    const settings = defaults();
    // Standalone exports embed a print script. The hosted reader uses the browser print command.
    settings.html.pdf = false;
    const output = new DOMParser().parseFromString(readerDocument(value, content, settings), 'text/html');
    // Use the host's referrer policy. A no-referrer policy omits Origin on a form navigation.
    output.head.querySelector('meta[name="referrer"]')?.remove();
    const signOut = document.querySelector<HTMLFormElement>('form[data-mars-sign-out]');
    if (signOut) {
        const footer = output.querySelector('footer');
        footer?.append(signOut);
    }
    document.head.replaceChildren(...output.head.childNodes);
    document.documentElement.style.cssText = output.documentElement.style.cssText;
    document.documentElement.dataset.theme = 'light';
    document.body.replaceChildren(...output.body.childNodes);
    await import('./reader-runtime.ts');
    try {
        const anchor = decodeURIComponent(location.hash.slice(1));
        if (anchor) document.getElementById(anchor)?.scrollIntoView();
    } catch {
        // Ignore malformed fragments.
    }
}

void start().catch(() => {
    if (status?.isConnected) status.textContent = 'Cannot open this document. Reload the page to try again.';
});
