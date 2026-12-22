import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';

const source = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8');
const start = source.indexOf('async function setRoute(');
const code = source.slice(start, source.indexOf('\n/**', start));

// The app imports DOM singletons. Run its actual route writer against observable
// browser/storage boundaries, without importing the viewer or reimplementing routing.
function fixture(hash = '#doc=one', temporary = false, live = false) {
    const location = { pathname: '/mounted/', hash };
    const historyState = { unrelated: 'preserved' };
    const writes: { method: string; state: unknown; url: string }[] = [];
    const updates: unknown[] = [];
    let cancellations = 0;
    const write = (method: string) => (state: unknown, _title: string, url: string) => {
        writes.push({ method, state, url });
        location.hash = new URL(url, 'https://mars.example').hash;
    };
    const setRoute = runInNewContext(`${transformSync(code, { loader: 'ts' }).code}\nsetRoute`, {
        location,
        history: { state: historyState, pushState: write('push'), replaceState: write('replace') },
        db: { isTemporaryStorage: () => temporary, getText: async () => 'Temporary text' },
        node: (id: string | null) =>
            id ? { id, name: 'Temporary', kind: 'doc', connection: live ? { kind: 'live' } : undefined } : undefined,
        state: { nodes: [] },
        ancestors: () => [],
        viewer: { exportReadingWidth: () => 800 },
        temporaryRoute: {
            cancel: () => cancellations++,
            update: async (doc: unknown) => updates.push(doc),
        },
    }) as (id: string | null, mode?: 'push' | 'replace') => Promise<void>;
    return { setRoute, location, historyState, writes, updates, cancellations: () => cancellations };
}

test('library navigation pushes once and preserves the mounted path and history state', async () => {
    const f = fixture();
    await f.setRoute('two', 'push');
    await f.setRoute('two', 'push');
    assert.deepEqual(f.writes, [{ method: 'push', state: f.historyState, url: '/mounted/#doc=two' }]);
});

test('navigation from the empty library retains its history entry', async () => {
    const f = fixture('');
    await f.setRoute('one', 'push');
    assert.equal(f.writes[0].method, 'push');
});

test('startup and non-navigation route updates replace instead of pushing', async () => {
    for (const mode of [undefined, 'replace'] as const) {
        const f = fixture('');
        await f.setRoute('one', mode);
        assert.equal(f.writes[0].method, 'replace');
    }
});

test('history traversal already at its destination never writes or truncates Forward', async () => {
    const f = fixture('#doc=one');
    await f.setRoute('one', 'push');
    assert.deepEqual(f.writes, []);
});

test('incoming snapshot and connection links normalize in place', async () => {
    for (const hash of ['#name=Shared&md=encoded', '#b=encoded', '#s=secret', '#sync=secret']) {
        const f = fixture(hash);
        await f.setRoute('one', 'push');
        assert.equal(f.writes[0].method, 'replace');
        assert.equal(f.location.hash, '#doc=one');
    }
});

test('closing a document replaces the current route without adding a history entry', async () => {
    const f = fixture();
    await f.setRoute(null, 'push');
    assert.deepEqual(f.writes, [{ method: 'replace', state: f.historyState, url: '/mounted/' }]);
});

test('temporary and Live sessions keep their existing recovery behavior', async () => {
    const temporary = fixture('#name=Temporary&md=encoded&t=1', true);
    await temporary.setRoute('one', 'push');
    assert.equal(temporary.updates.length, 1);
    assert.deepEqual(temporary.writes, []);
    const live = fixture('#live=secret', true, true);
    await live.setRoute('one', 'push');
    assert.equal(live.cancellations(), 1);
    assert.deepEqual(live.updates, []);
    assert.deepEqual(live.writes, []);
});
