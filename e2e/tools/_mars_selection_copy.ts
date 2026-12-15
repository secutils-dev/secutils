import type { Page } from '@playwright/test';
import { expect, test } from '@playwright/test';

type CopyWindow = Window & { __selectionCopies?: string[]; __selectionCopyDenied?: boolean };

async function captureClipboard(page: Page) {
  await page.addInitScript(() => {
    const target = window as CopyWindow;
    target.__selectionCopies = [];
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (text: string) => {
          if (target.__selectionCopyDenied) throw new DOMException('Permission denied', 'NotAllowedError');
          target.__selectionCopies!.push(text);
        },
      },
    });
  });
}

async function selectContents(page: Page, selector: string) {
  await page.locator(selector).evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  });
  await expect(page.locator('#formatBar')).toBeVisible();
}

async function selectPart(
  page: Page,
  from: { selector: string; text: string; offset: number },
  to: { selector: string; text: string; offset: number },
) {
  await page.evaluate(
    ({ from, to }) => {
      const point = (value: typeof from): [Text, number] => {
        const element = document.querySelector(value.selector)!;
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        const nodes: Text[] = [];
        let content = '';
        for (let node; (node = walker.nextNode());) {
          const text = node as Text;
          nodes.push(text);
          content += text.data;
        }
        const match = content.indexOf(value.text);
        if (match < 0) throw new Error(`Missing selected text: ${value.text}`);
        let offset = match + value.offset;
        for (const text of nodes) {
          if (offset <= text.length) return [text, offset];
          offset -= text.length;
        }
        throw new Error('Selection offset outside text');
      };
      const range = document.createRange();
      range.setStart(...point(from));
      range.setEnd(...point(to));
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
    },
    { from, to },
  );
  await expect(page.locator('#formatBar')).toBeVisible();
}

const copied = (page: Page) => page.evaluate(() => (window as CopyWindow).__selectionCopies!.at(-1));
const source = (page: Page) =>
  page.evaluate(() => (window as unknown as { __suEditorAPI: { getText(): string } }).__suEditorAPI.getText());

