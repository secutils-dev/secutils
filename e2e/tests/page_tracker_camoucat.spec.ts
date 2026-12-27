import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from '@playwright/test';

import { ensureUserAndLogin } from '../helpers';

// These tests exercise the *real* Camoucat extraction path end-to-end: a page
// tracker is created with `target.engine = { type: 'camoucat' }`, then "Update"
// is clicked in the UI which makes Retrack connect to the Camoucat (Firefox)
// browser over the WebSocket endpoint and run the Playwright extractor script.
// Nothing is mocked - this is exactly the path a `playwright-core` bump can break.
//
// To tell Camoucat (Gecko) apart from a silent Chromium fallback we probe a
// rendering-engine-specific CSS feature: `-moz-appearance` is only recognized by
// Gecko, so `CSS.supports('-moz-appearance', 'none')` is `true` on Camoucat and
// `false` on Chromium. Using a `data:` URL keeps the tests free of any external
// network dependency.

const GECKO_PROBE_EXTRACTOR = `export async function execute(page) {
  await page.goto('data:text/html,<title>Camoucat%20E2E</title><body>ok</body>');
  const gecko = await page.evaluate(() => CSS.supports('-moz-appearance', 'none'));
  return 'CAMOUCAT_PROBE gecko=' + gecko;
}`;

const TITLE_EXTRACTOR = `export async function execute(page) {
  await page.goto('data:text/html,<title>CamoucatTitleMarker42</title><body>ok</body>');
  return '## ' + (await page.title());
}`;

async function createPageTracker(
  request: APIRequestContext,
  name: string,
  extractor: string,
  engine?: 'camoucat' | 'chromium',
) {
  const res = await request.post('/api/web_scraping/page_trackers', {
    data: {
      name,
      config: { revisions: 3 },
      target: { extractor, ...(engine ? { engine: { type: engine } } : {}) },
    },
  });
  expect(res.ok()).toBeTruthy();
}

async function fetchLatestRevision(page: Page, trackerName: string) {
  await page.goto('/ws/web_scraping__page');
  const trackerRow = page.getByRole('row').filter({ has: page.getByRole('cell', { name: trackerName }) });
  await expect(trackerRow).toBeVisible({ timeout: 15000 });

  await trackerRow.getByRole('button', { name: 'Show history' }).click();

  const updateButton = page.getByRole('button', { name: 'Update', exact: true });
  await expect(updateButton).toBeVisible({ timeout: 15000 });
  await updateButton.click();
}

test.describe.serial('Page Tracker - Camoucat engine', () => {
  test.beforeEach(async ({ request, page }) => {
    // Real browser extraction (especially first Camoucat launch) is slow.
    test.setTimeout(120_000);
    await ensureUserAndLogin(request, page);
  });

  test('runs the extractor on the Camoucat (Gecko) engine', async ({ page }) => {
    await createPageTracker(page.request, 'Camoucat Gecko Probe', GECKO_PROBE_EXTRACTOR, 'camoucat');
    await fetchLatestRevision(page, 'Camoucat Gecko Probe');

    // Camoucat is Firefox/Gecko based, so the -moz- feature query is supported.
    await expect(page.getByText('gecko=true')).toBeVisible({ timeout: 90000 });
  });

  test('extracts the page title via the Camoucat engine', async ({ page }) => {
    await createPageTracker(page.request, 'Camoucat Title Probe', TITLE_EXTRACTOR, 'camoucat');
    await fetchLatestRevision(page, 'Camoucat Title Probe');

    await expect(page.getByText('CamoucatTitleMarker42', { exact: false })).toBeVisible({ timeout: 90000 });
  });

  test('Chromium engine does not report the Gecko-only feature (probe is meaningful)', async ({ page }) => {
    // Sanity check that the Gecko discriminator above is not a false positive:
    // the same probe on the default Chromium engine must report gecko=false.
    await createPageTracker(page.request, 'Chromium Gecko Probe', GECKO_PROBE_EXTRACTOR);
    await fetchLatestRevision(page, 'Chromium Gecko Probe');

    await expect(page.getByText('gecko=false')).toBeVisible({ timeout: 90000 });
  });
});
