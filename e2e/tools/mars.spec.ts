import { mkdir, writeFile } from 'node:fs/promises';
import { deflateRawSync } from 'node:zlib';

import type { Browser, BrowserContext, Page } from '@playwright/test';
import { expect } from '@playwright/test';

import { assertSeoBasics, assertSkillMd, getTool } from './_helpers';
import { blockInteractionTests } from './_markdown_blocks';
import { previewLinkTests } from './_markdown_links';
import { readingWidthTests } from './_markdown_reading_width';
import { alertSelectionTests, listItemTests, selectionToolbarTests, sourceSelectionTests } from './_markdown_selection';
import { indexingTests } from './_mars_indexing';
import { documentNavigationTests } from './_mars_navigation';
import { selectionCopyTests } from './_mars_selection_copy';
import { test } from './_mars_test';
import { mermaidNavigationTests } from './_mermaid_navigation';
import { mermaidRenderingTests } from './_mermaid_rendering';

// MARS keeps reviews in IndexedDB, so every test gets a fresh context. It runs on its own
// host (MARS_BASE_URL); locally, `npm run serve` in dev/tools/mars and
// MARS_BASE_URL=http://localhost:7373.
const tool = getTool('mars');
const MARS_BASE_URL = process.env.MARS_BASE_URL ?? `https://${tool.host}`;
test.use({ baseURL: MARS_BASE_URL });

async function setMarkdown(page: Page, md: string): Promise<void> {
  await page.waitForFunction(() => typeof (window as { __suEditorAPI?: unknown }).__suEditorAPI !== 'undefined');
  await page.evaluate((text) => {
    (window as unknown as { __suEditorAPI: { setText(t: string): void } }).__suEditorAPI.setText(text);
  }, md);
}