/** Selection-copy regressions use the actual preview ranges and the existing MARS document loader. */
export function selectionCopyTests(load: (page: Page, markdown: string) => Promise<void>) {
  test.describe('selection toolbar copying', () => {
    test('copy glyphs stay centered with a Markdown mark inside the front copy square', async ({ page }) => {
      await load(page, '# Icon alignment\n\nSelected words.');
      for (const theme of ['light', 'dark']) {
        await page.evaluate((value) => document.documentElement.setAttribute('data-theme', value), theme);
        for (const width of [1280, 390, 320]) {
          await page.setViewportSize({ width, height: 800 });
          for (const fontSize of [14, 20]) {
            await page.locator('#formatBar').evaluate((bar, size) => {
              for (const button of bar.querySelectorAll('button')) button.style.fontSize = `${size}px`;
            }, fontSize);
            await selectContents(page, '#previewArticle p');
            for (const name of ['Copy text', 'Copy source', 'Comment']) {
              const button = page.locator('#formatBar').getByRole('button', { name, exact: true });
              const { outer, glyph } = await button.evaluate((element) => ({
                outer: element.getBoundingClientRect().toJSON(),
                glyph: element.querySelector('svg')!.getBoundingClientRect().toJSON(),
              }));
              expect(glyph.x + glyph.width / 2).toBeCloseTo(outer.x + outer.width / 2, 2);
              expect(glyph.y + glyph.height / 2).toBeCloseTo(outer.y + outer.height / 2, 2);
              await expect(button.locator('svg')).toHaveAttribute('aria-hidden', 'true');
            }
            const mark = page.locator('#formatBar [data-copy-selection="source"] .mars-markdown-mark');
            const bounds = await mark.evaluate((element) => {
              const { x, y, width, height } = (element as SVGGraphicsElement).getBBox();
              return { x, y, width, height };
            });
            expect(bounds).toEqual({ x: 6.5, y: 4.25, width: 7, height: 3.5 });
            await expect(mark.locator('path')).toHaveCount(2);
          }
        }
      }
    });

    test('copies complete mixed blocks as text or unchanged Markdown without comment limits', async ({ page }) => {
      await captureClipboard(page);
      const md = [
        '# Selection copies',
        '**Bold** and [a link](https://example.com). Unicode: ✓ 🚀.',
        '> [!NOTE]\n> Quoted *words*.',
        '- Parent\n  - Child `code`\n  - Sibling',
        '```js\nconst value = "literal **markers**";\n```',
        '| Key | Value |\n| --- | --- |\n| **A** | `B` |',
        'Long selected text. '.repeat(150),
        'Last paragraph.',
      ].join('\n\n');
      await load(page, md);
      await selectContents(page, '#previewArticle');
      const selected = await page.evaluate(() => getSelection()!.toString());
      const bar = page.locator('#formatBar');
      await expect(bar.getByRole('button')).toHaveCount(4);
      await bar.getByRole('button', { name: 'Copy text', exact: true }).click();
      await expect(page.locator('#toast')).toHaveText('Copied text');
      expect(await copied(page)).toBe(selected);
      await bar.getByRole('button', { name: 'Copy source', exact: true }).click();
      await expect(page.locator('#toast')).toHaveText('Copied source');
      expect(await copied(page)).toBe(md);
      expect(await source(page)).toBe(md);
      await expect(bar).toBeVisible();
    });

    test('partial endpoints exclude unselected prose and keep the intervening Markdown', async ({ page }) => {
      await captureClipboard(page);
      const md = '# Partial\n\nBefore: first **bold** end.\n\n```text\nintervening code\n```\n\nLast *words* after.';
      await load(page, md);
      await selectPart(
        page,
        { selector: '#previewArticle p', text: 'Before: first ', offset: 'Before: '.length },
        { selector: '#previewArticle .su-block:last-child p', text: 'words', offset: 'words'.length },
      );
      await page.locator('#formatBar').getByRole('button', { name: 'Copy source', exact: true }).click();
      await expect(page.locator('#toast')).toHaveText('Copied source');
      expect(await copied(page)).toBe('first **bold** end.\n\n```text\nintervening code\n```\n\nLast *words*');
      expect(await source(page)).toBe(md);
    });

    test('single inline and table-cell selections retain their source syntax', async ({ page }) => {
      await captureClipboard(page);
      await load(
        page,
        '# Inline\n\nBefore **formatted words** after.\n\n| Key | Value |\n| --- | --- |\n| **A** | `B` |',
      );
      for (const [selector, expected] of [
        ['#previewArticle p strong', '**formatted words**'],
        ['#previewArticle td:first-child', '**A**'],
        ['#previewArticle td:last-child', '`B`'],
      ]) {
        await selectContents(page, selector);
        await page.locator('#formatBar').getByRole('button', { name: 'Copy source', exact: true }).click();
        await expect(page.locator('#toast')).toHaveText('Copied source');
        expect(await copied(page)).toBe(expected);
      }
    });

    test('a trailing next-block boundary and reversed selection keep only the selected source', async ({ page }) => {
      await captureClipboard(page);
      const md = '# Boundaries\n\nRepeated **words**.\n\nRepeated **words**.\n\nAfter.';
      await load(page, md);
      await page.evaluate(() => {
        const paragraphs = document.querySelectorAll('#previewArticle p');
        getSelection()!.setBaseAndExtent(paragraphs[1], 0, paragraphs[0], 0);
      });
      await expect(page.locator('#formatBar')).toBeVisible();
      await page.locator('#formatBar').getByRole('button', { name: 'Copy source', exact: true }).click();
      await expect(page.locator('#toast')).toHaveText('Copied source');
      expect(await copied(page)).toBe('Repeated **words**.');
      expect(await source(page)).toBe(md);
    });

    for (const code of ['```same\nsame\nline **literal**\nlast\n```', '    same\n    line **literal**\n    last']) {
      test(`partial ${code.startsWith('```') ? 'fenced' : 'indented'} code selections copy literal source`, async ({
        page,
      }) => {
        await captureClipboard(page);
        await load(page, `# Code\n\n${code}\n\nAfter.`);
        const selector = '#previewArticle pre code',
          text = 'line **literal**';
        await selectPart(page, { selector, text, offset: 0 }, { selector, text, offset: text.length });
        await page.locator('#formatBar').getByRole('button', { name: 'Copy source', exact: true }).click();
        await expect(page.locator('#toast')).toHaveText('Copied source');
        expect(await copied(page)).toBe(text);
        await selectContents(page, selector);
        await page.locator('#formatBar').getByRole('button', { name: 'Copy source', exact: true }).click();
        await expect(page.locator('#toast')).toHaveText('Copied source');
        expect(await copied(page)).toBe(code);
      });
    }

    test('generated alert titles still offer both copies and map to the Markdown directive', async ({ page }) => {
      await captureClipboard(page);
      await load(page, '# Alert\n\n> [!NOTE]\n> Body **words**.');
      await selectContents(page, '#previewArticle .markdown-alert-title');
      await page.locator('#formatBar').getByRole('button', { name: 'Copy source', exact: true }).click();
      await expect(page.locator('#toast')).toHaveText('Copied source');
      expect(await copied(page)).toBe('> [!NOTE]');
    });

    test('keyboard focus retains the selection, supports retry, and returns safely on Escape', async ({ page }) => {
      await captureClipboard(page);
      const md = '# Keyboard\n\n**Selected words**.';
      await load(page, md);
      await selectContents(page, '#previewArticle p');
      const bar = page.locator('#formatBar');
      await bar.getByRole('button', { name: 'Copy text', exact: true }).focus();
      await page.keyboard.press('ArrowRight');
      const button = bar.getByRole('button', { name: 'Copy source', exact: true });
      await expect(button).toBeFocused();
      await page.evaluate(() => {
        getSelection()!.removeAllRanges();
        (window as CopyWindow).__selectionCopyDenied = true;
      });
      await button.press('Enter');
      await expect(page.locator('#toast')).toHaveText('Failed to copy');
      await expect(button).toBeFocused();
      await page.evaluate(() => {
        (window as CopyWindow).__selectionCopyDenied = false;
      });
      await button.press('Enter');
      await expect(page.locator('#toast')).toHaveText('Copied source');
      expect(await copied(page)).toBe('**Selected words**.');
      await expect(button).toBeFocused();
      expect(await source(page)).toBe(md);
      await page.keyboard.press('Escape');
      await expect(bar).toBeHidden();
      await expect(page.locator('#previewArticle')).toBeFocused();
    });

    test('Chromium writes selection source to the real clipboard', async ({ page, context, browserName }) => {
      test.skip(browserName !== 'chromium', 'Playwright clipboard permissions are Chromium-only.');
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      const md = '# Clipboard\n\nFirst **block**.\n\nSecond `block`.';
      await load(page, md);
      await selectContents(page, '#previewArticle');
      await page.locator('#formatBar').getByRole('button', { name: 'Copy source', exact: true }).click();
      await expect(page.locator('#toast')).toHaveText('Copied source');
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(md);
    });
  });

  test.describe('selection toolbar deletion', () => {
    const deleteButton = (page: Page) =>
      page.locator('#formatBar').getByRole('button', { name: 'Delete selected blocks', exact: true });

    test('one block keeps the button hidden; several blocks delete as one undoable edit', async ({ page }) => {
      const md = '# Delete\n\nFirst **block**.\n\n[ref]: https://example.com\n\nSecond block.\n\nThird block.';
      await load(page, md);
      await selectContents(page, '#previewArticle .su-block:nth-child(2) p');
      await expect(deleteButton(page)).toBeHidden();
      await page.keyboard.press('Delete');
      expect(await source(page)).toBe(md);
      await selectPart(
        page,
        { selector: '#previewArticle .su-block:nth-child(2) p', text: 'block', offset: 2 },
        { selector: '#previewArticle .su-block:nth-child(4) p', text: 'Second', offset: 3 },
      );
      await expect(deleteButton(page)).toBeVisible();
      await deleteButton(page).click();
      await expect(page.locator('#toast')).toContainText('2 blocks deleted');
      await expect.poll(() => source(page)).toBe('# Delete\n\n[ref]: https://example.com\n\nThird block.');
      await expect(page.locator('#formatBar')).toBeHidden();
      await page.locator('#toast').getByRole('button', { name: 'Undo' }).click();
      await expect.poll(() => source(page)).toBe(md);
    });

    for (const key of ['Delete', 'Backspace']) {
      test(`${key} deletes the selected blocks, including a table with its layout comment`, async ({ page }) => {
        const md =
          '# Keys\n\nBefore.\n\n<!-- su-table {"v":1,"cols":[0.25,0.75]} -->\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\nAfter.';
        await load(page, md);
        await selectPart(
          page,
          { selector: '#previewArticle p', text: 'Before.', offset: 0 },
          { selector: '#previewArticle table', text: '2', offset: 1 },
        );
        await page.keyboard.press(key);
        await expect.poll(() => source(page)).toBe('# Keys\n\nAfter.');
        await page.keyboard.press('ControlOrMeta+z');
        await expect.poll(() => source(page)).toBe(md);
      });
    }

    test('a selection inside one list deletes the touched items and keeps the rest', async ({ page }) => {
      await load(page, '# List\n\n- one\n- two\n  - nested\n- three\n\nAfter.');
      await selectPart(
        page,
        { selector: '#previewArticle li:nth-child(1)', text: 'one', offset: 1 },
        { selector: '#previewArticle li:nth-child(2)', text: 'nested', offset: 2 },
      );
      await deleteButton(page).click();
      await expect(page.locator('#toast')).toContainText('2 items deleted');
      await expect.poll(() => source(page)).toBe('# List\n\n- three\n\nAfter.');
    });

    test('keyboard focus on the toolbar keeps the selection for deletion', async ({ page }) => {
      await load(page, '# Focus\n\nOne.\n\nTwo.\n\nThree.');
      await selectContents(page, '#previewArticle');
      const bar = page.locator('#formatBar');
      await bar.getByRole('button', { name: 'Copy text', exact: true }).focus();
      await page.keyboard.press('End');
      await expect(deleteButton(page)).toBeFocused();
      await page.keyboard.press('Enter');
      await expect.poll(() => source(page)).toBe('');
    });
  });

  test.describe('selection toolbar deletion by touch', () => {
    test.use({ hasTouch: true });
    test('the delete button works on a narrow touch viewport', async ({ page }) => {
      await load(page, '# Touch\n\nOne.\n\nTwo.\n\nKeep.');
      await page.setViewportSize({ width: 390, height: 800 });
      await selectPart(
        page,
        { selector: '#previewArticle .su-block:nth-child(2) p', text: 'One.', offset: 0 },
        { selector: '#previewArticle .su-block:nth-child(3) p', text: 'Two.', offset: 4 },
      );
      const button = page.locator('#formatBar').getByRole('button', { name: 'Delete selected blocks', exact: true });
      const box = await button.boundingBox();
      expect(box!.width).toBeGreaterThanOrEqual(44);
      await button.tap();
      await expect.poll(() => source(page)).toBe('# Touch\n\nKeep.');
    });
  });

  test.describe('selection toolbar copying by touch', () => {
    test.use({ hasTouch: true });
    test('both copy buttons retain the selected text on a narrow touch viewport', async ({ page }) => {
      await captureClipboard(page);
      await load(page, '# Touch\n\n**Touch** selection.');
      await page.setViewportSize({ width: 390, height: 800 });
      await selectContents(page, '#previewArticle p');
      for (const [name, expected] of [
        ['Copy text', 'Touch selection.'],
        ['Copy source', '**Touch** selection.'],
      ]) {
        await page.locator('#formatBar').getByRole('button', { name, exact: true }).tap();
        await expect(page.locator('#toast')).toHaveText(name === 'Copy text' ? 'Copied text' : 'Copied source');
        expect(await copied(page)).toBe(expected);
        await expect(page.locator('#formatBar')).toBeVisible();
      }
    });
  });
}
