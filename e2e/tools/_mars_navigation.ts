import type { Page } from '@playwright/test';
import { expect } from '@playwright/test';

import { test } from './_mars_test';

const documentRow = (page: Page, name: string) =>
  page.locator('#tree .tree-row').filter({ has: page.getByRole('link', { name, exact: true }) });

async function library(page: Page, path: string) {
  await page.goto(path);
  await expect(page.locator('#emptyState')).toBeVisible();
  await page.locator('#importInput').setInputFiles(
    ['C', 'A', 'B'].map((name) => ({
      name: `${name}.md`,
      mimeType: 'text/markdown',
      buffer: Buffer.from(`# ${name}\n\nReview ${name}.\n\n| Name | State |\n| --- | --- |\n| Alice | Ready |`),
    })),
  );
  await expect(page.locator('#tree .tree-row[data-kind="doc"]')).toHaveCount(3);
  await expect(page.locator('#toast')).toContainText('Imported 3 documents');
}

async function open(page: Page, name: string) {
  await documentRow(page, name).getByRole('link').click();
  await expect(page.locator('#docTitle')).toHaveText(name);
  await page.locator('#previewArticle p').first().click();
}

/** Shared browser coverage for Preview navigation and the widgets that retain their own keys. */
export function documentNavigationTests(path: string) {
  test('documents sidebar Preview navigation follows visible order and stops at the ends', async ({ page }) => {
    await library(page, path);
    await open(page, 'C');
    const previous = page.getByRole('button', { name: 'Previous document', exact: true });
    const next = page.getByRole('button', { name: 'Next document', exact: true });
    await expect(previous).toHaveAttribute('aria-disabled', 'true');
    await expect(next).toHaveAttribute('aria-keyshortcuts', 'ArrowRight');
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('#docTitle')).toHaveText('C');
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#docTitle')).toHaveText('A');
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#docTitle')).toHaveText('B');
    await expect(next).toHaveAttribute('aria-disabled', 'true');
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#docTitle')).toHaveText('B');
    await previous.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('#docTitle')).toHaveText('A');
    await expect(previous).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('#docTitle')).toHaveText('C');
    await expect(previous).toBeFocused();
    await expect(previous).toHaveAttribute('aria-disabled', 'true');
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#docTitle')).toHaveText('A');
    await expect(page.locator('#documentNavigationStatus')).toHaveText('A');

    await page.getByRole('button', { name: 'Toggle documents sidebar' }).click();
    await next.click();
    await expect(page.locator('#docTitle')).toHaveText('B');
    await expect(page.getByRole('button', { name: 'Toggle documents sidebar' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await page.evaluate(() => {
      document.getElementById('previousDocument')!.click();
      document.getElementById('previousDocument')!.click();
    });
    await expect(page.locator('#docTitle')).toHaveText('A');
    await expect(previous).toHaveAttribute('aria-disabled', 'false');
  });

  test('documents sidebar Preview navigation respects collapsed folders, sorting, and search', async ({ page }) => {
    await library(page, path);
    await page.getByRole('button', { name: 'New document, folder, or import' }).click();
    await page.getByRole('menuitem', { name: 'New folder', exact: true }).click();
    await page.locator('.tree-rename').fill('Nested');
    await page.keyboard.press('Enter');
    const folder = page.locator('#tree .tree-row[data-kind="folder"]');
    await documentRow(page, 'A').getByRole('link').dragTo(folder);
    await expect(documentRow(page, 'A')).toHaveAttribute('aria-level', '2');
    await folder.click();
    await expect(folder).toHaveAttribute('aria-expanded', 'false');
    await open(page, 'B');
    await expect(page.getByRole('button', { name: 'Next document', exact: true })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('#docTitle')).toHaveText('C');
    await folder.click();
    await page.getByRole('button', { name: 'Sidebar options' }).click();
    await page.getByRole('menuitemradio', { name: 'Name', exact: true }).click();
    await open(page, 'A');
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#docTitle')).toHaveText('B');
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#docTitle')).toHaveText('C');

    const search = page.getByRole('searchbox', { name: 'Search documents' });
    await search.fill('Review');
    await expect(page.locator('#tree .tree-row.result')).toHaveCount(3);
    await open(page, 'A');
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#docTitle')).toHaveText('B');
    await expect(page.locator('#findInput')).toHaveValue('review');
    await search.fill('Review A');
    await expect(page.locator('#tree .tree-row.result')).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Previous document', exact: true })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await expect(page.getByRole('button', { name: 'Next document', exact: true })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  test('documents sidebar Preview navigation preserves editing, selections, overlays, and widget keys', async ({
    page,
  }) => {
    await library(page, path);
    await open(page, 'A');
    const title = page.locator('#docTitle');
    const dispatch = (selector: string, options: Record<string, unknown> = {}) =>
      page.locator(selector).evaluate((element, init) => {
        return element.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true, ...init }),
        );
      }, options);
    for (const modifier of ['shiftKey', 'ctrlKey', 'metaKey', 'altKey', 'isComposing']) {
      expect(await dispatch('body', { [modifier]: true })).toBe(true);
      await expect(title).toHaveText('A');
    }
    expect(await dispatch('body', { key: 'ArrowDown' })).toBe(true);
    expect(await dispatch('#sbFilter')).toBe(true);
    await documentRow(page, 'A').getByRole('link').focus();
    await page.keyboard.press('ArrowDown');
    await expect(documentRow(page, 'B').getByRole('link')).toBeFocused();
    await expect(title).toHaveText('A');

    await page.locator('#previewArticle p').first().click();
    await page.evaluate(() => {
      const range = document.createRange();
      range.selectNodeContents(document.querySelector('#previewArticle p')!);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
    });
    expect(await dispatch('body')).toBe(true);
    await expect(title).toHaveText('A');
    await page.evaluate(() => getSelection()!.removeAllRanges());
    await page.getByRole('button', { name: 'Document options', exact: true }).click();
    expect(await dispatch('body')).toBe(true);
    await expect(title).toHaveText('A');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Privacy', exact: true }).click();
    expect(await dispatch('body')).toBe(true);
    await page.keyboard.press('Escape');
    await documentRow(page, 'A').getByRole('button', { name: 'Actions for A' }).click();
    expect(await dispatch('body')).toBe(true);
    await page.keyboard.press('Escape');

    // Even read-only/native horizontal scrollers and diagram widgets retain their arrows.
    await page.locator('#previewArticle').evaluate((article) => {
      for (const [tag, className] of [
        ['pre', ''],
        ['div', 'su-diagram'],
        ['figure', 'su-mermaid'],
      ]) {
        const element = document.createElement(tag);
        element.className = className;
        element.textContent = 'Navigation guard';
        article.append(element);
      }
    });
    for (const selector of ['#previewArticle pre', '#previewArticle .su-diagram', '#previewArticle .su-mermaid']) {
      expect(await dispatch(selector)).toBe(true);
    }
    await page.locator('#previewArticle td').first().click();
    await page.locator('#previewArticle td').first().focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#previewArticle td.su-table-selected')).toHaveText('Ready');
    await expect(title).toHaveText('A');

    await page.getByRole('button', { name: 'Source', exact: true }).click();
    await expect(page.getByRole('group', { name: 'Document navigation' })).toBeHidden();
    expect(await dispatch('body')).toBe(true);
    await expect(title).toHaveText('A');
    await page.waitForFunction(() => !!(window as { __suEditorAPI?: unknown }).__suEditorAPI);
    await page.evaluate(() => {
      (window as unknown as { __suEditorAPI: { setText(text: string): void } }).__suEditorAPI.setText(
        '# A\n\nSaved before navigation.',
      );
    });
    await page.getByRole('button', { name: 'Preview', exact: true }).click();
    await page.getByRole('button', { name: 'Next document', exact: true }).click();
    await expect(title).toHaveText('B');
    await page.getByRole('button', { name: 'Previous document', exact: true }).click();
    await expect(page.locator('#previewArticle')).toContainText('Saved before navigation.');
  });

  test('documents sidebar Preview navigation controls work on phones in both themes', async ({ page }) => {
    await library(page, path);
    await open(page, 'C');
    await page.setViewportSize({ width: 390, height: 800 });
    for (const theme of ['light', 'dark']) {
      await page.evaluate((value) => document.documentElement.setAttribute('data-theme', value), theme);
      await page.getByRole('button', { name: 'Next document', exact: true }).click();
      await expect(page.locator('#docTitle')).toHaveText('A');
      await page.getByRole('button', { name: 'Previous document', exact: true }).click();
      await expect(page.locator('#docTitle')).toHaveText('C');
      await expect(page.getByRole('button', { name: 'Toggle documents sidebar' })).toHaveAttribute(
        'aria-expanded',
        'false',
      );
      expect(await page.locator('.mars-main').evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
        false,
      );
    }
  });
}
