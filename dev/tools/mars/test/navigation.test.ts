import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';

const source = readFileSync(new URL('../src/sidebar/navigation.ts', import.meta.url), 'utf8');
// Like the sidebar tests, exercise the actual declaration with a small DOM/host instead of
// importing the viewer singleton. Browser tests cover the real event and focus semantics.
const declaration = transformSync(source.slice(source.indexOf('export function')).replace('export ', ''), {
    loader: 'ts',
}).code;

function setup(activate: (id: string) => Promise<void>) {
    const events = new Map<string, () => void>();
    const elements = new Map<string, { hidden: boolean; textContent: string; dataset: Record<string, string> }>();
    const attributes = new Map<string, string>();
    const state = { currentId: 'B' as string | null };
    let rows = ['A', 'B', 'C'].map((id) => ({ dataset: { id } }));
    const errors: string[] = [];
    const render = runInNewContext(`${declaration}\ncreateDocumentNavigation`, {
        $: (id: string) => {
            const element = { hidden: false, textContent: '', dataset: {} };
            elements.set(id, element);
            return Object.assign(element, {
                setAttribute: (name: string, value: string) => attributes.set(`${id}:${name}`, value),
                addEventListener: (type: string, run: () => void) => events.set(`${id}:${type}`, run),
            });
        },
        app: {
            state,
            node: (id: string) => (rows.some((row) => row.dataset.id === id) ? { name: id } : undefined),
            current: () => ({ name: state.currentId }),
        },
        viewer: { getViewMode: () => 'preview', toast: (message: string) => errors.push(message) },
        document: { addEventListener: () => {} },
    })({ querySelectorAll: () => rows }, (row: { dataset: { id: string } }) => activate(row.dataset.id));
    render();
    return {
        state,
        errors,
        render,
        setRows: (ids: string[]) => {
            rows = ids.map((id) => ({ dataset: { id } }));
            render();
        },
        previous: () => events.get('previousDocument:click')!(),
        next: () => events.get('nextDocument:click')!(),
        disabled: (name: string) => attributes.get(`${name}Document:aria-disabled`),
        status: () => elements.get('documentNavigationStatus')!.textContent,
    };
}

test('Preview navigation ignores overlapping requests and updates controls from the completed selection', async () => {
    let finish!: () => void;
    const calls: string[] = [];
    const ui = setup(async (id) => {
        calls.push(id);
        await new Promise<void>((resolve) => {
            finish = resolve;
        });
        ui.state.currentId = id;
    });
    ui.next();
    ui.previous();
    ui.next();
    assert.deepEqual(calls, ['C']);
    assert.equal(ui.disabled('previous'), 'true');
    assert.equal(ui.disabled('next'), 'true');
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ui.state.currentId, 'C');
    assert.equal(ui.status(), 'C');
    assert.equal(ui.disabled('previous'), 'false');
    assert.equal(ui.disabled('next'), 'true');
});

test('a failed or refused activation retains the selection, releases navigation, and never announces the wrong document', async () => {
    let fail = true;
    const ui = setup(async () => {
        if (fail) throw new Error('Untrusted private failure details');
    });
    ui.next();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ui.state.currentId, 'B');
    assert.equal(ui.disabled('next'), 'false');
    assert.equal(ui.status(), '');
    assert.deepEqual(ui.errors, ['Could not open the document. Your current document is retained.']);
    fail = false;
    ui.next();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ui.state.currentId, 'B');
    assert.equal(ui.status(), '');
    ui.setRows(['C', 'A']);
    assert.equal(ui.disabled('previous'), 'true');
    assert.equal(ui.disabled('next'), 'true');
    ui.state.currentId = null;
    ui.render();
    assert.equal(ui.disabled('next'), 'true');
});