async function newDoc(page: Page, md: string) {
  await page.getByRole('button', { name: 'New document, folder, or import' }).click();
  await page.getByRole('menuitem', { name: 'New document' }).click();
  await expect(page.getByRole('button', { name: 'Source' })).toHaveAttribute('aria-pressed', 'true');
  await setMarkdown(page, md);
  await page.keyboard.press('Escape');
  await expect(page.locator('#previewArticle')).toContainText(md.replace(/^#\s*/, '').split('\n')[0]);
  await expect(page.locator('#saveState')).toHaveText('Saved');
}

const row = (page: Page, name: string) =>
  page.locator('#tree .tree-row').filter({ has: page.locator('.tree-label').getByText(name, { exact: true }) });

async function select(page: Page, needle: string) {
  await page.evaluate((text) => {
    const p = Array.from(document.querySelectorAll('#previewArticle p')).find((el) => el.textContent!.includes(text))!;
    const node = p.firstChild as Text;
    const from = node.data.indexOf(text);
    const range = document.createRange();
    range.setStart(node, from);
    range.setEnd(node, from + text.length);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  }, needle);
}

async function comment(page: Page, needle: string, body: string, author = 'Reviewer') {
  await select(page, needle);
  await page.locator('#formatBar').getByRole('button', { name: 'Comment' }).click();
  const draft = page.locator('.cm-card.draft');
  await draft.getByLabel('Your name').fill(author);
  await draft.getByRole('textbox', { name: 'Comment' }).fill(body);
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(page.locator('.cm-card .cm-body', { hasText: body })).toBeVisible();
}

async function copyLink(page: Page, item: RegExp) {
  if (item.source.includes('Copy full link') || item.source.includes('Copy short link'))
    return (await import('./_mars_sharing')).copyLink(page, {
      format: item.source.includes('full') ? 'full' : 'short',
    });
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  await page.getByRole('menuitem', { name: item }).click();
  await expect(page.locator('#toast')).toContainText(/copied/i);
  return page.evaluate(() => navigator.clipboard.readText());
}

// The link the skill's `mars` shell function builds for a local file.
function fileLink(md: string, origin: string, name = 'Plan') {
  const utf8 = Buffer.from(md);
  const state = Buffer.concat([Buffer.alloc(4), deflateRawSync(utf8)]);
  state.writeUInt32LE(utf8.length, 0);
  return `/#${new URLSearchParams({ name, md: state.toString('base64url'), o: origin })}`;
}

const docRows = (page: Page) => page.locator('#tree .tree-row[data-kind="doc"]');

async function editSource(page: Page, md: string) {
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  await setMarkdown(page, md);
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(page.locator('#saveState')).toHaveText('Saved');
}

const PLAN = ['# Plan', '', 'First point stays.', '', 'Second point stays.', '', 'Third point stays.', ''];
const planWith = (last: string) => [...PLAN, last, ''].join('\n');

const threadsBlock = (threads: object[]) => `\n<!-- su-comments\n${JSON.stringify(threads, null, 2)}\n-->\n`;

function freshContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({
    baseURL: MARS_BASE_URL,
    permissions: ['clipboard-read', 'clipboard-write'],
  });
}

test.describe(`${tool.name} (${tool.path})`, () => {
  documentNavigationTests(tool.path);
  readingWidthTests(async (page, markdown) => {
    await page.goto(tool.path);
    await newDoc(page, markdown);
  });
  blockInteractionTests(async (page, markdown) => {
    await page.goto(tool.path);
    await newDoc(page, markdown);
  });
  previewLinkTests(async (page, markdown) => {
    await page.goto(tool.path);
    await newDoc(page, markdown);
  });
  indexingTests(tool.path);
  selectionCopyTests(async (page, markdown) => {
    await page.goto(tool.path);
    await newDoc(page, markdown);
  });
  mermaidNavigationTests(async (page, markdown) => {
    await page.goto(tool.path);
    await newDoc(page, markdown);
  });
  mermaidRenderingTests(async (page, markdown) => {
    await page.goto(tool.path);
    await newDoc(page, markdown);
  });

  sourceSelectionTests(async (page, markdown) => {
    await page.goto(tool.path);
    await page.getByRole('button', { name: 'Start writing' }).click();
    await setMarkdown(page, markdown);
  });

  listItemTests(async (page, markdown) => {
    await page.goto(tool.path);
    await newDoc(page, markdown);
  });

  alertSelectionTests(async (page, markdown) => {
    await page.goto(tool.path);
    await newDoc(page, markdown);
  });

  selectionToolbarTests(async (page, markdown) => {
    await page.goto(tool.path);
    await page.getByRole('button', { name: 'Start writing' }).click();
    await setMarkdown(page, markdown);
    await page.getByRole('button', { name: 'Preview', exact: true }).click();
    await expect(page.locator('#previewArticle p').first()).toHaveText(markdown.split('\n\n')[0].trim());
  });

  test('SEO head block matches the AGENTS.md SEO budget', async ({ page }) => {
    const response = await page.goto(tool.path);
    expect(response?.ok()).toBeTruthy();
    const dev = (await page.locator('html[data-mars-dev]').count()) > 0;
    await assertSeoBasics(page, dev ? { ...tool, host: 'mars-dev.secutils.dev' } : tool);
    if (dev) expect(response?.headers()['x-robots-tag']).toBe('noindex, nofollow');
    await expect(page.locator('meta[name="su-tool-description"]')).toHaveAttribute('content', tool.description);
  });

  test('skill .md is reachable with required frontmatter', async ({ request }) => {
    await assertSkillMd(request, tool);
  });

  test('block controls: Copy source preserves Markdown while Copy text keeps rendered text', async ({
    page,
    context,
    browserName,
  }) => {
    // Chromium exercises the real clipboard. Other engines do not expose Playwright clipboard permissions.
    if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    else
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', {
          value: {
            writeText: async (text: string) => {
              (window as { __blockCopy?: string }).__blockCopy = text;
            },
            readText: async () => (window as { __blockCopy?: string }).__blockCopy,
          },
        });
      });
    const heading = '# Copies';
    const paragraph = '**Bold** and [a link](https://example.com).  \nNext line.';
    const quote = '> [!NOTE]\n> Quoted **text**.';
    const child = '  - Child `code`  \n    continuation\n';
    const code = '```js\n  const value = "✓";\n```';
    const table = '| Key | Value |\n| --- | --- |\n| **A** | `B` |';
    const details = '<details>\n<summary>**More**</summary>\n\nInside.\n</details>';
    const md = [heading, paragraph, quote, `- Parent\n${child}  - Sibling`, code, table, details, 'After.'].join(
      '\n\n',
    );
    await page.goto(tool.path);
    await newDoc(page, md);
    const article = page.locator('#previewArticle');
    const copies = [
      { block: article.locator('h1'), expected: heading },
      { block: article.locator('p').filter({ hasText: 'Bold and a link.' }), expected: paragraph },
      { block: article.locator('.markdown-alert'), expected: quote },
      { block: article.locator('ul ul > li').first(), expected: child },
      { block: article.locator('pre code'), expected: code },
      { block: article.locator('table'), expected: table },
      { block: article.locator('details'), expected: details },
    ];
    for (const { block, expected } of copies) {
      await block.hover({ position: { x: 20, y: 10 } });
      await page.locator('#blockGripBtn').click();
      await expect(page.getByRole('menuitem', { name: 'Copy text', exact: true })).toBeVisible();
      await page.getByRole('menuitem', { name: 'Copy source', exact: true }).click();
      await expect(page.locator('#toast')).toHaveText('Copied source');
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
      await expect(page.locator('#blockMenu')).toBeHidden();
      expect(
        await page.evaluate(() =>
          (window as unknown as { __suEditorAPI: { getText(): string } }).__suEditorAPI.getText(),
        ),
      ).toBe(md);
    }
    await article.locator('h1').hover();
    await page.locator('#blockGripBtn').click();
    await page.getByRole('menuitem', { name: 'Copy text', exact: true }).click();
    await expect(page.locator('#toast')).toHaveText('Copied text');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('Copies');
  });

  test('block controls: Copy source reports clipboard failure without changing the document', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async () => {
            throw new DOMException('Clipboard access denied', 'NotAllowedError');
          },
        },
      });
    });
    const md = '# Clipboard failure\n\nUnchanged **body**.';
    await page.goto(tool.path);
    await newDoc(page, md);
    await page.locator('#previewArticle p').hover();
    await page.locator('#blockGripBtn').click();
    await page.getByRole('menuitem', { name: 'Copy source', exact: true }).click();
    await expect(page.locator('#toast')).toHaveText('Failed to copy');
    await expect(page.locator('#blockMenu')).toBeHidden();
    expect(
      await page.evaluate(() =>
        (window as unknown as { __suEditorAPI: { getText(): string } }).__suEditorAPI.getText(),
      ),
    ).toBe(md);
  });

  test('app identity stays stacked beside the breadcrumbs on desktop and phones', async ({ page }) => {
    await page.goto(fileLink('# Untitled\n\nA shared document.', 'header-identity', 'Untitled'));
    const brand = page.getByRole('link', { name: 'MARS home', exact: true });
    await expect(page.locator('#docTitle')).toHaveText('Untitled');
    for (const theme of ['dark', 'light']) {
      await page.evaluate((value) => document.documentElement.setAttribute('data-theme', value), theme);
      for (const width of [1280, 390, 320]) {
        await page.setViewportSize({ width, height: 800 });
        await expect(brand.locator('.su-app-name')).toHaveText('MARS');
        await expect(brand.locator('.su-app-name')).toBeVisible();
        await expect(brand.locator('.su-app-publisher')).toHaveText('Secutils.dev');
        await expect(brand.locator('.su-app-publisher')).toBeVisible();
        await expect(brand.locator('svg')).toHaveCSS('overflow', 'visible');
        const icon = (await brand.locator('svg').boundingBox())!;
        const name = (await brand.locator('.su-app-name').boundingBox())!;
        const publisher = (await brand.locator('.su-app-publisher').boundingBox())!;
        expect(icon.width).toBe(32);
        expect(icon.height).toBe(32);
        expect(name.x).toBeGreaterThan(icon.x + icon.width);
        expect(publisher.x).toBe(name.x);
        expect(publisher.y).toBeGreaterThanOrEqual(name.y + name.height);
        expect(await page.locator('.su-header').evaluate((header) => header.scrollWidth > innerWidth)).toBe(false);
      }
    }
  });

  test('documents sidebar keeps the latest docked toggle across resizing and reloads', async ({ page }) => {
    await page.goto(tool.path);
    const sidebar = page.getByRole('complementary', { name: 'Documents', exact: true });
    const toggle = page.getByRole('button', { name: 'Toggle documents sidebar' });
    await expect(sidebar).toBeVisible();
    await toggle.click();
    for (const width of [1100, 901, 900, 650, 900, 901, 1280, 899, 902]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(sidebar).toBeHidden();
      await expect(page.locator('#sbBackdrop')).toBeHidden();
    }
    await page.reload();
    await expect(sidebar).toBeHidden();
    await toggle.click();
    for (const width of [900, 650, 901, 1280, 899, 902]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(toggle).toHaveAttribute('aria-expanded', String(width > 900));
      if (width > 900) await expect(sidebar).toBeVisible();
      else await expect(sidebar).toBeHidden();
      await expect(page.locator('#sbBackdrop')).toBeHidden();
    }
    await page.reload();
    await expect(sidebar).toBeVisible();
  });

  test('documents sidebar overlay actions preserve the latest docked choice', async ({ page }) => {
    await page.goto(tool.path);
    await newDoc(page, '# Sidebar layout');
    const toggle = page.getByRole('button', { name: 'Toggle documents sidebar' });
    const sidebar = page.getByRole('complementary', { name: 'Documents', exact: true });
    for (const collapsed of [true, false]) {
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', String(!collapsed));
      await page.setViewportSize({ width: 650, height: 800 });
      await expect(sidebar).toBeHidden();
      await toggle.click();
      await expect(sidebar).toBeVisible();
      await expect(page.locator('#sbBackdrop')).toBeVisible();
      await page.locator('#sbBackdrop').click({ position: { x: 500, y: 100 } });
      await expect(sidebar).toBeHidden();
      await toggle.click();
      await row(page, 'Untitled').getByRole('link').click();
      await expect(sidebar).toBeHidden();
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect(toggle).toHaveAttribute('aria-expanded', String(!collapsed));
      if (collapsed) await expect(sidebar).toBeHidden();
      else await expect(sidebar).toBeVisible();
    }
  });

  test('documents persist in the sidebar across reloads', async ({ page }) => {
    await page.goto(tool.path);
    await expect(page.locator('#emptyState')).toBeVisible();
    await expect(page.locator('#sbUsage')).toHaveText('0 documents');
    await page.getByRole('button', { name: 'Load example' }).click();
    await expect(page.locator('#previewArticle h1')).toHaveText(/^Welcome to MARS/);
    await expect(row(page, 'Welcome to MARS')).toHaveAttribute('aria-selected', 'true');
    await expect(page).toHaveURL(/#doc=[\w-]+$/);
    await page.reload();
    await expect(page.locator('#previewArticle h1')).toHaveText(/^Welcome to MARS/);
    await page.goto(tool.path);
    await expect(page.locator('#previewArticle h1')).toHaveText(/^Welcome to MARS/);
  });

  test('native document links keep the custom menu by default and allow Shift right-click', async ({ page }) => {
    await page.goto(tool.path);
    await newDoc(page, '# Native menus\n\nSome document text.');
    const doc = row(page, 'Untitled');
    const link = doc.getByRole('link', { name: 'Untitled', exact: true });
    await expect(link).toHaveAttribute('href', /^\/#doc=[\w-]+$/);
    await expect(link).toHaveAttribute('aria-current', 'page');
    expect(await doc.getByRole('button').evaluate((button) => button.closest('a'))).toBeNull();

    await link.click({ button: 'right' });
    await expect(page.locator('#marsMenu')).toBeVisible();
    await expect(page.locator('#marsMenu')).toContainText('Shift + right-click for browser actions');
    await page.keyboard.press('Escape');

    // DOM dispatch checks cancellation even in Firefox, which bypasses this event for the real gesture.
    expect(
      await link.evaluate((el) => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))),
    ).toBe(false);
    await page.keyboard.press('Escape');
    expect(
      await link.evaluate((el) =>
        el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true })),
      ),
    ).toBe(true);
    await expect(page.locator('#marsMenu')).toBeHidden();
    await link.click({ button: 'right', modifiers: ['Shift'] });
    await expect(page.locator('#marsMenu')).toBeHidden();
    await page.keyboard.press('Escape');

    await doc.getByRole('button', { name: 'Actions for Untitled' }).click();
    await expect(page.getByRole('menuitem', { name: 'Rename', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'New document, folder, or import' }).click();
    await page.getByRole('menuitem', { name: 'New folder', exact: true }).click();
    await page.locator('.tree-rename').fill('Folder');
    await page.keyboard.press('Enter');
    const folder = row(page, 'Folder');
    expect(
      await folder.evaluate((el) =>
        el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true })),
      ),
    ).toBe(false);
    await expect(page.locator('#marsMenu')).not.toContainText('Shift + right-click');
  });

  test('native document links support browser Back and Forward without duplicate entries', async ({ page }) => {
    await page.goto(tool.path);
    for (const heading of ['One', 'Two', 'Three']) await newDoc(page, `# ${heading}\n\nOriginal ${heading}.`);
    const urls = await Promise.all(
      ['Untitled', 'Untitled (2)', 'Untitled (3)'].map(
        async (name) => new URL((await row(page, name).getByRole('link').getAttribute('href'))!, MARS_BASE_URL).href,
      ),
    );
    await row(page, 'Untitled').getByRole('link').click();
    await expect(page.locator('#previewArticle h1')).toHaveText(/^One/);
    await row(page, 'Untitled (2)').getByRole('link').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#previewArticle h1')).toHaveText(/^Two/);
    await page.getByRole('button', { name: 'Next document', exact: true }).click();
    await expect(page.locator('#previewArticle h1')).toHaveText(/^Three/);
    const length = await page.evaluate(() => history.length);
    await row(page, 'Untitled (3)').getByRole('link').click();
    await page.reload();
    expect(await page.evaluate(() => history.length)).toBe(length);

    for (const [index, heading] of [
      [1, 'Two'],
      [0, 'One'],
      [2, 'Three'],
    ] as const) {
      await page.goBack();
      await expect(page).toHaveURL(urls[index]);
      await expect(page.locator('#previewArticle h1')).toHaveText(new RegExp(`^${heading}`));
      await expect(page).toHaveTitle(`Untitled${index ? ` (${index + 1})` : ''} | MARS`);
      await expect(row(page, `Untitled${index ? ` (${index + 1})` : ''}`)).toHaveAttribute('aria-selected', 'true');
    }
    for (const index of [0, 1, 2]) {
      await page.goForward();
      await expect(page).toHaveURL(urls[index]);
      await expect(row(page, `Untitled${index ? ` (${index + 1})` : ''}`)).toHaveAttribute('aria-selected', 'true');
    }
    expect(await page.evaluate(() => history.length)).toBe(length);
    await page.evaluate(() => history.go(-2));
    await expect(page).toHaveURL(urls[0]);
    await expect(page.locator('#previewArticle h1')).toHaveText(/^One/);
    await page.evaluate(() => history.go(2));
    await expect(page).toHaveURL(urls[2]);
    await expect(page.locator('#previewArticle h1')).toHaveText(/^Three/);
    expect(await page.evaluate(() => history.length)).toBe(length);
  });

  test('native document links save pending edits before browser history navigation', async ({ page }) => {
    await page.goto(tool.path);
    await newDoc(page, '# One\n\nOriginal one.');
    const one = page.url();
    await newDoc(page, '# Two\n\nOriginal two.');
    const two = page.url();
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    await setMarkdown(page, '# Two\n\nEdited immediately before Back.');
    await page.goBack();
    await expect(page).toHaveURL(one);
    await expect(page.locator('#previewArticle h1')).toHaveText(/^One/);
    await page.goForward();
    await expect(page).toHaveURL(two);
    await expect(page.locator('#previewArticle')).toContainText('Edited immediately before Back.');
    await page.reload();
    await expect(page.locator('#previewArticle')).toContainText('Edited immediately before Back.');
  });

  test('native document links return to the empty state and tolerate deleted history targets', async ({ page }) => {
    await page.goto(tool.path);
    const home = page.url();
    await newDoc(page, '# One');
    await newDoc(page, '# Two');
    const two = page.url();
    await row(page, 'Untitled').getByRole('button', { name: 'Actions for Untitled', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
    await page.getByRole('button', { name: 'Delete document', exact: true }).click();
    await page.goBack();
    await expect(page).toHaveURL(home);
    await expect(page.locator('#emptyState')).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(home);
    await expect(page.locator('#emptyState')).toBeVisible();
    await page.goForward();
    await page.goForward();
    await expect(page).toHaveURL(two);
    await expect(page.locator('#previewArticle h1')).toHaveText(/^Two/);
    await expect(docRows(page)).toHaveCount(1);
  });

  test('native document links replace incoming snapshots and last-document startup routes', async ({ page }) => {
    await page.goto(fileLink('# Shared\n\nSnapshot body.', 'history-shared', 'Shared'));
    await expect(page.locator('#previewArticle h1')).toHaveText(/^Shared/);
    await expect(page).toHaveURL(/#doc=/);
    const shared = page.url();
    const length = await page.evaluate(() => history.length);
    await newDoc(page, '# Local');
    expect(await page.evaluate(() => history.length)).toBe(length + 1);
    await page.goBack();
    await expect(page).toHaveURL(shared);
    await expect(page.locator('#previewArticle h1')).toHaveText(/^Shared/);
    await expect(docRows(page)).toHaveCount(2);
    await page.goto('about:blank');
    await page.goto(tool.path);
    await expect(page.locator('#previewArticle h1')).toHaveText(/^Shared/);
    expect(await page.evaluate(() => history.length)).toBe(length + 2);
  });

  test('native document links normalize a startup URL without adding history for its fallback document', async ({
    page,
  }) => {
    await page.goto(tool.path);
    await newDoc(page, '# Previous\n\nExisting library document.');
    const previous = page.url();
    const length = await page.evaluate(() => history.length);
    const source = 'https://example.test/history.md';
    await page.route(source, (route) =>
      route.fulfill({
        body: '# Remote\n\nFresh URL content.',
        headers: { 'access-control-allow-origin': '*' },
        contentType: 'text/markdown',
      }),
    );
    await page.goto('about:blank');
    await page.goto(`/?url=${encodeURIComponent(source)}`);
    await expect(page.locator('#previewArticle h1')).toHaveText(/^Remote/);
    await expect(page).toHaveURL(/#doc=/);
    expect(page.url()).not.toBe(previous);
    expect(await page.evaluate(() => history.length)).toBe(length + 2);
    await expect(docRows(page)).toHaveCount(2);
  });

  test('native document links open normal tabs without changing the source selection', async ({
    page,
    context,
    browserName,
  }) => {
    await page.goto(tool.path);
    await newDoc(page, '# One\n\nOriginal.');
    await newDoc(page, '# Two\n\nSecond document.');
    const first = row(page, 'Untitled');
    const link = first.getByRole('link', { name: 'Untitled', exact: true });
    const href = (await link.getAttribute('href'))!;
    const sourceUrl = page.url();

    for (const gesture of ['middle', 'modified', 'window'] as const) {
      // Playwright's WebKit host navigates the current page for these gestures, even on a plain anchor.
      // Check uncanceled events and same-profile route access there; browser chrome needs a Safari manual check.
      if (browserName === 'webkit') {
        expect(
          await link.evaluate(
            (el, kind) =>
              el.dispatchEvent(
                new MouseEvent(kind === 'middle' ? 'auxclick' : 'click', {
                  bubbles: true,
                  cancelable: true,
                  button: kind === 'middle' ? 1 : 0,
                  metaKey: kind === 'modified',
                  shiftKey: kind === 'window',
                }),
              ),
            gesture,
          ),
        ).toBe(true);
        continue;
      }
      const opened = context.waitForEvent('page');
      if (gesture === 'middle') await link.click({ button: 'middle' });
      else
        await link.click({
          modifiers: [gesture === 'window' ? 'Shift' : process.platform === 'darwin' ? 'Meta' : 'Control'],
        });
      const other = await opened;
      await expect(other).toHaveURL(new URL(href, MARS_BASE_URL).href);
      await expect(other.locator('#previewArticle h1')).toHaveText(/^One/);
      await expect(docRows(other)).toHaveCount(2);
      await expect(page).toHaveURL(sourceUrl);
      await expect(page.locator('#previewArticle h1')).toHaveText(/^Two/);
      await other.close();
    }

    await link.click();
    await expect(page.locator('#previewArticle h1')).toHaveText(/^One/);
    // Navigate before the 500ms autosave debounce. A new tab must receive the latest source.
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    await setMarkdown(page, '# One\n\nEdited immediately before navigation.');
    let other: Page;
    if (browserName === 'webkit') {
      await link.dispatchEvent('pointerdown', { button: 1 });
      other = await context.newPage();
      await other.goto(new URL(href, MARS_BASE_URL).href);
      await link.dispatchEvent('pointerup', { button: 1 });
    } else {
      const opened = context.waitForEvent('page');
      await link.click({ button: 'middle' });
      other = await opened;
    }
    await expect(other.locator('#previewArticle')).toContainText('Edited immediately before navigation.');
    await expect(docRows(other)).toHaveCount(2);
    await other.close();
  });

  test('native document links preserve search, keyboard focus, rename, and dragging', async ({ page }) => {
    await page.goto(tool.path);
    await newDoc(page, '# One\n\nSearchable passage.');
    await newDoc(page, '# Two');
    const first = row(page, 'Untitled');
    const second = row(page, 'Untitled (2)');
    await first.getByRole('link').focus();
    await page.keyboard.press('ArrowDown');
    await expect(second.getByRole('link')).toBeFocused();
    await page.keyboard.press('Home');
    await expect(first.getByRole('link')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#previewArticle h1')).toHaveText(/^One/);
    await expect(first.getByRole('link')).toBeFocused();
    await expect(page.locator('#tree [tabindex="0"]')).toHaveCount(1);
    await page.keyboard.press('ContextMenu');
    await expect(page.locator('#marsMenu')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(first.getByRole('link')).toBeFocused();
    await page.keyboard.press('F2');
    await expect(first.getByRole('link')).toHaveCount(0);
    await page.locator('.tree-rename').fill('Renamed');
    await page.keyboard.press('Enter');
    const renamed = row(page, 'Renamed');
    await expect(renamed.getByRole('link')).toBeFocused();
    await renamed.getByRole('link').dblclick();
    await expect(page.locator('.tree-rename')).toBeVisible();
    await page.keyboard.press('Escape');

    await page.getByRole('searchbox', { name: 'Search documents' }).fill('Searchable');
    const result = renamed.getByRole('link', { name: 'Renamed', exact: true });
    await expect(result).toContainText('Searchable passage.');
    expect(
      await result.evaluate((el) =>
        el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true })),
      ),
    ).toBe(true);
    await result.click();
    await expect(page.locator('#findInput')).toHaveValue('searchable');
    await page.getByRole('searchbox', { name: 'Search documents' }).fill('');
    await page.getByRole('button', { name: 'New document, folder, or import' }).click();
    await page.getByRole('menuitem', { name: 'New folder', exact: true }).click();
    await page.locator('.tree-rename').fill('Folder');
    await page.keyboard.press('Enter');
    await renamed.getByRole('link').dragTo(row(page, 'Folder'));
    await expect(renamed).toHaveAttribute('aria-level', '2');
    await expect(renamed.getByRole('link')).toHaveAttribute('href', /^\/#doc=[\w-]+$/);
  });

  test('native document links keep phone actions and both themes usable', async ({ browser }) => {
    const context = await browser.newContext({
      baseURL: MARS_BASE_URL,
      hasTouch: true,
      viewport: { width: 390, height: 800 },
    });
    const page = await context.newPage();
    try {
      await page.goto(tool.path);
      await page.getByRole('button', { name: 'Toggle documents sidebar' }).tap();
      await newDoc(page, '# Phone document');
      for (const theme of ['light', 'dark']) {
        await page.evaluate((value) => document.documentElement.setAttribute('data-theme', value), theme);
        await page.getByRole('button', { name: 'Toggle documents sidebar' }).tap();
        const doc = row(page, 'Untitled');
        await doc.getByRole('button', { name: 'Actions for Untitled' }).tap();
        await expect(page.getByRole('menuitem', { name: 'Rename', exact: true })).toBeVisible();
        if (await page.evaluate(() => matchMedia('(hover: none)').matches)) {
          await expect(page.locator('.mars-menu-hint')).toBeHidden();
        }
        await page.keyboard.press('Escape');
        await doc.getByRole('link').tap();
        await expect(page.locator('#previewArticle h1')).toHaveText(/^Phone document/);
        await expect(page.getByRole('button', { name: 'Toggle documents sidebar' })).toHaveAttribute(
          'aria-expanded',
          'false',
        );
      }
    } finally {
      await context.close();
    }
  });

  test('documents sidebar background renders preserve scroll, row controls, and rename drafts', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('mars.smartNudge', '{"never":true}'));
    await page.goto(tool.path);
    await expect(page.locator('#emptyState')).toBeVisible();
    await page.locator('#importInput').setInputFiles(
      Array.from({ length: 60 }, (_, index) => ({
        name: `Note ${String(index).padStart(2, '0')}.md`,
        mimeType: 'text/markdown',
        buffer: Buffer.from(`# Note ${index}\n\nBody.`),
      })),
    );
    await expect(docRows(page)).toHaveCount(60);
    await expect(page.locator('#toast')).toContainText('Imported 60 documents');
    const first = row(page, 'Note 00');
    const tree = page.getByRole('tree', { name: 'Documents', exact: true });
    const refresh = () => page.getByRole('searchbox', { name: 'Search documents' }).dispatchEvent('input');
    for (const control of [first.getByRole('link'), first.getByRole('button', { name: 'Actions for Note 00' })]) {
      await control.focus();
      const top = await tree.evaluate((element) => {
        element.scrollTop = 700;
        return element.scrollTop;
      });
      expect(top).toBeGreaterThan(500);
      for (let update = 0; update < 3; update++) {
        await refresh();
        await expect(control).toBeFocused();
        expect(await tree.evaluate((element) => element.scrollTop)).toBe(top);
      }
    }
    const actions = first.getByRole('button', { name: 'Actions for Note 00' });
    await actions.scrollIntoViewIfNeeded();
    const box = (await actions.boundingBox())!;
    await actions.evaluate((element) => element.setAttribute('data-gesture-test', 'retained'));
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await refresh();
    await expect(actions).toHaveAttribute('data-gesture-test', 'retained');
    await page.mouse.up();
    await expect(page.getByRole('menuitem', { name: 'Rename', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await first.getByRole('link').focus();
    await page.keyboard.press('F2');
    const rename = page.getByRole('textbox', { name: 'Name', exact: true });
    await rename.fill('Rename draft');
    await rename.evaluate((element: HTMLInputElement) => element.setSelectionRange(2, 7));
    const top = await tree.evaluate((element) => {
      element.scrollTop = 700;
      return element.scrollTop;
    });
    await refresh();
    await expect(rename).toBeFocused();
    await expect(rename).toHaveValue('Rename draft');
    expect(
      await rename.evaluate((element: HTMLInputElement) => [element.selectionStart, element.selectionEnd]),
    ).toEqual([2, 7]);
    expect(await tree.evaluate((element) => element.scrollTop)).toBe(top);
    await page.keyboard.press('Escape');
    await first.getByRole('link').focus();
    await page.keyboard.press('End');
    await expect(row(page, 'Note 59').getByRole('link')).toBeFocused();
    expect(await tree.evaluate((element) => element.scrollTop)).toBeGreaterThan(700);
  });

  test('folders: create, rename, move by drag, and delete with undo', async ({ page }) => {
    await page.goto(tool.path);
    await newDoc(page, '# Plan\n\nBody.');
    await expect(row(page, 'Untitled')).toBeVisible();
    await row(page, 'Untitled').press('F2');
    await page.locator('.tree-rename').fill('Plan');
    await page.keyboard.press('Enter');
    await expect(page.locator('#docTitle')).toHaveText('Plan');

    await page.getByRole('button', { name: 'New document, folder, or import' }).click();
    await page.getByRole('menuitem', { name: 'New folder' }).click();
    await page.locator('.tree-rename').fill('RFCs');
    await page.keyboard.press('Enter');

    await row(page, 'Plan').dragTo(row(page, 'RFCs'));
    await expect(row(page, 'Plan')).toHaveAttribute('aria-level', '2');
    await expect(page.locator('#crumbs')).toHaveText('RFCs');

    await row(page, 'RFCs')
      .getByRole('button', { name: /Actions for RFCs/ })
      .click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('button', { name: 'Delete folder' }).click();
    await expect(row(page, 'Plan')).toHaveCount(0);
    await expect(page.locator('#emptyState')).toBeVisible();
    await page.locator('#toast').getByRole('button', { name: 'Undo' }).click();
    await expect(row(page, 'Plan')).toBeVisible();
    await expect(page.locator('#previewArticle h1')).toHaveText(/^Plan/);
  });

  test('sidebar options sort the tree and keep the manual order', async ({ page }) => {
    await page.goto(tool.path);
    const rename = async (from: string, to: string) => {
      await row(page, from).press('F2');
      await page.getByRole('textbox', { name: 'Name', exact: true }).fill(to);
      await page.keyboard.press('Enter');
      await expect(row(page, to)).toBeVisible();
    };
    for (const name of ['Note 10', 'Note 2', 'Alpha']) {
      await newDoc(page, `# ${name}`);
      await rename('Untitled', name);
    }
    await page.getByRole('button', { name: 'New document, folder, or import' }).click();
    await page.getByRole('menuitem', { name: 'New folder', exact: true }).click();
    await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Box');
    await page.keyboard.press('Enter');
    const topLevel = page.locator('#tree .tree-row[aria-level="1"] .tree-label');
    await expect(topLevel).toHaveText(['Note 10', 'Note 2', 'Alpha', 'Box']);

    const options = page.getByRole('button', { name: 'Sidebar options' });
    const sortBy = async (name: string) => {
      await options.click();
      await page.getByRole('menuitemradio', { name }).click();
    };
    await options.click();
    await expect(page.getByRole('menuitemradio', { name: 'Manual' })).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByRole('menuitemcheckbox', { name: 'Folders always on top' })).toBeDisabled();
    await page.keyboard.press('Escape');

    await sortBy('Name');
    await expect(topLevel).toHaveText(['Box', 'Alpha', 'Note 2', 'Note 10']);
    await rename('Alpha', 'Zulu');
    await expect(topLevel).toHaveText(['Box', 'Note 2', 'Note 10', 'Zulu']);

    await sortBy('Modification time (newest first)');
    await expect(topLevel).toHaveText(['Box', 'Zulu', 'Note 2', 'Note 10']);
    await row(page, 'Note 2').getByRole('link').click();
    await editSource(page, '# Note 2\n\nEdited.');
    await expect(topLevel).toHaveText(['Box', 'Note 2', 'Zulu', 'Note 10']);
    await page.reload();
    await expect(topLevel).toHaveText(['Box', 'Note 2', 'Zulu', 'Note 10']);
    await options.click();
    await expect(page.getByRole('menuitemradio', { name: 'Modification time (newest first)' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await page.keyboard.press('Escape');

    // A sorted view has no position between siblings, so this drop must not touch the stored order.
    await row(page, 'Note 10').dragTo(row(page, 'Zulu'));
    await row(page, 'Zulu').dragTo(row(page, 'Box'));
    await expect(row(page, 'Zulu')).toHaveAttribute('aria-level', '2');

    await sortBy('Manual');
    await expect(topLevel).toHaveText(['Note 10', 'Note 2', 'Box']);
  });

  test('documents sidebar saves initial folder and document names without a rename toast', async ({ page }) => {
    await page.goto(tool.path);
    await page.getByRole('button', { name: 'New document, folder, or import' }).click();
    await page.getByRole('menuitem', { name: 'New folder', exact: true }).click();
    await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Notes');
    await page.keyboard.press('Enter');
    await expect(row(page, 'Notes')).toBeFocused();
    await expect(page.locator('#toast')).toBeHidden();

    await row(page, 'Notes').getByRole('button', { name: 'Actions for Notes' }).click();
    await page.getByRole('menuitem', { name: 'New document', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Source' })).toHaveAttribute('aria-pressed', 'true');
    await setMarkdown(page, '# Plan\n\nOriginal body.');
    await page.keyboard.press('Escape');
    await expect(page.locator('#saveState')).toHaveText('Saved');
    // `fill` empties the title first, which ends the edit. Type over the selection as a reader does.
    const title = page.locator('#docTitle');
    await title.click();
    await title.press('ControlOrMeta+A');
    await title.pressSequentially('Project plan');
    await title.press('Enter');
    await expect(row(page, 'Project plan').getByRole('link')).toBeVisible();
    await expect(page.locator('#toast')).toBeHidden();
    await page.reload();
    await expect(title).toHaveText('Project plan');
    await expect(page.locator('#crumbs')).toHaveText('Notes');
    await expect(page.locator('#previewArticle')).toContainText('Original body.');
  });

  test('documents sidebar rename offers Undo for documents, folders, and title edits without losing text', async ({
    page,
  }) => {
    await page.goto(tool.path);
    await expect(page.locator('#emptyState')).toBeVisible();
    await page.locator('#fileInput').setInputFiles({
      name: 'Untitled.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from('# Plan\n\nOriginal body.'),
    });
    await row(page, 'Untitled').getByRole('button', { name: 'Actions for Untitled' }).click();
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Renamed document');
    await page.keyboard.press('Enter');
    await expect(page.locator('#docTitle')).toHaveText('Renamed document');
    await editSource(page, '# Plan\n\nBody edited after the rename.');
    await page.locator('#toast').getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(page.locator('#docTitle')).toHaveText('Untitled');
    await expect(page.locator('#previewArticle')).toContainText('Body edited after the rename.');

    await page.locator('#docTitle').click();
    await page.locator('#docTitle').press('ControlOrMeta+A');
    await page.locator('#docTitle').pressSequentially('Title rename');
    await page.locator('#docTitle').press('Enter');
    await expect(row(page, 'Title rename')).toBeVisible();
    const undo = page.locator('#toast').getByRole('button', { name: 'Undo', exact: true });
    await undo.focus();
    await undo.press('Enter');
    await expect(row(page, 'Untitled')).toBeVisible();

    await page.getByRole('button', { name: 'New document, folder, or import' }).click();
    await page.getByRole('menuitem', { name: 'New folder', exact: true }).click();
    await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Folder');
    await page.keyboard.press('Enter');
    await row(page, 'Untitled').dragTo(row(page, 'Folder'));
    await row(page, 'Folder').press('F2');
    await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Renamed folder');
    await page.keyboard.press('Tab');
    await expect(page.locator('#crumbs')).toHaveText('Renamed folder');
    await undo.click();
    await expect(row(page, 'Folder')).toBeVisible();
    await expect(page.locator('#crumbs')).toHaveText('Folder');
    await page.reload();
    await expect(page.locator('#docTitle')).toHaveText('Untitled');
    await expect(page.locator('#crumbs')).toHaveText('Folder');
    await expect(page.locator('#previewArticle')).toContainText('Body edited after the rename.');
  });

  test('documents sidebar rename Undo never overwrites a later rename from another tab', async ({ page, context }) => {
    await page.goto(tool.path);
    await newDoc(page, '# Shared tabs');
    await row(page, 'Untitled').press('F2');
    await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Named document');
    await page.keyboard.press('Enter');
    await row(page, 'Named document').press('F2');
    await page.getByRole('textbox', { name: 'Name', exact: true }).fill('First rename');
    await page.keyboard.press('Enter');
    await expect(row(page, 'First rename')).toBeVisible();
    const other = await context.newPage();
    await other.goto(page.url());
    await expect(other.locator('#docTitle')).toHaveText('First rename');
    await other.getByRole('button', { name: 'Actions for First rename', exact: true }).click();
    await other.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    await other.getByRole('textbox', { name: 'Name', exact: true }).fill('Later rename');
    await other.keyboard.press('Enter');
    await expect(row(page, 'Later rename')).toBeVisible();
    await page.locator('#toast').getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(page.locator('#toast')).toContainText('Nothing was undone');
    await expect(row(page, 'Later rename')).toBeVisible();
    await page.reload();
    await expect(row(page, 'Later rename')).toBeVisible();
    await other.close();
  });

  test('documents sidebar rename ignores IME confirmation and cancelled or unchanged names', async ({ page }) => {
    await page.goto(tool.path);
    await newDoc(page, '# Rename safety');
    const input = page.getByRole('textbox', { name: 'Name', exact: true });
    await row(page, 'Untitled').press('F2');
    await input.fill('研究');
    for (const event of [{ isComposing: true }, { keyCode: 229 }]) {
      await input.dispatchEvent('keydown', { key: 'Enter', bubbles: true, ...event });
      await expect(input).toBeFocused();
      await expect(page.locator('#toast').getByRole('button', { name: 'Undo', exact: true })).toBeHidden();
    }
    await input.press('Escape');
    await expect(row(page, 'Untitled')).toBeVisible();
    for (const name of ['  ', ' Untitled ']) {
      await row(page, 'Untitled').press('F2');
      await input.fill(name);
      await input.press('Enter');
      await expect(row(page, 'Untitled')).toBeVisible();
      await expect(page.locator('#toast').getByRole('button', { name: 'Undo', exact: true })).toBeHidden();
    }
  });

  test('a folder deleted during an import stays deleted', async ({ page }) => {
    // `drop/` sorts first and is large, so the import is still filling it when it is deleted.
    const dir = test.info().outputPath('library');
    await mkdir(`${dir}/drop`, { recursive: true });
    await mkdir(`${dir}/keep`, { recursive: true });
    await Promise.all(
      Array.from({ length: 200 }, (_, i) => writeFile(`${dir}/drop/note-${i}.md`, `# Drop ${i}\n\nBody.\n`)),
    );
    await writeFile(`${dir}/keep/kept.md`, '# Kept\n\nBody.\n');

    // Storage writes finish in a millisecond or two, faster than the clicks below. Slowed down,
    // the delete also lands while a document is being saved.
    await page.addInitScript(() => {
      const desc = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete')!;
      Object.defineProperty(IDBTransaction.prototype, 'oncomplete', {
        ...desc,
        set(fn: ((e: Event) => void) | null) {
          desc.set!.call(this, fn && ((e: Event) => setTimeout(() => fn.call(this, e), 20)));
        },
      });
    });
    await page.goto(tool.path);
    await expect(page.locator('html')).not.toHaveClass(/mars-boot/);
    await page.locator('#importFolderInput').setInputFiles(dir);
    await row(page, 'drop')
      .getByRole('button', { name: /Actions for drop/ })
      .click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('button', { name: 'Delete folder' }).click();

    await expect(page.locator('#toast')).toContainText('Imported 1 document · left out 200 deleted during the import', {
      timeout: 60_000,
    });
    await page.reload();
    await expect(row(page, 'drop')).toHaveCount(0);
    await expect(row(page, 'kept')).toHaveAttribute('aria-level', '3');
    await expect(page.locator('#tree .tree-row[aria-level="1"]')).toHaveCount(1);
  });

  test('a shared full link lands in "Shared with me" and comments merge back', async ({ page, context, browser }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto(tool.path);
    await newDoc(page, '# Review\n\nI disagree with warnings as the final behavior.');
    await comment(page, 'warnings as the final behavior', 'Too strong?', 'Author');
    await expect(page.locator('#tree .tree-badge')).toHaveText('1');
    const link = await copyLink(page, /^Copy full link/);
    expect(link).toMatch(/\/#name=.+&md=.+&o=.+/);

    const other = await freshContext(browser);
    const colleague = await other.newPage();
    await colleague.goto(link);
    await expect(colleague.locator('#previewArticle h1')).toHaveText(/^Review/);
    await expect(row(colleague, 'Shared with me')).toBeVisible();
    await expect(colleague.locator('#crumbs')).toHaveText('Shared with me');
    const card = colleague.locator('.cm-card');
    await card.getByRole('textbox', { name: 'Reply' }).fill('Agreed, softening it.');
    await card.getByRole('button', { name: 'Reply' }).click();
    await expect(card.locator('.cm-comment')).toHaveCount(2);
    const back = await copyLink(colleague, /^Copy full link/);
    await other.close();

    await page.goto(back);
    await expect(page.locator('#toast')).toContainText('Merged 1 new comment');
    await expect(page.locator('.cm-card .cm-comment')).toHaveCount(2);
    await expect(row(page, 'Shared with me')).toHaveCount(0);
  });

  test('HTML in a shared document, its comments, and its previous text never runs as script', async ({ page }) => {
    // Each payload sets a marker when its handler runs. `<code>` and `<kbd>` wrap raw text that
    // the Markdown parser passes through unescaped.
    const mark = (n: number) => `(window.__marsScript ??= []).push(${n})`;
    const body = (revision: string) =>
      [
        '# Hostile',
        '',
        `Quoted target text. <img src="x:" onerror="${mark(1)}">`,
        '',
        `<code><img/src="x:"/onerror="${mark(2)}"></code> and <kbd><img/src="x:"/onerror="${mark(3)}"></kbd>`,
        '',
        `<div class="su-block" data-start="0" data-end="99999" style="position:fixed;inset:0">Forged block ${revision}</div>`,
        '',
        `H<sub>2</sub>O and [a link](java&#9;script:${mark(4)}).`,
        '',
      ].join('\n');
    const thread = {
      id: '1f3a9c2e',
      quote: 'Quoted target text.',
      comments: [
        {
          id: 'a1b2c3d4',
          author: '<img src="x:" onerror="alert(1)">',
          at: '2026-10-21T09:41:00.000Z',
          body: `Note <code><img/src="x:"/onerror="${mark(5)}"></code> end.`,
        },
      ],
    };
    const text = (revision: string) => `${body(revision)}\n<!-- su-comments\n${JSON.stringify([thread])}\n-->\n`;
    const origin = `file:/tmp/hostile-${Date.now()}.md`;
    const check = async () => {
      await expect(page.locator('#previewArticle h1')).toHaveText(/^Hostile/);
      await expect(page.locator('.cm-card .cm-comment')).toHaveCount(1);
      await expect(page.locator('.cm-card')).toContainText('<img/src="x:"/onerror=');
      const facts = await page.evaluate(() => {
        const article = document.querySelector('#previewArticle')!;
        // The innermost element: the renderer wraps each block in its own `su-block` element.
        const forged = [...article.querySelectorAll('div')].find(
          (node) => node.textContent?.startsWith('Forged block') && !node.querySelector('div'),
        );
        return {
          ran: (window as { __marsScript?: number[] }).__marsScript ?? [],
          handlers: document.querySelectorAll('[onerror]').length,
          forged: forged ? [...forged.attributes].map((attribute) => attribute.name) : null,
          subscript: article.querySelector('sub')?.textContent,
          scriptLinks: [...article.querySelectorAll('a')].filter((a) => /script:/i.test(a.getAttribute('href') ?? ''))
            .length,
        };
      });
      expect(facts).toEqual({ ran: [], handlers: 0, forged: [], subscript: '2', scriptLinks: 0 });
    };
    // A fragment-only navigation does not reload the page, so each step starts from a blank page.
    const open = async (url: string) => {
      await page.goto('about:blank');
      await page.goto(url);
    };
    await open(fileLink(text('one'), origin, 'Hostile'));
    await check();
    // The same link in a temporary session uses the same policy.
    await open(`${fileLink(text('one'), `${origin}-temporary`, 'Hostile')}&t=1`);
    await expect(page.locator('#temporarySession')).toBeVisible();
    await check();
    // A second copy with new text makes the first copy the review baseline, which Review changes renders.
    await open(fileLink(text('two').replace('Quoted target text.', 'Quoted target text, revised.'), origin, 'Hostile'));
    await expect(page.locator('#changesBar')).toBeVisible();
    await page
      .locator('#previewArticle .su-diff-edit')
      .filter({ hasText: 'Quoted target text, revised.' })
      .getByRole('button', { name: 'Show before' })
      .click();
    await expect(page.locator('#diffBefore')).toContainText(/Quoted target text\.|Forged block one/);
    expect(await page.evaluate(() => (window as { __marsScript?: number[] }).__marsScript ?? [])).toEqual([]);
    expect(await page.locator('#diffBefore [onerror], #diffBefore [style*="fixed"]').count()).toBe(0);
  });

  test('a folder short link carries every document', async ({ page, context, browser }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto(tool.path);
    await newDoc(page, '# One');
    await newDoc(page, '# Two');
    await page.getByRole('button', { name: 'New document, folder, or import' }).click();
    await page.getByRole('menuitem', { name: 'New folder' }).click();
    await page.locator('.tree-rename').fill(`Batch ${Date.now()}`);
    await page.keyboard.press('Enter');
    const folder = page.locator('#tree .tree-row[data-kind="folder"]');
    for (const name of ['Untitled', 'Untitled (2)']) await row(page, name).dragTo(folder);
    await expect(page.locator('#tree .tree-row[aria-level="2"]')).toHaveCount(2);
    await folder.getByRole('button', { name: /^Actions for/ }).click();
    await page.getByRole('menuitem', { name: 'Copy link', exact: true }).click();
    const link = await (await import('./_mars_sharing')).configureCopyLink(page);
    expect(link).toMatch(/\/#s=[A-Za-z0-9_-]{16}$/);

    const other = await freshContext(browser);
    const colleague = await other.newPage();
    await colleague.goto(link);
    await expect(colleague.locator('#toast')).toContainText(/added 2 documents/);
    await expect(colleague.locator('#tree .tree-row[data-kind="doc"]')).toHaveCount(2);
    await expect(colleague.locator('#tree .tree-row[data-kind="folder"]')).toHaveCount(2);
    await other.close();
  });

  test('full document links open, and Export all downloads a zip that imports back', async ({ page, browser }) => {
    await page.goto(tool.path);
    const encoded = await page.evaluate(async () => {
      const bytes = new TextEncoder().encode('# From md\n\nHello.');
      const deflated = new Uint8Array(
        await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer(),
      );
      const out = new Uint8Array(4 + deflated.length);
      new DataView(out.buffer).setUint32(0, bytes.length, true);
      out.set(deflated, 4);
      return btoa(Array.from(out, (b) => String.fromCharCode(b)).join(''))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
    });
    await page.goto(`/#name=Plan.md&md=${encoded}`);
    await expect(page.locator('#previewArticle h1')).toHaveText(/^From md/);
    await expect(page.locator('#docTitle')).toHaveText('Plan');
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export all' }).click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^MARS documents \d{4}-\d{2}-\d{2}\.zip$/);
    const bytes = await (await import('node:fs/promises')).readFile((await file.path())!);
    expect(bytes.subarray(0, 2).toString()).toBe('PK');
    expect(bytes.includes(Buffer.from('Shared with me/Plan.md'))).toBe(true);

    // The export imports back with its folders.
    const other = await freshContext(browser);
    const restored = await other.newPage();
    await restored.goto(tool.path);
    await expect(restored.locator('#emptyState')).toBeVisible();
    await restored
      .locator('#importInput')
      .setInputFiles({ name: file.suggestedFilename(), mimeType: 'application/zip', buffer: bytes });
    await expect(restored.locator('#toast')).toContainText('Imported 1 document');
    await expect(row(restored, 'Shared with me')).toBeVisible();
    await expect(row(restored, 'Plan')).toHaveAttribute('aria-level', '2');
    await other.close();
  });

  test('stacked formats toggle from one selection, and the toolbar works by touch', async ({ page }) => {
    await page.goto(tool.path);
    await newDoc(page, 'Plain words here.');
    const source = () =>
      page.evaluate(() => (window as unknown as { __suEditorAPI: { getText(): string } }).__suEditorAPI.getText());
    await select(page, 'words');
    const toggle = async (name: string, result: string) => {
      await page.locator('#formatBar').getByRole('button', { name }).click();
      await expect.poll(source).toBe(result);
      await expect(page.locator('#formatBar')).toBeVisible();
      await expect.poll(() => page.evaluate(() => getSelection()!.toString())).toBe('words');
    };
    await toggle('Highlight', 'Plain ==words== here.');
    await toggle('Strikethrough', 'Plain ~~==words==~~ here.');
    await toggle('Highlight', 'Plain ~~words~~ here.');
    await toggle('Strikethrough', 'Plain words here.');

    // A tap on the toolbar formats the selection instead of collapsing it first.
    const touch = await page
      .context()
      .browser()!
      .newContext({
        baseURL: MARS_BASE_URL,
        hasTouch: true,
        isMobile: true,
        viewport: { width: 412, height: 800 },
      });
    const phone = await touch.newPage();
    await phone.goto(tool.path);
    await phone.getByRole('button', { name: 'Start writing' }).click();
    await setMarkdown(phone, 'Plain words here.');
    await phone.getByRole('button', { name: 'Preview', exact: true }).tap();
    await expect(phone.locator('#previewArticle p')).toHaveText('Plain words here.');
    await select(phone, 'words');
    await expect(phone.locator('#formatBar')).toBeVisible();
    await phone.locator('#formatBar').getByRole('button', { name: 'Bold' }).tap();
    await expect
      .poll(() =>
        phone.evaluate(() => (window as unknown as { __suEditorAPI: { getText(): string } }).__suEditorAPI.getText()),
      )
      .toBe('Plain **words** here.');
    await touch.close();
  });

  test('GitHub copy is a themed badge that links to the review', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto(tool.path);
    await newDoc(page, '# Notes\n\nThe cache needs a TTL.');
    const text = await copyLink(page, /^Copy for GitHub/);
    expect(text).toMatch(
      /^<a href="[^"]+\/#s=[\w-]+"><picture><source media="\(prefers-color-scheme: dark\)" srcset="[^"]+\/badge-dark\.svg"><img alt="View full review in MARS" src="[^"]+\/badge\.svg" height="28"><\/picture><\/a>$/,
    );
    for (const name of ['badge.svg', 'badge-dark.svg']) {
      const res = await page.request.get(name);
      expect(res.headers()['content-type']).toContain('image/svg+xml');
      expect(await res.text()).toContain('View full review in');
    }
  });

  test('GitHub threads copy lists open threads under a review link', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto(tool.path);
    await newDoc(page, '# Notes\n\nThe cache needs a TTL.');
    await comment(page, 'needs a TTL', 'Which TTL?');
    const text = await copyLink(page, /^Copy threads for GitHub/);
    expect(text).toMatch(/^\*\*\[Untitled\]\(.+\/#s=.+\)\*\* · review in MARS · 1 open thread/);
    expect(text).toContain('> needs a TTL');
    expect(text).toContain('Which TTL?');
  });

  test('a revised copy shows what changed, threads follow the rewrite, and Mark reviewed clears it', async ({
    page,
  }) => {
    const origin = `file:/tmp/plan-${Date.now()}.md`;
    const thread = {
      id: '1f3a9c2e',
      quote: 'warnings as the final behavior',
      comments: [{ id: 'a1b2c3d4', author: 'Reviewer', at: '2026-10-21T09:41:00.000Z', body: 'Too strong?' }],
    };
    const reply = { id: '5e6f7a8b', author: 'Agent', at: '2026-10-21T10:02:00.000Z', body: 'Queries fail closed now.' };
    await page.goto(tool.path);
    await page.evaluate(() => localStorage.setItem('su-md-author', 'Reviewer'));
    await page.goto(
      fileLink(
        `# Plan\n\nKeep this intro.\n\nI disagree with warnings as the final behavior.\n\nThis paragraph goes away.\n${threadsBlock([thread])}`,
        origin,
      ),
    );
    await expect(page.locator('#previewArticle h1')).toHaveText(/^Plan/);
    await expect(page.locator('.cm-card:not(.orphan)')).toHaveCount(1);
    await expect(page.locator('#changesBar')).toBeHidden();

    await page.goto(
      fileLink(
        `# Plan\n\nA new lead paragraph.\n\nKeep this intro.\n\nProtected queries fail closed instead of returning partial data.\n${threadsBlock([{ ...thread, comments: [...thread.comments, reply] }])}`,
        origin,
      ),
    );
    // Only the source changed since it was opened, so MARS takes it without asking.
    await expect(page.locator('#toast')).toContainText('showing what changed');
    await expect(page.locator('#changesLabel')).toHaveText('3 new changes · 1 new reply');
    await expect(page.locator('#previewArticle .su-diff-add')).toHaveCount(1);
    await expect(page.locator('#previewArticle .su-diff-edit')).toHaveCount(1);
    await expect(page.locator('#previewArticle .su-diff-del-end')).toHaveCount(1);
    await expect(page.locator('#tree .tree-dot')).toHaveCount(1);
    const card = page.locator('.cm-card');
    await expect(card).not.toHaveClass(/orphan/);
    await expect(card.locator('.cm-note')).toHaveText('Quoted text changed since your review');
    await expect(card.locator('.cm-new')).toHaveCount(1);

    const bar = page.locator('#changesBar');
    await expect(bar.getByRole('button', { name: 'Show before' })).toHaveCount(0);
    await expect(page.locator('#previewArticle .su-diff-add').getByRole('button', { name: 'Show before' })).toHaveCount(
      0,
    );
    const before = page.locator('#previewArticle .su-diff-edit').getByRole('button', { name: 'Show before' });
    await before.click();
    const beforePanel = page.getByRole('dialog', { name: 'Before your last review' });
    await expect(beforePanel).toContainText('I disagree with warnings as the final behavior.');
    await beforePanel.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(beforePanel).toBeHidden();
    await expect(before).toHaveAttribute('aria-expanded', 'false');
    const removed = page.locator('#previewArticle .su-diff-del-end').getByRole('button', { name: 'Show before' });
    await removed.click();
    await expect(beforePanel).toContainText('This paragraph goes away.');
    await page.keyboard.press('Escape');
    await expect(beforePanel).toBeHidden();
    await expect(removed).toHaveAttribute('aria-expanded', 'false');

    const compare = bar.getByRole('button', { name: 'Compare changes' });
    await compare.focus();
    await compare.press('Enter');
    const review = page.getByRole('dialog', { name: 'Compare changes' });
    await expect(review.locator('header').getByRole('button', { name: 'Close', exact: true })).toBeVisible();
    const nextChange = review.getByRole('button', { name: 'Next change' });
    await expect(nextChange).toHaveText('');
    await expect(review.getByRole('status')).toHaveText(/Change 1 of/);
    await nextChange.hover();
    await expect(page.locator('#marsTooltip')).toHaveText('Next change');
    await nextChange.press('Enter');
    await expect(review.getByRole('status')).toHaveText(/Change 2 of/);
    await review.getByRole('button', { name: 'Previous change' }).click();
    await expect(review.getByRole('status')).toHaveText(/Change 1 of/);
    await page.keyboard.press('Escape');
    await expect(review).toBeHidden();
    await expect(compare).toBeFocused();

    await page.getByRole('button', { name: 'Next change' }).click();
    await expect(page.locator('#changesLabel')).toHaveText('Added · 1 of 3 · 1 new reply');
    await page.getByRole('button', { name: 'Next change' }).click();
    await expect(page.locator('#changesLabel')).toHaveText('Edited · 2 of 3 · 1 new reply');

    const mark = page.getByRole('button', { name: 'Mark reviewed' });
    await mark.focus();
    await expect(page.locator('#marsTooltip')).toHaveText('Mark reviewed');
    await mark.press('Enter');
    // Reviewing hides the button, so its tooltip must not stay on screen.
    await expect(page.locator('#marsTooltip')).toHaveCount(0);
    await expect(page.locator('#changesBar')).toBeHidden();
    await expect(page.locator('#tree .tree-dot')).toHaveCount(0);
    // The thread re-quotes to the inserted words of the edited paragraph.
    await expect(card.locator('.cm-quote')).toHaveText(
      'Protected queries fail closed instead of returning partial data',
    );
    await expect(page.locator('#saveState')).toHaveText('Saved');
    await page.reload();
    await expect(page.locator('.cm-card')).not.toHaveClass(/orphan/);
    await expect(page.locator('#changesBar')).toBeHidden();
    await expect(page.locator('.cm-new')).toHaveCount(0);
  });

  test('review markers: long comparisons scroll only the diff and keep review controls visible', async ({
    browser,
  }) => {
    const page = await browser.newPage({ baseURL: MARS_BASE_URL, viewport: { width: 390, height: 420 } });
    const origin = 'file:/tmp/long-comparison.md';
    const name = 'Long comparison with changes at both ends';
    const block = (label: string) => Array.from({ length: 24 }, (_, i) => `${label} line ${i + 1}`).join('\n');
    const separator = Array.from({ length: 18 }, (_, i) => `Unchanged paragraph ${i + 1}.`).join('\n\n');
    const markdown = (version: string) => `${block(`${version} first`)}\n\n${separator}\n\n${block(`${version} last`)}`;

    const preview = page.locator('#previewArticle');
    await page.goto(fileLink(markdown('Previous'), origin, name));
    await expect(preview).toContainText('Previous first line 1');
    await page.goto(fileLink(markdown('Current'), origin, name));
    await expect(preview).toContainText('Current first line 1');
    const compare = page.getByRole('button', { name: 'Compare changes' });
    await compare.press('Enter');
    const review = page.getByRole('dialog', { name: 'Compare changes' });
    const diff = review.getByRole('region', { name: 'Aligned before and current source' });
    const close = review.getByRole('button', { name: 'Close', exact: true });
    const finish = review.getByRole('button', { name: 'Finish review' });
    const next = review.getByRole('button', { name: 'Next change' });
    await expect(review.getByRole('status')).toHaveText('Change 1 of 2');
    expect(await review.evaluate((dialog) => dialog.scrollTop)).toBe(0);
    expect(await review.evaluate((dialog) => dialog.scrollHeight - dialog.clientHeight)).toBe(0);
    await expect(review.getByRole('group', { name: 'Change 1' }).getByText('Keep previous')).toBeInViewport();

    const start = await diff.evaluate((element) => element.scrollTop);
    await diff.hover();
    await page.mouse.wheel(0, 160);
    await expect.poll(() => diff.evaluate((element) => element.scrollTop)).toBeGreaterThan(start);
    await expect(close).toBeInViewport({ ratio: 1 });
    await expect(finish).toBeInViewport({ ratio: 1 });

    await next.click();
    await expect(review.getByRole('status')).toHaveText('Change 2 of 2');
    await expect(review.getByRole('group', { name: 'Change 2' }).getByText('Keep previous')).toBeInViewport();
    expect(await review.evaluate((dialog) => dialog.scrollTop)).toBe(0);
    await expect(next).toBeInViewport({ ratio: 1 });
    await close.click();
    await expect(review).toBeHidden();
  });

  test('review markers: keep selected local sections while accepting the other incoming changes', async ({ page }) => {
    const origin = 'file:/tmp/review-choices.md';
    const original = '# Plan\n\nOriginal first.\n\nKeep this separator.\n\nMy second.\n\nKeep the closing.\n';
    const local = original.replace('Original first.', 'My first.');
    const incoming = original
      .replace('Original first.\n\n', '')
      .replace('My second.', 'Incoming second.')
      .concat('\nNew last line without a newline');
    const thread = {
      id: 'choices',
      quote: 'My second.',
      comments: [{ id: 'reply', body: 'Keep this reply.' }],
    };
    await page.goto(fileLink(original + threadsBlock([thread]), origin));
    await expect(page.locator('#previewArticle')).toContainText('Original first.');
    await editSource(page, local);
    await page.goto(fileLink(incoming + threadsBlock([thread]), origin));
    await page.getByRole('button', { name: 'Review changes', exact: true }).click();
    await expect(page.locator('#previewArticle')).toContainText('Incoming second.');

    const compare = page.getByRole('button', { name: 'Compare changes' });
    await compare.click();
    const dialog = page.getByRole('dialog', { name: 'Compare changes' });
    const keep = dialog.getByRole('group', { name: 'Change 1', exact: true });
    const apply = dialog.getByRole('button', { name: 'Finish review' });
    await expect(dialog.getByRole('radio', { name: 'Use current' })).toHaveCount(3);
    await expect(apply).toBeEnabled();
    await keep.getByRole('radio', { name: 'Use current' }).press('ArrowLeft');
    await expect(keep.getByRole('radio', { name: 'Keep previous' })).toBeChecked();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(page.locator('#previewArticle')).not.toContainText('My first.');

    await compare.click();
    await expect(keep.getByRole('radio', { name: 'Use current' })).toBeChecked();
    await keep.getByRole('radio', { name: 'Keep previous' }).check();
    await apply.click();
    await expect(dialog).toBeHidden();
    await expect(page.locator('#previewArticle')).toContainText('My first.');
    await expect(page.locator('#previewArticle')).toContainText('Incoming second.');
    await expect(page.locator('#previewArticle')).not.toContainText('My second.');
    await expect(page.locator('#previewArticle')).toContainText('New last line without a newline');
    const card = page.locator('.cm-card');
    await expect(card).toContainText('Keep this reply.');
    await expect(card.locator('.cm-quote')).toContainText('Incoming');
    await expect(page.locator('#changesBar')).toBeHidden();
    await page.reload();
    await expect(page.locator('#changesBar')).toBeHidden();
    await expect(page.locator('#previewArticle')).toContainText('My first.');
    await expect(card).not.toHaveClass(/orphan/);
    await expect(card).toContainText('Keep this reply.');

    await page.goto(fileLink(incoming + threadsBlock([thread]), origin));
    await expect(page.locator('#toast')).toContainText("its source hasn't changed");
    await expect(page.locator('#previewArticle')).toContainText('My first.');
    await expect(docRows(page)).toHaveCount(1);
  });

  test('review markers: insertions around an unterminated last line can be picked separately', async ({ page }) => {
    const origin = 'file:/tmp/review-eof.md';
    await page.goto(fileLink('# Title\n\nSome text', origin));
    const preview = page.locator('#previewArticle');
    await expect(preview).toContainText('Some text');
    await page.goto(fileLink('# Title\n\n@text-text\n\nSome text\n\n@after-text', origin));
    await expect(page.locator('#changesLabel')).toHaveText('2 new changes');
    await page.getByRole('button', { name: 'Compare changes' }).click();
    const review = page.getByRole('dialog', { name: 'Compare changes' });
    await expect(review.getByRole('status')).toHaveText('Change 1 of 2');
    const first = review.getByRole('group', { name: 'Change 1', exact: true });
    const second = review.getByRole('group', { name: 'Change 2', exact: true });
    await expect(first.getByRole('radio', { name: 'Use current' })).toBeChecked();
    await second.getByRole('radio', { name: 'Keep previous' }).check();
    await review.getByRole('button', { name: 'Finish review' }).click();
    await expect(review).toBeHidden();
    await expect(page.locator('#changesBar')).toBeHidden();
    await page.reload();
    await expect(preview).toContainText('@text-text');
    await expect(preview).toContainText('Some text');
    await expect(preview).not.toContainText('@after-text');
  });

  test('review markers: stale choices cannot overwrite an edit from another tab', async ({ page, context }) => {
    const origin = 'file:/tmp/stale-review-choices.md';
    await page.goto(fileLink('# Stale\n\nPrevious text.\n', origin));
    await expect(page.locator('#previewArticle')).toContainText('Previous text.');
    await page.goto(fileLink('# Stale\n\nIncoming text.\n', origin));
    await page.getByRole('button', { name: 'Compare changes' }).click();
    const dialog = page.getByRole('dialog', { name: 'Compare changes' });
    await expect(dialog.getByRole('radio', { name: 'Use current' })).toBeChecked();

    const other = await context.newPage();
    await other.goto(page.url());
    await expect(other.locator('#previewArticle')).toContainText('Incoming text.');
    await editSource(other, '# Stale\n\nEdited in another tab.\n');
    await expect(page.locator('#previewArticle')).toContainText('Edited in another tab.');
    await dialog.getByRole('button', { name: 'Finish review' }).click();
    const stale = dialog.getByRole('alert');
    await expect(stale).toHaveText('This review changed. Close the comparison and open it again.');
    await expect(page.locator('#changesBar')).toBeVisible();
    await dialog.getByRole('radio', { name: 'Keep previous' }).check();
    await dialog.getByRole('button', { name: 'Finish review' }).click();
    await expect(stale).toHaveText('This review changed. Close the comparison and open it again.');
    await page.keyboard.press('Escape');
    await page.reload();
    await expect(page.locator('#previewArticle')).toContainText('Edited in another tab.');
  });

  test('Copy for agent hands over the file, the open threads, and the reply steps', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const open = {
      id: '1f3a9c2e',
      quote: 'needs a TTL',
      comments: [{ id: 'a1b2c3d4', author: 'Oleg', at: '2026-10-21T09:41:00.000Z', body: 'Which TTL?' }],
    };
    const done = { ...open, id: '2f3a9c2e', quote: 'The cache', resolved: true };
    await page.goto(fileLink(`The cache needs a TTL.\n${threadsBlock([open, done])}`, 'file:/tmp/agent.md'));
    await expect(page.locator('.cm-card')).toHaveCount(2);
    const text = await copyLink(page, /^Copy for agent/);
    expect(text).toMatch(/^Address the 1 open review thread on \/tmp\/agent\.md\. .+\/llms\.txt$/m);
    expect(text).toContain('append one comment');
    expect(text).toContain('<!-- su-comments');
    expect(text).toContain('"id": "1f3a9c2e"');
    expect(text).not.toContain('2f3a9c2e');
  });

  test('Open and moved files update the same document after the reader confirms', async ({ page }) => {
    await page.goto(fileLink(planWith('Fourth point, first draft.'), 'file:/tmp/dl/test.md', 'test'));
    await expect(page.locator('#toast')).toContainText('Added "test"');
    await expect(page.locator('#previewArticle')).toContainText('first draft');
    // The import's last save can re-render the tree between focusing the row and the key press.
    await expect(async () => {
      if (!(await page.locator('.tree-rename').count())) await row(page, 'test').press('F2');
      await expect(page.locator('.tree-rename')).toBeVisible({ timeout: 1000 });
    }).toPass();
    await page.locator('.tree-rename').fill('test v1');
    await page.keyboard.press('Enter');

    // Open without a file handle (Firefox, or the file input): matched by content.
    await page.locator('#fileInput').setInputFiles({
      name: 'test.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from(planWith('Fourth point, second draft.')),
    });
    await expect(page.getByRole('heading', { name: 'Is this an updated copy?' })).toBeVisible();
    await page.getByRole('button', { name: 'Update document' }).click();
    await expect(page.locator('#toast')).toContainText('showing what changed');
    await expect(page.locator('#changesLabel')).toHaveText('1 new change');
    await expect(docRows(page)).toHaveCount(1);

    // The file moved: confirm once, then its new path matches directly.
    const moved = 'file:/tmp/dl/tests/test.md';
    await page.goto(fileLink(planWith('Fourth point, third draft.'), moved, 'test'));
    await page.getByRole('button', { name: 'Update document' }).click();
    await expect(page.locator('#previewArticle')).toContainText('third draft');
    await page.goto(fileLink(planWith('Fourth point, final.'), moved, 'test'));
    await expect(page.locator('#toast')).toContainText('Updated "test v1"');
    await expect(page.locator('#previewArticle')).toContainText('Fourth point, final.');
    await expect(docRows(page)).toHaveCount(1);
  });

  test('when both copies changed, MARS asks and suggests saving a copy', async ({ page }) => {
    const origin = `file:/tmp/both-${Date.now()}.md`;
    await page.goto(fileLink(planWith('Fourth point.'), origin));
    await expect(page.locator('#previewArticle')).toContainText('Fourth point.');
    await editSource(page, planWith('Fourth point, edited in MARS.'));
    await page.goto(fileLink(planWith('Fourth point, edited by the agent.'), origin));
    await expect(page.getByRole('heading', { name: 'Both copies changed' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save as a copy' })).toBeFocused();
    await page.getByRole('button', { name: 'Save as a copy' }).click();
    await expect(row(page, 'Plan (new)')).toBeVisible();
    await expect(docRows(page)).toHaveCount(2);
  });

  test('changes since opened show your edits, and Unlink forgets the source', async ({ page }) => {
    const origin = `file:/tmp/opened-${Date.now()}.md`;
    await page.goto(fileLink(planWith('Fourth point.'), origin));
    await expect(page.locator('#previewArticle')).toContainText('Fourth point.');
    await editSource(page, planWith('Fourth point, edited in MARS.'));
    await page.getByRole('button', { name: 'Document options' }).click();
    await page.getByRole('button', { name: 'Show changes since opened' }).click();
    await expect(page.locator('#changesLabel')).toHaveText('1 change since opened');
    await expect(page.locator('#previewArticle .su-diff-edit')).toHaveCount(1);
    await page.getByRole('button', { name: 'Hide changes since opened' }).click();
    await expect(page.locator('#changesBar')).toBeHidden();

    await row(page, 'Plan')
      .getByRole('button', { name: /Actions for Plan/ })
      .click();
    await page.getByRole('menuitem', { name: 'Make independent', exact: true }).click();
    await page.getByRole('button', { name: 'Make independent', exact: true }).click();
    await expect(page.locator('#toast')).toContainText('"Plan" is now an independent document');
    await page.getByRole('button', { name: 'Document options' }).click();
    await expect(page.getByRole('button', { name: 'Show changes since opened' })).toBeDisabled();
    await page.keyboard.press('Escape');

    // The source no longer maps to this document; a look-alike still asks first.
    await page.goto(fileLink(planWith('Fourth point.'), origin));
    await page.getByRole('button', { name: 'Add as new' }).click();
    await expect(docRows(page)).toHaveCount(2);
  });

  test('search matches document text, and smart search is offered at six documents', async ({ page }) => {
    await page.goto(tool.path);
    await page.getByRole('button', { name: 'Document options' }).click();
    // Chromium has linked files, so the live-reload option shows, off by default.
    await expect(page.getByLabel(/Reload linked files automatically/)).not.toBeChecked();
    await page.keyboard.press('Escape');

    const files = Array.from({ length: 6 }, (_, i) => ({
      name: `note-${i + 1}.md`,
      mimeType: 'text/markdown',
      buffer: Buffer.from(
        i === 5
          ? `# Note 6\n\nPlain words.\n${threadsBlock([{ id: 't1', quote: 'Plain words', comments: [{ id: 'c1', author: 'Oleg', at: '2026-10-21T09:00:00.000Z', body: 'Rotate the keys quarterly.' }] }])}`
          : `# Note ${i + 1}\n\n${i === 3 ? 'The cache needs a TTL before launch.' : 'Plain words.'}\n`,
      ),
    }));
    await page.locator('#importInput').setInputFiles(files);
    await expect(page.locator('#toast')).toContainText('Imported 6 documents');
    const nudge = page.locator('#smartNudge');
    await expect(nudge).toBeVisible();
    await expect(nudge).toContainText('Search by meaning');
    await nudge.getByRole('button', { name: 'Not now' }).click();
    await expect(nudge).toBeHidden();
    await page.reload();
    await expect(docRows(page)).toHaveCount(6);
    await page.waitForTimeout(2000);
    await expect(nudge).toBeHidden();

    await page.getByRole('searchbox', { name: 'Search documents' }).fill('ttl');
    await expect(docRows(page)).toHaveCount(1);
    await expect(page.locator('#tree .tree-snippet')).toHaveText('The cache needs a TTL before launch.');
    await docRows(page).click();
    await expect(page.locator('#findBar')).toBeVisible();
    await expect(page.locator('#findInput')).toHaveValue('ttl');
    await expect(page.locator('#findCount')).toHaveText('1/1');

    // Review comments are searched too.
    await page.getByRole('searchbox', { name: 'Search documents' }).fill('quarterly');
    await expect(docRows(page)).toHaveCount(1);
    await expect(page.locator('#tree .tree-snippet')).toHaveText(
      'Comment on “Plain words”: Rotate the keys quarterly.',
    );

    await page.getByRole('button', { name: 'Smart search' }).click();
    await expect(page.getByRole('heading', { name: 'Turn on smart search' })).toBeVisible();
    await expect(page.getByRole('radio')).toHaveCount(2);
    await expect(page.getByRole('radio', { name: /Best speed/ })).toBeChecked();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('button', { name: 'Smart search' })).toHaveAttribute('aria-pressed', 'false');
  });

  for (const version of [1, 2]) {
    test(`previous UI opens database version ${version} without changing its schema or stored data`, async ({
      page,
    }) => {
      await page.route('**/rollback-storage-fixture', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Existing browser storage</title>' }),
      );
      await page.goto('/rollback-storage-fixture');
      await page.evaluate(async (version) => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open('mars', version);
          request.onupgradeneeded = () => {
            request.result.createObjectStore('nodes', { keyPath: 'id' });
            request.result.createObjectStore('docs');
            request.result.createObjectStore('meta');
            if (version === 2) request.result.createObjectStore('reviews');
          };
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const stores = version === 2 ? ['nodes', 'docs', 'meta', 'reviews'] : ['nodes', 'docs', 'meta'];
        const tx = db.transaction(stores, 'readwrite');
        tx.objectStore('nodes').put({
          id: 'existing',
          kind: 'doc',
          name: 'Existing notes',
          parentId: null,
          order: 0,
          createdAt: 1,
          updatedAt: 1,
          originId: 'original',
        });
        tx.objectStore('docs').put('# Existing notes\n\nKeep the original document.', 'existing');
        tx.objectStore('meta').put('existing', 'lastDoc');
        if (version === 2) tx.objectStore('reviews').put({ preserved: 'Review history stays untouched.' }, 'existing');
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      }, version);
      await page.goto('/');
      await expect(page.locator('#previewArticle')).toContainText('Keep the original document.');
      await expect(row(page, 'Existing notes')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Review', exact: true })).toHaveCount(0);
      await page.getByRole('button', { name: 'Source', exact: true }).click();
      await setMarkdown(page, '# Existing notes\n\nEdits still save after rollback.');
      await page.getByRole('button', { name: 'Preview', exact: true }).click();
      await expect(page.locator('#saveState')).toHaveText('Saved');
      await page.reload();
      await expect(page.locator('#previewArticle')).toContainText('Edits still save after rollback.');
      const storage = await page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve) => {
          const request = indexedDB.open('mars');
          request.onsuccess = () => resolve(request.result);
        });
        const result = { version: db.version, stores: [...db.objectStoreNames], history: undefined as unknown };
        if (db.objectStoreNames.contains('reviews')) {
          result.history = await new Promise((resolve) => {
            const request = db.transaction('reviews').objectStore('reviews').get('existing');
            request.onsuccess = () => resolve(request.result);
          });
        }
        db.close();
        return result;
      });
      expect(storage.version).toBe(version);
      expect(storage.stores).toEqual(version === 2 ? ['docs', 'meta', 'nodes', 'reviews'] : ['docs', 'meta', 'nodes']);
      if (version === 2) expect(storage.history).toEqual({ preserved: 'Review history stays untouched.' });
    });
  }
});
