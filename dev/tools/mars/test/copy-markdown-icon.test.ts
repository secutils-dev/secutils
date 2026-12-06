// The Markdown copy mark shares the original EUI copy viewport and has no font dependency.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ICONS, copyMarkdownIcon } from '../src/ui/icons.ts';

test('Markdown copy keeps both EUI squares and adds an M and down arrow in one decorative viewport', () => {
    const svg = copyMarkdownIcon();
    assert.ok(svg.includes(ICONS.copy));
    assert.equal([...svg.matchAll(/<svg\b/g)].length, 1);
    assert.match(svg, /width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"/);
    const mark = svg.match(/<g class="mars-markdown-mark">([\s\S]*?)<\/g>/)![1];
    assert.equal([...mark.matchAll(/<path\b/g)].length, 2);
    assert.doesNotMatch(svg, /<text|font|fill="(?!currentColor)/);
});
