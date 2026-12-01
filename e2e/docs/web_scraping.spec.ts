import { join } from 'path';

import { expect, test } from '@playwright/test';

import {
  dismissAllToasts,
  DOCS_IMG_DIR,
  EMAIL,
  ensureUserAndLogin,
  fixEntityTimestamps,
  goto,
  highlightOff,
  highlightOn,
  listEndpointMatcher,
  PASSWORD,
  pinEntityTimestamps,
} from '../helpers';

const IMG_DIR = join(DOCS_IMG_DIR, 'web_scraping');

const RESOURCE_TABLE_COLUMNS = [
  { id: 'source', label: 'Source', sortable: true },
  { id: 'diff', label: 'Diff', sortable: true },
  { id: 'type', label: 'Type', sortable: true },
  { id: 'size', label: 'Size', sortable: true },
];

function mockResourceRevision(rows: Array<Record<string, unknown>>, id = '00000000-0000-7000-8000-000000000001') {
  return {
    id,
    trackerId: '00000000-0000-7000-8000-000000000000',
    data: {
      original: {
        '@secutils.data.view': 'table',
        columns: RESOURCE_TABLE_COLUMNS,
        rows,
        source: {
          scripts: rows
            .filter((r) => r.type === 'Script')
            .map((r) => ({ type: 'script', url: r.source, content: { size: Number(r.size), data: {} } })),
          styles: rows
            .filter((r) => r.type === 'Stylesheet')
            .map((r) => ({ type: 'stylesheet', url: r.source, content: { size: Number(r.size), data: {} } })),
        },
      },
    },
    createdAt: 1740000000,
  };
}

test.describe('Web scraping guide screenshots', () => {
  test.beforeEach(async ({ page, request }) => {
    await ensureUserAndLogin(request, page, { email: EMAIL, password: PASSWORD });
    await fixEntityTimestamps(page, '**/api/web_scraping/page_trackers');
    await fixEntityTimestamps(page, '**/api/webhooks/responders');
  });

  test('Create a page tracker', async ({ page }) => {
    // The live extraction can fail only after its own 30s locator timeout (e.g., Hacker News
    // answering CI runners with 503), and the mocked fallback must still fit in the test budget.
    test.setTimeout(90_000);

    const extractorScript = [
      'export async function execute(page) {',
      '  // Navigate to the Hacker News homepage.',
      "  await page.goto('https://news.ycombinator.com/');",
      '',
      '  // Get the link to the top post.',
      "  const titleLink = page.locator('css=.titleline a').first();",
      '',
      '  // Return the title and link of the top post formatted as markdown.',
      "  return `[${(await titleLink.textContent()).trim()}](${await titleLink.getAttribute('href')})`;",
      '};',
    ].join('\n');

    // Step 1: Navigate to page trackers and show the empty state.
    await goto(page, '/ws/web_scraping__page');
    const trackPageButton = page.getByRole('button', { name: 'Track page' });
    await expect(trackPageButton).toBeVisible({ timeout: 15000 });
    await highlightOn(trackPageButton);
    await page.screenshot({ path: join(IMG_DIR, 'create_step1_empty.png') });

    // Create the tracker via API (Monaco editor cannot be reliably filled via Playwright).
    const createResponse = await page.request.post('/api/web_scraping/page_trackers', {
      data: {
        name: 'Hacker News Top Post',
        config: { revisions: 3 },
        target: { extractor: extractorScript },
      },
    });
    expect(createResponse.ok()).toBeTruthy();

    // Step 2: Reload to see the tracker, open Edit, and screenshot the form with the script.
    await goto(page, '/ws/web_scraping__page');
    const trackerRow = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'Hacker News Top Post' }) });
    await expect(trackerRow).toBeVisible({ timeout: 15000 });

    await trackerRow.getByRole('button', { name: 'Edit' }).click();
    const flyout = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Edit tracker' }) });
    await expect(flyout).toBeVisible();

    await flyout.getByText('Content extractor').first().scrollIntoViewIfNeeded();
    const saveButton = flyout.getByRole('button', { name: 'Save' });
    await highlightOn(saveButton);
    await page.screenshot({ path: join(IMG_DIR, 'create_step2_form.png') });

    await flyout.getByRole('button', { name: 'Close' }).click();
    await expect(flyout).not.toBeVisible({ timeout: 10000 });
    await highlightOn(trackerRow);
    await page.screenshot({ path: join(IMG_DIR, 'create_step3_created.png') });
    await highlightOff(trackerRow);

    // Step 4: Show the tracker in the grid with an expanded empty state and Update button.
    await trackerRow.getByRole('button', { name: 'Show history' }).click();
    const updateButton = page.getByRole('button', { name: 'Update', exact: true });
    await expect(updateButton).toBeVisible({ timeout: 10000 });
    await highlightOn(updateButton);
    await page.screenshot({ path: join(IMG_DIR, 'create_step4_update.png') });

    // Step 5: Click Update to fetch content, replacing the dynamic link and timestamp with fixed values.
    const FIXED_CONTENT = '[All-in-one security toolbox for engineers and researchers](https://secutils.dev)';
    const FIXED_REVISION_TIMESTAMP = 1735689600; // Jan 1, 2025 00:00:00 UTC
    await page.route('**/api/web_scraping/page_trackers/*/_history', async (route) => {
      const mockRevision = [
        {
          id: '00000000-0000-7000-8000-000000000001',
          createdAt: FIXED_REVISION_TIMESTAMP,
          data: { original: FIXED_CONTENT },
        },
      ];
      const response = await route.fetch();
      if (!response.ok()) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockRevision) });
        return;
      }
      const json = await response.json();
      if (!Array.isArray(json)) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockRevision) });
        return;
      }
      for (const rev of json) {
        rev.createdAt = FIXED_REVISION_TIMESTAMP;
        if (typeof rev.data?.original === 'string') {
          rev.data.original = FIXED_CONTENT;
        }
      }
      await route.fulfill({ response, json });
    });

    await updateButton.click();
    await expect(page.getByText('All-in-one security toolbox')).toBeVisible({ timeout: 60000 });
    await page.screenshot({ path: join(IMG_DIR, 'create_step5_result.png') });
  });

  test('Detect changes with a page tracker', async ({ page }) => {
    const extractorScript = [
      'export async function execute(page) {',
      '  // Navigate to the Berlin world clock page.',
      "  await page.goto('https://www.timeanddate.com/worldclock/germany/berlin');",
      '',
      '  // Wait for the time element to be visible and get its value.',
      "  const time = await page.locator('css=#qlook #ct').textContent();",
      '',
      '  // Return the time formatted as markdown with a link to the world clock page.',
      '  return `Berlin time is [**${time}**](https://www.timeanddate.com/worldclock/germany/berlin)`;',
      '};',
    ].join('\n');

    // Step 1: Navigate to page trackers and show the empty state.
    await goto(page, '/ws/web_scraping__page');
    const trackPageButton = page.getByRole('button', { name: 'Track page' });
    await expect(trackPageButton).toBeVisible({ timeout: 15000 });
    await highlightOn(trackPageButton);
    await page.screenshot({ path: join(IMG_DIR, 'detect_step1_empty.png') });

    // Mock parse_schedule so the calendar button reaches a stable enabled state.
    await page.route('**/api/scheduler/parse_schedule', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          minInterval: 3600000,
          nextOccurrences: [1740003600, 1740007200, 1740010800, 1740014400, 1740018000],
        }),
      });
    });

    // Create the tracker via API with hourly schedule and notifications.
    // Use a fixed anchored cron (minute 0) so the anchor controls are deterministic.
    const createResponse = await page.request.post('/api/web_scraping/page_trackers', {
      data: {
        name: 'World Clock',
        config: { revisions: 3, job: { schedule: '0 0 * * * *' } },
        target: { extractor: extractorScript },
        notifications: true,
      },
    });
    expect(createResponse.ok()).toBeTruthy();

    // Step 2: Reload to see the tracker, open Edit, and screenshot the form with the script.
    await goto(page, '/ws/web_scraping__page');
    const trackerRow = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'World Clock' }) });
    await expect(trackerRow).toBeVisible({ timeout: 15000 });

    await trackerRow.getByRole('button', { name: 'Edit' }).click();
    const flyout = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Edit tracker' }) });
    await expect(flyout).toBeVisible();

    // Wait for the calendar button to settle (parse_schedule call resolved).
    await expect(flyout.getByLabel('Show next occurrences')).toBeVisible({ timeout: 15000 });

    await flyout.getByText('Content extractor').first().scrollIntoViewIfNeeded();
    const saveButton = flyout.getByRole('button', { name: 'Save' });
    await highlightOn(saveButton);
    await page.screenshot({ path: join(IMG_DIR, 'detect_step2_form.png') });

    await flyout.getByRole('button', { name: 'Close' }).click();
    await expect(flyout).not.toBeVisible({ timeout: 10000 });

    // Step 3: Show the tracker in the grid (bell and timer icons indicate scheduled checks with notifications).
    await highlightOn(trackerRow);
    await page.screenshot({ path: join(IMG_DIR, 'detect_step3_created.png') });
  });

  test('Track web page resources', async ({ page }) => {
    const extractorScript = [
      'export async function execute(page, { previousContent }) {',
      '  // Load built-in utilities for tracking resources.',
      '  const { resources: utils } = await import(`data:text/javascript,${encodeURIComponent(',
      "    await (await fetch('https://secutils.dev/retrack/utilities.js')).text()",
      '  )}`);',
      '',
      '  // Start tracking resources.',
      '  utils.startTracking(page);',
      '',
      '  // Navigate to the target page.',
      "  await page.goto('https://news.ycombinator.com');",
      '  await page.waitForTimeout(1000);',
      '',
      '  // Stop tracking and return resources.',
      '  const resources = await utils.stopTracking(page);',
      '',
      '  // Format resources as a table,',
      '  // showing diff status if previous content is available.',
      '  return utils.formatAsTable(',
      '    previousContent',
      '      ? utils.setDiffStatus(previousContent.original.source, resources)',
      '      : resources',
      '  );',
      '};',
    ].join('\n');

    // Step 1: Navigate to page trackers and show the empty state.
    await goto(page, '/ws/web_scraping__page');
    const trackPageButton = page.getByRole('button', { name: 'Track page' });
    await expect(trackPageButton).toBeVisible({ timeout: 15000 });
    await highlightOn(trackPageButton);
    await page.screenshot({ path: join(IMG_DIR, 'resources_step1_empty.png') });

    // Create the tracker via API.
    const createResponse = await page.request.post('/api/web_scraping/page_trackers', {
      data: {
        name: 'Hacker News (resources)',
        config: { revisions: 3 },
        target: { extractor: extractorScript },
      },
    });
    expect(createResponse.ok()).toBeTruthy();
    const { id: trackerId } = await createResponse.json();

    // Step 2: Reload to see the tracker, open Edit, and screenshot the form with the script.
    await goto(page, '/ws/web_scraping__page');
    const trackerRow = page
      .getByRole('row')
      .filter({ has: page.getByRole('cell', { name: 'Hacker News (resources)' }) });
    await expect(trackerRow).toBeVisible({ timeout: 15000 });

    await trackerRow.getByRole('button', { name: 'Edit' }).click();
    const flyout = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Edit tracker' }) });
    await expect(flyout).toBeVisible();

    await flyout.getByText('Content extractor').first().scrollIntoViewIfNeeded();
    const saveButton = flyout.getByRole('button', { name: 'Save' });
    await highlightOn(saveButton);
    await page.screenshot({ path: join(IMG_DIR, 'resources_step2_form.png') });

    await flyout.getByRole('button', { name: 'Close' }).click();
    await expect(flyout).not.toBeVisible({ timeout: 10000 });

    // Step 3: Show the tracker in the grid with an expanded empty state.
    await trackerRow.getByRole('button', { name: 'Show history' }).click();
    const updateButton = page.getByRole('button', { name: 'Update', exact: true });
    await expect(updateButton).toBeVisible({ timeout: 10000 });
    await highlightOn(updateButton);
    await page.screenshot({ path: join(IMG_DIR, 'resources_step3_created.png') });

    // Step 4: Show the same resource table on every run. A live scrape can succeed with missing resources.
    const revision = mockResourceRevision([
      { source: 'https://news.ycombinator.com/hn.js', type: 'Script', size: '5682' },
      { source: 'https://news.ycombinator.com/news.css', type: 'Stylesheet', size: '8053' },
    ]);
    await page.route(`**/api/web_scraping/page_trackers/${trackerId}/_history`, async (route) => {
      const request = route.request();
      if (request.method() !== 'POST' || request.postDataJSON()?.refresh !== true) return route.fallback();
      await route.fulfill({ json: [{ ...revision, trackerId }] });
    });
    await updateButton.click();
    await expect(page.getByText('hn.js')).toBeVisible();
    await expect(page.getByText('news.css')).toBeVisible();
    await page.screenshot({ path: join(IMG_DIR, 'resources_step4_result.png') });
  });

  test('Filter web page resources', async ({ page }) => {
    const extractorScript = [
      'export async function execute(page, { previousContent }) {',
      '  // Load built-in utilities for tracking resources.',
      '  const { resources: utils } = await import(`data:text/javascript,${encodeURIComponent(',
      "    await (await fetch('https://secutils.dev/retrack/utilities.js')).text()",
      '  )}`);',
      '',
      '  // Start tracking resources.',
      '  utils.startTracking(page);',
      '',
      '  // Navigate to the target page.',
      "  await page.goto('https://github.com');",
      '  await page.waitForTimeout(1000);',
      '',
      '  // Stop tracking and return resources.',
      '  const resources = await utils.stopTracking(page);',
      '',
      '  // Format resources as a table,',
      '  // showing diff status if previous content is available.',
      '  return utils.formatAsTable(',
      '    previousContent',
      '      ? utils.setDiffStatus(previousContent.original.source, resources)',
      '      : resources',
      '  );',
      '};',
    ].join('\n');

    // Step 1: Navigate to page trackers and show the empty state.
    await goto(page, '/ws/web_scraping__page');
    const trackPageButton = page.getByRole('button', { name: 'Track page' });
    await expect(trackPageButton).toBeVisible({ timeout: 15000 });
    await highlightOn(trackPageButton);
    await page.screenshot({ path: join(IMG_DIR, 'filter_step1_empty.png') });

    // Create the tracker via API.
    const createResponse = await page.request.post('/api/web_scraping/page_trackers', {
      data: {
        name: 'GitHub',
        config: { revisions: 3 },
        target: { extractor: extractorScript },
      },
    });
    expect(createResponse.ok()).toBeTruthy();

    // Step 2: Reload to see the tracker, open Edit, and screenshot the form with the script.
    await goto(page, '/ws/web_scraping__page');
    const trackerRow = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'GitHub' }) });
    await expect(trackerRow).toBeVisible({ timeout: 15000 });

    await trackerRow.getByRole('button', { name: 'Edit' }).click();
    const flyout = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Edit tracker' }) });
    await expect(flyout).toBeVisible();

    await flyout.getByText('Content extractor').first().scrollIntoViewIfNeeded();
    const saveButton = flyout.getByRole('button', { name: 'Save' });
    await highlightOn(saveButton);
    await page.screenshot({ path: join(IMG_DIR, 'filter_step2_form.png') });

    await flyout.getByRole('button', { name: 'Close' }).click();
    await expect(flyout).not.toBeVisible({ timeout: 10000 });

    // Step 3: Show tracker in grid with expanded empty state and Update button.
    await trackerRow.getByRole('button', { name: 'Show history' }).click();
    const updateButton = page.getByRole('button', { name: 'Update', exact: true });
    await expect(updateButton).toBeVisible({ timeout: 10000 });
    await highlightOn(updateButton);
    await page.screenshot({ path: join(IMG_DIR, 'filter_step3_created.png') });

    // Step 4: Click Update with a fixed revision. GitHub changes asset filenames on each deploy.
    await page.route('**/api/web_scraping/page_trackers/*/_history', async (route) => {
      const body = route.request().postDataJSON();
      if (!body?.refresh) {
        return route.continue();
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          mockResourceRevision([
            {
              source: 'https://github.githubassets.com/assets/vendors-node_modules_github_mini-throttle.js',
              type: 'Script',
              size: '4200',
            },
            {
              source: 'https://github.githubassets.com/assets/vendors-node_modules_github_catalyst.js',
              type: 'Script',
              size: '8100',
            },
            {
              source: 'https://github.githubassets.com/assets/vendors-node_modules_primer_behaviors.js',
              type: 'Script',
              size: '12300',
            },
            {
              source: 'https://github.githubassets.com/assets/vendors-node_modules_dompurify.js',
              type: 'Script',
              size: '6800',
            },
            {
              source: 'https://github.githubassets.com/assets/vendors-node_modules_lit-html.js',
              type: 'Script',
              size: '9500',
            },
            {
              source: 'https://github.githubassets.com/assets/vendors-node_modules_github_selector-observer.js',
              type: 'Script',
              size: '3700',
            },
            {
              source: 'https://github.githubassets.com/assets/vendors-node_modules_github_relative-time-element.js',
              type: 'Script',
              size: '5200',
            },
            { source: 'https://github.githubassets.com/assets/environment.js', type: 'Script', size: '1200' },
            { source: 'https://github.githubassets.com/assets/behaviors.js', type: 'Script', size: '3200' },
            {
              source: 'https://github.githubassets.com/assets/primer-primitives.css',
              type: 'Stylesheet',
              size: '45200',
            },
            { source: 'https://github.githubassets.com/assets/primer-react.css', type: 'Stylesheet', size: '28400' },
            { source: 'https://github.githubassets.com/assets/global.css', type: 'Stylesheet', size: '18700' },
          ]),
        ]),
      });
    });
    await updateButton.click();
    await expect(page.getByText('github.githubassets.com').first()).toBeVisible({ timeout: 15000 });
    await page.screenshot({ path: join(IMG_DIR, 'filter_step4_result.png') });
  });

  // Responder URLs use the public_url (localhost:7171) which isn't reachable from the
  // Docker web scraper container, so this test uses fully mocked revision data.
  test('Detect changes in web page resources', async ({ page }) => {
    const JS_CONTENT_TYPE = 'application/javascript; charset=utf-8';
    const HTML_CONTENT_TYPE = 'text/html; charset=utf-8';

    const jsBody = (name: string, extra = '') =>
      `document.body.insertAdjacentHTML(\n  'beforeend',\n  'Source: ${name}${extra}<br>'\n);`;

    const extractorScript = [
      'export async function execute(page, { previousContent }) {',
      '  const { resources: utils } = await import(`data:text/javascript,${encodeURIComponent(',
      "    await (await fetch('https://secutils.dev/retrack/utilities.js')).text()",
      '  )}`);',
      '  utils.startTracking(page);',
      "  await page.goto('https://docs.webhooks.secutils.dev/track-me.html');",
      '  await page.waitForTimeout(1000);',
      '  const resources = await utils.stopTracking(page);',
      '  return utils.formatAsTable(',
      '    previousContent',
      '      ? utils.setDiffStatus(previousContent.original.source, resources)',
      '      : resources',
      '  );',
      '};',
    ].join('\n');

    // Helper to create a responder via API (Monaco editor cannot be reliably filled via Playwright).
    async function createResponderViaApi(name: string, path: string, body: string, contentType: string) {
      const response = await page.request.post('/api/webhooks/responders', {
        data: {
          name,
          location: { pathType: '=', path },
          method: 'ANY',
          enabled: true,
          settings: {
            requestsToTrack: 10,
            statusCode: 200,
            headers: [['Content-Type', contentType]],
            body,
          },
        },
      });
      expect(response.ok()).toBeTruthy();
    }

    // Helper to open Edit flyout for a responder, screenshot, and close.
    async function screenshotResponderEditForm(name: string, screenshotName: string) {
      const row = page.getByRole('row').filter({ has: page.getByRole('cell', { name }) });
      await expect(row).toBeVisible({ timeout: 15000 });

      await row.getByRole('button', { name: 'Edit' }).click();
      const flyout = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Edit responder' }) });
      await expect(flyout).toBeVisible();
      await expect(flyout.getByLabel('Name', { exact: true })).toBeEnabled();

      await flyout.getByText('Body', { exact: true }).scrollIntoViewIfNeeded();
      const saveButton = flyout.getByRole('button', { name: 'Save' });
      await highlightOn(saveButton);
      await page.screenshot({ path: join(IMG_DIR, screenshotName) });

      await flyout.getByRole('button', { name: 'Close' }).click();
      await expect(flyout).not.toBeVisible({ timeout: 10000 });
    }

    // Step 1: Navigate to Webhooks → Responders and show the empty state.
    await goto(page, '/ws/webhooks__responders');
    const createButton = page.getByRole('button', { name: 'Create responder' });
    await expect(createButton).toBeVisible({ timeout: 15000 });
    await highlightOn(createButton);
    await page.screenshot({ path: join(IMG_DIR, 'detect_resources_step1_responders_empty.png') });

    // Steps 2–6: Create all responders via API, then screenshot each Edit form.
    await createResponderViaApi('no-changes.js', '/no-changes.js', jsBody('no-changes.js'), JS_CONTENT_TYPE);
    await createResponderViaApi('changed.js', '/changed.js', jsBody('changed.js', ', Changed: no'), JS_CONTENT_TYPE);
    await createResponderViaApi('removed.js', '/removed.js', jsBody('removed.js'), JS_CONTENT_TYPE);
    await createResponderViaApi('added.js', '/added.js', jsBody('added.js'), JS_CONTENT_TYPE);

    const htmlBody = [
      '<!DOCTYPE html>',
      '<html lang="en">',
      '<head>',
      '  <title>Evaluate resources tracker</title>',
      '  <script type="text/javascript" src="./no-changes.js" defer></script>',
      '  <script type="text/javascript" src="./changed.js" defer></script>',
      '  <script type="text/javascript" src="./removed.js" defer></script>',
      '</head>',
      '<body></body>',
      '</html>',
    ].join('\n');
    await createResponderViaApi('track-me.html', '/track-me.html', htmlBody, HTML_CONTENT_TYPE);

    // Sort responders by name so the grid order is deterministic across runs.
    // Pinned timestamps make the default creation-time sort non-deterministic.
    await page.route(listEndpointMatcher('**/api/webhooks/responders'), async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback();
        return;
      }
      const response = await route.fetch();
      if (!response.ok()) {
        await route.fulfill({ response });
        return;
      }
      const json = await response.json();
      // List responses are paginated (`{ items, total }`); sort + pin the items in place.
      const items = Array.isArray(json) ? json : Array.isArray(json?.items) ? json.items : null;
      if (items) {
        items.sort((a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name));
        pinEntityTimestamps(json);
      }
      await route.fulfill({ response, json });
    });

    await goto(page, '/ws/webhooks__responders');
    await screenshotResponderEditForm('no-changes.js', 'detect_resources_step2_no_changes_form.png');
    await screenshotResponderEditForm('changed.js', 'detect_resources_step3_changed_form.png');
    await screenshotResponderEditForm('removed.js', 'detect_resources_step4_removed_form.png');
    await screenshotResponderEditForm('added.js', 'detect_resources_step5_added_form.png');
    await screenshotResponderEditForm('track-me.html', 'detect_resources_step6_html_form.png');

    // Step 7: Show all 5 responders in the grid.
    await goto(page, '/ws/webhooks__responders');
    const noChangesRow = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'no-changes.js' }) });
    await expect(noChangesRow).toBeVisible({ timeout: 15000 });
    const trackMeRow = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'track-me.html' }) });
    await expect(trackMeRow).toBeVisible();
    await page.screenshot({ path: join(IMG_DIR, 'detect_resources_step7_responders_created.png') });

    // Step 8: Navigate to page trackers and show the empty state.
    await goto(page, '/ws/web_scraping__page');
    const trackPageButton = page.getByRole('button', { name: 'Track page' });
    await expect(trackPageButton).toBeVisible({ timeout: 15000 });
    await highlightOn(trackPageButton);
    await page.screenshot({ path: join(IMG_DIR, 'detect_resources_step8_trackers_empty.png') });

    // Create page tracker via API.
    const createTrackerRes = await page.request.post('/api/web_scraping/page_trackers', {
      data: {
        name: 'Demo',
        config: { revisions: 3 },
        target: { extractor: extractorScript },
      },
    });
    expect(createTrackerRes.ok()).toBeTruthy();

    // Step 9: Reload to see the tracker, open Edit, and screenshot the form with the script.
    await goto(page, '/ws/web_scraping__page');
    const trackerRow = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'Demo' }) });
    await expect(trackerRow).toBeVisible({ timeout: 15000 });

    await trackerRow.getByRole('button', { name: 'Edit' }).click();
    const editFlyout = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Edit tracker' }) });
    await expect(editFlyout).toBeVisible();

    await editFlyout.getByText('Content extractor').first().scrollIntoViewIfNeeded();
    const trackerSaveButton = editFlyout.getByRole('button', { name: 'Save' });
    await highlightOn(trackerSaveButton);
    await page.screenshot({ path: join(IMG_DIR, 'detect_resources_step9_tracker_form.png') });

    await editFlyout.getByRole('button', { name: 'Close' }).click();
    await expect(editFlyout).not.toBeVisible({ timeout: 10000 });

    // Step 10: Expand tracker row and show Update button.
    await trackerRow.getByRole('button', { name: 'Show history' }).click();
    const updateButton = page.getByRole('button', { name: 'Update', exact: true });
    await expect(updateButton).toBeVisible({ timeout: 10000 });
    await highlightOn(updateButton);
    await page.screenshot({ path: join(IMG_DIR, 'detect_resources_step10_tracker_created.png') });

    // Set up mocked route handler for stable screenshots.
    const BASE = 'https://docs.webhooks.secutils.dev';
    const initialRows = [
      { source: `${BASE}/no-changes.js`, type: 'Script', size: '81' },
      { source: `${BASE}/changed.js`, type: 'Script', size: '91' },
      { source: `${BASE}/removed.js`, type: 'Script', size: '78' },
    ];
    const diffRows = [
      { source: `${BASE}/no-changes.js`, diff: '-', type: 'Script', size: '81' },
      { source: `${BASE}/changed.js`, diff: { value: 'Changed', color: 'warning' }, type: 'Script', size: '92' },
      { source: `${BASE}/added.js`, diff: { value: 'Added', color: 'success' }, type: 'Script', size: '76' },
      { source: `${BASE}/removed.js`, diff: { value: 'Removed', color: 'danger' }, type: 'Script', size: '78' },
    ];

    let updateCount = 0;
    await page.route('**/api/web_scraping/page_trackers/*/_history', async (route) => {
      const body = route.request().postDataJSON();
      if (!body?.refresh) {
        return route.continue();
      }
      updateCount++;
      const rows = updateCount === 1 ? initialRows : diffRows;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([mockResourceRevision(rows, `00000000-0000-7000-8000-00000000000${updateCount}`)]),
      });
    });

    // Step 11: Click Update to fetch initial resources (3 scripts, no diff).
    await updateButton.click();
    await expect(page.getByText('no-changes.js')).toBeVisible({ timeout: 15000 });
    await page.screenshot({ path: join(IMG_DIR, 'detect_resources_step11_initial.png') });

    // Step 12: Click Update again to fetch updated resources showing diff statuses.
    await updateButton.click();
    await expect(page.getByText('Added', { exact: true })).toBeVisible({ timeout: 15000 });
    await page.screenshot({ path: join(IMG_DIR, 'detect_resources_step12_diff.png') });
  });

  test('Custom cron schedule', async ({ page }) => {
    // Mock the schedule parse API to return fixed upcoming check dates.
    await page.route('**/api/scheduler/parse_schedule', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          minInterval: 31536000,
          nextOccurrences: [
            1759936260, // Wed, 08 Oct 2025 15:11:00 GMT
            1791472260, // Thu, 08 Oct 2026 15:11:00 GMT
            1823008260, // Fri, 08 Oct 2027 15:11:00 GMT
            1854630660, // Sun, 08 Oct 2028 15:11:00 GMT
            1886166660, // Mon, 08 Oct 2029 15:11:00 GMT
          ],
        }),
      });
    });

    // Create a tracker with a custom cron schedule via API.
    const createResponse = await page.request.post('/api/web_scraping/page_trackers', {
      data: {
        name: 'Custom Schedule Demo',
        config: { revisions: 3, job: { schedule: '0 11 15 8 10 ?' } },
        target: { extractor: 'export async function execute() { return "test"; }' },
        notifications: true,
      },
    });
    expect(createResponse.ok()).toBeTruthy();

    // Open the Edit flyout for the tracker.
    await goto(page, '/ws/web_scraping__page');
    const trackerRow = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'Custom Schedule Demo' }) });
    await expect(trackerRow).toBeVisible({ timeout: 15000 });

    await trackerRow.getByRole('button', { name: 'Edit' }).click();
    const flyout = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Edit tracker' }) });
    await expect(flyout).toBeVisible();

    // Wait for the calendar icon to appear (schedule parse succeeded).
    const calendarButton = flyout.getByLabel('Show next occurrences');
    await expect(calendarButton).toBeVisible({ timeout: 15000 });

    // Scroll so the "Change tracking" section is visible.
    const changeTrackingHeading = flyout.getByRole('heading', { name: 'Change tracking', level: 3 });
    await changeTrackingHeading.scrollIntoViewIfNeeded();

    // Hover the calendar button to show the "Upcoming checks" tooltip.
    await calendarButton.hover();
    const tooltip = page.getByRole('tooltip');
    await expect(tooltip).toBeVisible({ timeout: 5000 });
    await highlightOn(tooltip);

    // Clip the screenshot to the "Change tracking" section plus the tooltip.
    // Round to whole pixels to avoid sub-pixel jitter between runs.
    const section = flyout
      .locator('.euiDescribedFormGroup')
      .filter({ has: page.locator('h3', { hasText: 'Change tracking' }) });
    const sectionBox = (await section.boundingBox())!;
    const tooltipBox = (await tooltip.boundingBox())!;
    const PAD = 16;
    const x = Math.floor(Math.min(sectionBox.x, tooltipBox.x)) - PAD;
    const y = Math.floor(Math.min(sectionBox.y, tooltipBox.y)) - PAD;
    const right = Math.ceil(Math.max(sectionBox.x + sectionBox.width, tooltipBox.x + tooltipBox.width)) + PAD;
    const bottom = Math.ceil(Math.max(sectionBox.y + sectionBox.height, tooltipBox.y + tooltipBox.height)) + PAD;

    await page.screenshot({
      path: join(IMG_DIR, 'custom_schedule.png'),
      clip: { x, y, width: right - x, height: bottom - y },
    });
  });

  test('Debug a page tracker', async ({ page }) => {
    test.setTimeout(120000);

    const debugFixture = {
      durationMs: 3250,
      result: `## Secutils.dev\n\nOpen-source toolbox for security-minded engineers.`,
      target: {
        type: 'page',
        params: {
          secrets: { loginToken: 'tok-preview-a1b2c3…f4e5d6' },
        },
        engine: { type: 'chromium' },
        extractorSource: [
          'export async function execute(page) {',
          "  await page.goto('https://secutils.dev');",
          '  const title = await page.title();',
          '  const description = await page.locator(\'meta[name="description"]\')',
          "    .getAttribute('content');",
          '  return `## ${title}\\n\\n${description}`;',
          '}',
        ].join('\n'),
        logs: [
          { level: 'info', message: 'Launching chromium browser…' },
          { level: 'info', message: 'Navigating to https://secutils.dev…' },
          { level: 'info', message: 'Page loaded (status 200, 1.8 s)' },
          { level: 'info', message: 'Running extractor script…' },
          { level: 'info', message: 'Extraction complete (324 bytes)' },
        ],
        durationMs: 3100,
      },
    };

    await page.route('**/api/web_scraping/page_trackers/_debug', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(debugFixture),
      });
    });

    await goto(page, '/ws/web_scraping__page');
    const trackPageButton = page.getByRole('button', { name: 'Track page' });
    await expect(trackPageButton).toBeVisible({ timeout: 15000 });
    await trackPageButton.click();

    const flyout = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Add tracker' }) });
    await expect(flyout).toBeVisible();

    const debugButton = flyout.getByRole('button', { name: 'Debug' });
    await expect(debugButton).toBeEnabled();
    await debugButton.click();

    const modal = page.locator('[data-test-subj="debug-modal"]');
    await expect(modal).toBeVisible();

    const extractorStep = modal.getByRole('button', { name: 'Extractor' });
    const resultStep = modal.getByRole('button', { name: 'Result' });
    await expect(resultStep).toBeVisible({ timeout: 15000 });

    // --- Extractor: Params tab ---
    await extractorStep.click();
    const extParamsTab = modal.getByRole('tab', { name: 'Params' });
    await expect(extParamsTab).toBeVisible();
    await expect(extParamsTab).toHaveAttribute('aria-selected', 'true');
    await page.screenshot({ path: join(IMG_DIR, 'page_debug_step1_extractor_params.png') });

    // --- Extractor: Logs tab ---
    const extLogsTab = modal.getByRole('tab', { name: 'Logs' });
    await extLogsTab.click();
    await expect(extLogsTab).toHaveAttribute('aria-selected', 'true');
    await page.screenshot({ path: join(IMG_DIR, 'page_debug_step2_extractor_logs.png') });

    // --- Result step ---
    await resultStep.click();
    await expect(modal.getByText('3250ms total')).toBeVisible();
    await page.screenshot({ path: join(IMG_DIR, 'page_debug_step3_result.png') });
  });

  test('Browser engine setting', async ({ page }) => {
    test.setTimeout(120000);

    const camoufoxDebugFixture = {
      durationMs: 4100,
      result: `## Secutils.dev\n\nOpen-source toolbox for security-minded engineers.`,
      target: {
        type: 'page',
        engine: { type: 'camoufox' },
        extractorSource: [
          'export async function execute(page) {',
          "  await page.goto('https://secutils.dev');",
          '  const title = await page.title();',
          '  const description = await page.locator(\'meta[name="description"]\')',
          "    .getAttribute('content');",
          '  return `## ${title}\\n\\n${description}`;',
          '}',
        ].join('\n'),
        logs: [
          { level: 'info', message: 'Launching camoufox browser…' },
          { level: 'info', message: 'Navigating to https://secutils.dev…' },
          { level: 'info', message: 'Page loaded (status 200, 2.4 s)' },
          { level: 'info', message: 'Running extractor script…' },
          { level: 'info', message: 'Extraction complete (324 bytes)' },
        ],
        durationMs: 3900,
      },
    };

    await page.route('**/api/web_scraping/page_trackers/_debug', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(camoufoxDebugFixture),
      });
    });

    // Step 1: Open the tracker form, enable Advanced mode, select Camoufox.
    await goto(page, '/ws/web_scraping__page');
    const trackPageButton = page.getByRole('button', { name: 'Track page' });
    await expect(trackPageButton).toBeVisible({ timeout: 15000 });
    await trackPageButton.click();

    const flyout = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Add tracker' }) });
    await expect(flyout).toBeVisible();

    await flyout.getByLabel('Advanced mode').check();
    const engineSelect = flyout.getByRole('combobox', { name: 'Browser engine' });
    await expect(engineSelect).toBeVisible();
    await engineSelect.selectOption('camoufox');

    await flyout.getByText('Browser engine', { exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(IMG_DIR, 'engine_step1_form.png') });

    // Step 2: Debug with Camoufox and show the engine badge.
    const debugButton = flyout.getByRole('button', { name: 'Debug' });
    await expect(debugButton).toBeEnabled();
    await debugButton.click();

    const modal = page.locator('[data-test-subj="debug-modal"]');
    await expect(modal).toBeVisible();

    const extractorStep = modal.getByRole('button', { name: 'Extractor' });
    await expect(modal.getByRole('button', { name: 'Result' })).toBeVisible({ timeout: 15000 });
    await extractorStep.click();
    await expect(modal.getByText('camoufox', { exact: true })).toBeVisible();
    await page.screenshot({ path: join(IMG_DIR, 'engine_step2_debug.png') });
  });

  test('View page tracker execution logs', async ({ page }) => {
    // Create a tracker so the table renders.
    const createResponse = await page.request.post('/api/web_scraping/page_trackers', {
      data: {
        name: 'Logs Demo',
        config: { revisions: 3 },
        target: { extractor: 'export async function execute(p) { return "ok"; }' },
      },
    });
    expect(createResponse.ok()).toBeTruthy();
    const tracker = (await createResponse.json()) as { id: string };

    const FIXED_TS = 1740000000;
    const mockLogs = [
      {
        id: '00000000-0000-0000-0000-000000000001',
        trackerId: tracker.id,
        startedAt: FIXED_TS,
        finishedAt: FIXED_TS + 3,
        status: 'success',
        isManual: false,
        hasChanges: true,
        durationMs: 980,
        revisionSize: 2048,
        phases: [
          { phase: 'fetch', durationMs: 800, status: 'success' },
          { phase: 'extract', durationMs: 120, status: 'success' },
          { phase: 'compare', durationMs: 10, status: 'success', meta: { changed: true } },
          { phase: 'persist', durationMs: 50, status: 'success' },
        ],
      },
      {
        id: '00000000-0000-0000-0000-000000000002',
        trackerId: tracker.id,
        startedAt: FIXED_TS - 3600,
        finishedAt: FIXED_TS - 3597,
        status: 'success',
        isManual: true,
        hasChanges: false,
        durationMs: 858,
        revisionSize: 1920,
        phases: [
          { phase: 'fetch', durationMs: 750, status: 'success' },
          { phase: 'extract', durationMs: 100, status: 'success' },
          { phase: 'compare', durationMs: 8, status: 'success', meta: { changed: false } },
        ],
      },
      {
        id: '00000000-0000-0000-0000-000000000003',
        trackerId: tracker.id,
        startedAt: FIXED_TS - 7200,
        finishedAt: FIXED_TS - 7198,
        status: 'failure',
        error: 'Navigation timeout exceeded',
        isManual: false,
        durationMs: 30000,
        retryAttempt: 1,
        maxRetryAttempts: 3,
        phases: [{ phase: 'fetch', durationMs: 30000, status: 'failure' }],
      },
    ];

    // Mock a revision so the control panel (with the Logs button) is visible.
    const mockRevision = { id: '00000000-0000-0000-0000-000000000099', data: { original: 'ok' }, createdAt: FIXED_TS };
    await page.route('**/api/web_scraping/page_trackers/*/_history', async (route) => {
      await route.fulfill({ json: [mockRevision] });
    });

    await page.route('**/api/web_scraping/page_trackers/*/_logs', async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback();
        return;
      }
      await route.fulfill({ json: mockLogs });
    });

    await page.route('**/api/web_scraping/page_trackers/_logs_summary', async (route) => {
      await route.fulfill({ json: { [tracker.id]: mockLogs.slice(0, 5) } });
    });

    await goto(page, '/ws/web_scraping__page');
    const trackerRow = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'Logs Demo' }) });
    await expect(trackerRow).toBeVisible({ timeout: 15000 });

    await trackerRow.getByRole('button', { name: 'Show history' }).click();

    const logsButton = page.getByRole('button', { name: 'Logs' });
    await expect(logsButton).toBeVisible({ timeout: 10000 });
    await logsButton.click();
    await page.waitForTimeout(1000);

    await page.screenshot({ path: join(IMG_DIR, 'page_logs_step1_view.png') });
  });
});

test.describe('API tracker guide screenshots', () => {
  test.beforeEach(async ({ page, request }) => {
    await ensureUserAndLogin(request, page, { email: EMAIL, password: PASSWORD });
    await fixEntityTimestamps(page, '**/api/web_scraping/api_trackers');
  });

  test('Create an API tracker', async ({ page }) => {
    const API_URL = 'http://host.docker.internal:7171/api/ui/state';

    // Step 1: Navigate to API trackers and show the empty state.
    await goto(page, '/ws/web_scraping__api');
    const trackApiButton = page.getByRole('button', { name: 'Track API' });
    await expect(trackApiButton).toBeVisible({ timeout: 15000 });
    await highlightOn(trackApiButton);
    await page.screenshot({ path: join(IMG_DIR, 'api_create_step1_empty.png') });

    // Step 2: Create the tracker by filling the form.
    await trackApiButton.click();
    const flyout = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Add API tracker' }) });
    await expect(flyout).toBeVisible();

    await flyout.getByLabel('Name').fill('Application State');
    await flyout.getByLabel('URL').fill(API_URL);

    const saveButton = flyout.getByRole('button', { name: 'Save' });
    await highlightOn(saveButton);
    await page.screenshot({ path: join(IMG_DIR, 'api_create_step2_form.png') });

    await saveButton.click();
    await expect(page.getByText('Successfully saved')).toBeVisible({ timeout: 15000 });
    await dismissAllToasts(page);

    // Step 3: Show the created tracker in the grid.
    const trackerRow = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'Application State' }) });
    await expect(trackerRow).toBeVisible({ timeout: 15000 });
    await highlightOn(trackerRow);
    await page.screenshot({ path: join(IMG_DIR, 'api_create_step3_created.png') });
    await highlightOff(trackerRow);

    // Verify URL is saved by re-opening the Edit flyout.
    await trackerRow.getByRole('button', { name: 'Edit' }).click();
    const editFlyout = page
      .getByRole('dialog')
      .filter({ has: page.getByRole('heading', { name: 'Edit API tracker' }) });
    await expect(editFlyout).toBeVisible();
    await expect(editFlyout.getByLabel('URL')).toHaveValue(API_URL);
    await editFlyout.getByRole('button', { name: 'Close' }).click();
    await expect(editFlyout).not.toBeVisible({ timeout: 10000 });

    // Step 4: Expand history and show the Update button.
    await trackerRow.getByRole('button', { name: 'Show history' }).click();
    const updateButton = page.getByRole('button', { name: 'Update', exact: true });
    await expect(updateButton).toBeVisible({ timeout: 10000 });
    await highlightOn(updateButton);
    await page.screenshot({ path: join(IMG_DIR, 'api_create_step4_update.png') });

    // Step 5: Click Update and show the result with a fixed response.
    const FIXED_RESPONSE = JSON.stringify({ status: 'active', version: '1.0.0', mode: 'standard' }, null, 2);
    const FIXED_REVISION_TIMESTAMP = 1735689600;
    await page.route('**/api/web_scraping/api_trackers/*/_history', async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      if (!Array.isArray(json)) {
        await route.fulfill({ response, json });
        return;
      }
      for (const rev of json) {
        rev.createdAt = FIXED_REVISION_TIMESTAMP;
        if (rev.data) {
          rev.data.original = FIXED_RESPONSE;
        }
      }
      await route.fulfill({ response, json });
    });

    await updateButton.click();
    await expect(page.getByText('"active"')).toBeVisible({ timeout: 60000 });
    await page.screenshot({ path: join(IMG_DIR, 'api_create_step5_result.png') });
  });

  test('Create an API tracker with POST request', async ({ page }) => {
    test.setTimeout(120000);

    const API_URL = 'http://host.docker.internal:7171/api/ui/state';

    // Step 1: Navigate to API trackers and show the empty state.
    await goto(page, '/ws/web_scraping__api');
    const trackApiButton = page.getByRole('button', { name: 'Track API' });
    await expect(trackApiButton).toBeVisible({ timeout: 15000 });
    await highlightOn(trackApiButton);
    await page.screenshot({ path: join(IMG_DIR, 'api_post_step1_empty.png') });

    // Step 2: Fill the form with POST request details.
    await trackApiButton.click();
    const flyout = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Add API tracker' }) });
    await expect(flyout).toBeVisible();

    await flyout.getByLabel('Name').fill('State via POST');
    await flyout.getByLabel('URL').fill(API_URL);
    await flyout.getByLabel('Method').selectOption('POST');

    // Remove the default header and add Authorization.
    await flyout.getByRole('button', { name: /Remove Content-Type/ }).click();
    const headersCombo = flyout.getByRole('combobox', { name: 'Headers' });
    await headersCombo.fill('Authorization: Bearer my-token');
    await headersCombo.press('Enter');

    const saveButton = flyout.getByRole('button', { name: 'Save' });
    await highlightOn(saveButton);
    await page.screenshot({ path: join(IMG_DIR, 'api_post_step2_form.png') });

    await saveButton.click();
    await expect(page.getByText('Successfully saved')).toBeVisible({ timeout: 15000 });
    await dismissAllToasts(page);

    // Step 3: Show the created tracker in the grid.
    const trackerRow = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'State via POST' }) });
    await expect(trackerRow).toBeVisible({ timeout: 15000 });
    await highlightOn(trackerRow);
    await page.screenshot({ path: join(IMG_DIR, 'api_post_step3_created.png') });

    // Verify URL and method are saved by re-opening the Edit flyout.
    await highlightOff(trackerRow);
    await trackerRow.getByRole('button', { name: 'Edit' }).click();
    const editFlyout = page
      .getByRole('dialog')
      .filter({ has: page.getByRole('heading', { name: 'Edit API tracker' }) });
    await expect(editFlyout).toBeVisible();
    await expect(editFlyout.getByLabel('URL')).toHaveValue(API_URL);
    await expect(editFlyout.getByLabel('Method')).toHaveValue('POST');
  });

  test('Detect changes with an API tracker', async ({ page }) => {
    test.setTimeout(120000);

    const API_URL = 'http://host.docker.internal:7171/api/ui/state';

    // Mock parse_schedule so the calendar button reaches a stable enabled state.
    await page.route('**/api/scheduler/parse_schedule', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          minInterval: 3600000,
          nextOccurrences: [1740003600, 1740007200, 1740010800, 1740014400, 1740018000],
        }),
      });
    });

    // Step 1: Navigate to API trackers and show the empty state.
    await goto(page, '/ws/web_scraping__api');
    const trackApiButton = page.getByRole('button', { name: 'Track API' });
    await expect(trackApiButton).toBeVisible({ timeout: 15000 });
    await highlightOn(trackApiButton);
    await page.screenshot({ path: join(IMG_DIR, 'api_detect_step1_empty.png') });

    // Step 2: Fill the form with schedule and notifications.
    await trackApiButton.click();
    const flyout = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Add API tracker' }) });
    await expect(flyout).toBeVisible();

    await flyout.getByLabel('Name').fill('App Monitor');
    await flyout.getByLabel('URL').fill(API_URL);

    // Scroll to "Change tracking" and configure schedule + notifications.
    const changeTrackingHeading = flyout.getByRole('heading', {
      name: 'Change tracking',
      level: 3,
    });
    await changeTrackingHeading.scrollIntoViewIfNeeded();

    const changeTrackingGroup = flyout
      .locator('.euiDescribedFormGroup')
      .filter({ has: page.locator('h3', { hasText: 'Change tracking' }) });
    const frequencySelect = changeTrackingGroup.locator('select');
    await frequencySelect.selectOption('@hourly');

    // Pin the minute anchor to 0 so the anchor controls are deterministic.
    await expect(flyout.getByText('UTC')).toBeVisible();
    const frequencyRow = flyout.locator('.euiFormRow').filter({ has: page.locator('label', { hasText: 'Frequency' }) });
    await frequencyRow.locator('select').nth(1).selectOption('0');

    // Wait for the calendar button to settle (parse_schedule call resolved).
    await expect(flyout.getByLabel('Show next occurrences')).toBeVisible({ timeout: 15000 });

    const notificationSwitch = flyout.getByLabel('Notification on change');
    await notificationSwitch.check();

    const saveButton = flyout.getByRole('button', { name: 'Save' });
    await highlightOn(saveButton);
    await page.screenshot({ path: join(IMG_DIR, 'api_detect_step2_form.png') });

    await saveButton.click();
    await expect(page.getByText('Successfully saved')).toBeVisible({ timeout: 15000 });
    await dismissAllToasts(page);

    // Step 3: Show the tracker in the grid.
    const trackerRow = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'App Monitor' }) });
    await expect(trackerRow).toBeVisible({ timeout: 15000 });

    // Verify URL is saved by re-opening the Edit flyout.
    await trackerRow.getByRole('button', { name: 'Edit' }).click();
    const editFlyout = page
      .getByRole('dialog')
      .filter({ has: page.getByRole('heading', { name: 'Edit API tracker' }) });
    await expect(editFlyout).toBeVisible();
    await expect(editFlyout.getByLabel('URL')).toHaveValue(API_URL);
    await editFlyout.getByRole('button', { name: 'Close' }).click();
    await expect(editFlyout).not.toBeVisible({ timeout: 10000 });

    await highlightOn(trackerRow);
    await page.screenshot({ path: join(IMG_DIR, 'api_detect_step3_created.png') });
  });

  test('Debug an API tracker', async ({ page }) => {
    test.setTimeout(120000);

    // Comprehensive mock that exercises every pipeline step and tab.
    const debugFixture = {
      durationMs: 285,
      result: { users: [{ id: 1, name: 'Alice' }], total: 1 },
      target: {
        type: 'api',
        params: {
          secrets: { apiKey: 'sk-demo-9f3a7c…e12d', endpoint: 'https://api.example.com' },
        },
        configurator: {
          durationMs: 14,
          result: {
            requests: [
              {
                url: 'https://api.example.com/v2/users',
                method: 'POST',
                headers: { authorization: 'Bearer sk-demo-9f3a7c…e12d', 'content-type': 'application/json' },
                body: { filters: { role: 'admin' }, limit: 10, offset: 0 },
              },
            ],
          },
        },
        requests: [
          {
            index: 0,
            source: 'configurator',
            url: 'https://api.example.com/v2/users',
            method: 'POST',
            requestHeaders: {
              authorization: 'Bearer sk-demo-9f3a7c…e12d',
              'content-type': 'application/json',
              'user-agent': 'Retrack/1.0',
              accept: 'application/json',
            },
            requestBody: { filters: { role: 'admin' }, limit: 10, offset: 0 },
            statusCode: 200,
            responseHeaders: {
              'content-type': 'application/json; charset=utf-8',
              'x-request-id': 'req-abc-123',
              'cache-control': 'no-store',
              'x-ratelimit-remaining': '98',
            },
            responseBodyRaw: JSON.stringify(
              { users: [{ id: 1, name: 'Alice', role: 'admin', email: 'alice@example.com' }], total: 1, page: 1 },
              null,
              2,
            ),
            responseBodyRawSize: 109,
            durationMs: 195,
          },
        ],
        extractor: {
          durationMs: 22,
          result: { users: [{ id: 1, name: 'Alice' }], total: 1 },
        },
      },
    };

    await page.route('**/api/web_scraping/api_trackers/_debug', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(debugFixture),
      });
    });

    // Navigate to API trackers.
    await goto(page, '/ws/web_scraping__api');
    const trackApiButton = page.getByRole('button', { name: 'Track API' });
    await expect(trackApiButton).toBeVisible({ timeout: 15000 });
    await trackApiButton.click();

    const flyout = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Add API tracker' }) });
    await expect(flyout).toBeVisible();

    // Fill URL and open the debug modal.
    await flyout.getByLabel('URL').fill('https://api.example.com/v2/users');
    const debugButton = flyout.getByRole('button', { name: 'Debug' });
    await expect(debugButton).toBeEnabled();
    await debugButton.click();

    const modal = page.locator('[data-test-subj="debug-modal"]');
    await expect(modal).toBeVisible();

    // Wait for debug to finish (Result step visible).
    const configuratorStep = modal.getByRole('button', { name: 'Configurator' });
    const requestStep = modal.getByRole('button', { name: 'Request' });
    const extractorStep = modal.getByRole('button', { name: 'Extractor' });
    const resultStep = modal.getByRole('button', { name: 'Result' });
    await expect(resultStep).toBeVisible({ timeout: 15000 });

    // --- Configurator: Result tab ---
    await configuratorStep.click();
    const cfgResultTab = modal.getByRole('tab', { name: 'Result' });
    await expect(cfgResultTab).toBeVisible();
    await expect(cfgResultTab).toHaveAttribute('aria-selected', 'true');
    await page.screenshot({ path: join(IMG_DIR, 'api_debug_step1_configurator_result.png') });

    // --- Configurator: Params tab ---
    const cfgParamsTab = modal.getByRole('tab', { name: 'Params' });
    await cfgParamsTab.click();
    await expect(cfgParamsTab).toHaveAttribute('aria-selected', 'true');
    await page.screenshot({ path: join(IMG_DIR, 'api_debug_step2_configurator_params.png') });

    // --- Request: Response Body tab ---
    await requestStep.click();
    const responseBodyTab = modal.getByRole('tab', { name: 'Response Body' });
    await expect(responseBodyTab).toBeVisible();
    await expect(responseBodyTab).toHaveAttribute('aria-selected', 'true');
    await page.screenshot({ path: join(IMG_DIR, 'api_debug_step3_request_response_body.png') });

    // --- Request: Response Headers tab ---
    const responseHeadersTab = modal.getByRole('tab', { name: 'Response Headers' });
    await responseHeadersTab.click();
    await expect(responseHeadersTab).toHaveAttribute('aria-selected', 'true');
    await page.screenshot({ path: join(IMG_DIR, 'api_debug_step4_request_response_headers.png') });

    // --- Request: Request Headers tab ---
    const requestHeadersTab = modal.getByRole('tab', { name: 'Request Headers' });
    await requestHeadersTab.click();
    await expect(requestHeadersTab).toHaveAttribute('aria-selected', 'true');
    await page.screenshot({ path: join(IMG_DIR, 'api_debug_step5_request_request_headers.png') });

    // --- Request: Request Body tab ---
    const requestBodyTab = modal.getByRole('tab', { name: 'Request Body' });
    await requestBodyTab.click();
    await expect(requestBodyTab).toHaveAttribute('aria-selected', 'true');
    await page.screenshot({ path: join(IMG_DIR, 'api_debug_step6_request_request_body.png') });

    // --- Extractor: Result tab ---
    await extractorStep.click();
    const extResultTab = modal.getByRole('tab', { name: 'Result' });
    await expect(extResultTab).toBeVisible();
    await expect(extResultTab).toHaveAttribute('aria-selected', 'true');
    await page.screenshot({ path: join(IMG_DIR, 'api_debug_step7_extractor_result.png') });

    // --- Extractor: Params tab ---
    const extParamsTab = modal.getByRole('tab', { name: 'Params' });
    await extParamsTab.click();
    await expect(extParamsTab).toHaveAttribute('aria-selected', 'true');
    await page.screenshot({ path: join(IMG_DIR, 'api_debug_step8_extractor_params.png') });

    // --- Result step ---
    await resultStep.click();
    await expect(modal.getByText('285ms total')).toBeVisible();
    await page.screenshot({ path: join(IMG_DIR, 'api_debug_step9_result.png') });
  });

  test('Custom cron schedule for API tracker', async ({ page }) => {
    test.setTimeout(120000);

    // Mock the schedule parse API to return fixed upcoming check dates.
    await page.route('**/api/scheduler/parse_schedule', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          minInterval: 31536000,
          nextOccurrences: [
            1759936260, // Wed, 08 Oct 2025 15:11:00 GMT
            1791472260, // Thu, 08 Oct 2026 15:11:00 GMT
            1823008260, // Fri, 08 Oct 2027 15:11:00 GMT
            1854630660, // Sun, 08 Oct 2028 15:11:00 GMT
            1886166660, // Mon, 08 Oct 2029 15:11:00 GMT
          ],
        }),
      });
    });

    // Step 1: Navigate to API trackers and create a tracker with a custom schedule via form.
    await goto(page, '/ws/web_scraping__api');
    const trackApiButton = page.getByRole('button', { name: 'Track API' });
    await expect(trackApiButton).toBeVisible({ timeout: 15000 });

    await trackApiButton.click();
    const flyout = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Add API tracker' }) });
    await expect(flyout).toBeVisible();

    const API_URL = 'http://host.docker.internal:7171/api/ui/state';
    await flyout.getByLabel('Name').fill('Custom Schedule API');
    await flyout.getByLabel('URL').fill(API_URL);

    // Scroll to "Change tracking" and configure a custom cron schedule.
    const changeTrackingHeading = flyout.getByRole('heading', { name: 'Change tracking', level: 3 });
    await changeTrackingHeading.scrollIntoViewIfNeeded();

    const changeTrackingGroup = flyout
      .locator('.euiDescribedFormGroup')
      .filter({ has: page.locator('h3', { hasText: 'Change tracking' }) });
    const frequencySelect = changeTrackingGroup.locator('select');
    await frequencySelect.selectOption('@@');

    const cronInput = flyout.getByPlaceholder('Cron expression');
    await cronInput.fill('0 11 15 8 10 ?');

    // Enable notifications.
    const notificationSwitch = flyout.getByLabel('Notification on change');
    await notificationSwitch.check();

    const saveButton = flyout.getByRole('button', { name: 'Save' });
    await saveButton.click();
    await expect(page.getByText('Successfully saved')).toBeVisible({ timeout: 15000 });
    await dismissAllToasts(page);

    // Step 2: Reopen the Edit flyout to verify schedule and show the tooltip.
    const trackerRow = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'Custom Schedule API' }) });
    await expect(trackerRow).toBeVisible({ timeout: 15000 });

    await trackerRow.getByRole('button', { name: 'Edit' }).click();
    const editFlyout = page
      .getByRole('dialog')
      .filter({ has: page.getByRole('heading', { name: 'Edit API tracker' }) });
    await expect(editFlyout).toBeVisible();

    // Verify URL persisted.
    await expect(editFlyout.getByLabel('URL')).toHaveValue(API_URL);

    // Wait for the calendar icon to appear (schedule parse succeeded).
    const calendarButton = editFlyout.getByLabel('Show next occurrences');
    await expect(calendarButton).toBeVisible({ timeout: 15000 });

    // Scroll so the "Change tracking" section is visible.
    const editChangeTracking = editFlyout.getByRole('heading', { name: 'Change tracking', level: 3 });
    await editChangeTracking.scrollIntoViewIfNeeded();

    // Hover the calendar button to show the "Upcoming checks" tooltip.
    await calendarButton.hover();
    const tooltip = page.getByRole('tooltip');
    await expect(tooltip).toBeVisible({ timeout: 5000 });
    await highlightOn(tooltip);

    // Clip the screenshot to the "Change tracking" section plus the tooltip.
    // Round to whole pixels to avoid sub-pixel jitter between runs.
    const section = editFlyout
      .locator('.euiDescribedFormGroup')
      .filter({ has: page.locator('h3', { hasText: 'Change tracking' }) });
    const sectionBox = (await section.boundingBox())!;
    const tooltipBox = (await tooltip.boundingBox())!;
    const PAD = 16;
    const x = Math.floor(Math.min(sectionBox.x, tooltipBox.x)) - PAD;
    const y = Math.floor(Math.min(sectionBox.y, tooltipBox.y)) - PAD;
    const right = Math.ceil(Math.max(sectionBox.x + sectionBox.width, tooltipBox.x + tooltipBox.width)) + PAD;
    const bottom = Math.ceil(Math.max(sectionBox.y + sectionBox.height, tooltipBox.y + tooltipBox.height)) + PAD;

    await page.screenshot({
      path: join(IMG_DIR, 'api_custom_schedule.png'),
      clip: { x, y, width: right - x, height: bottom - y },
    });
  });

  test('View API tracker execution logs', async ({ page }) => {
    const API_URL = 'http://host.docker.internal:7171/api/ui/state';

    // Create a tracker via the UI.
    await goto(page, '/ws/web_scraping__api');
    const trackApiButton = page.getByRole('button', { name: 'Track API' });
    await expect(trackApiButton).toBeVisible({ timeout: 15000 });
    await trackApiButton.click();

    const flyout = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Add API tracker' }) });
    await expect(flyout).toBeVisible();
    await flyout.getByLabel('Name').fill('API Logs Demo');
    await flyout.getByLabel('URL').fill(API_URL);
    await flyout.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Successfully saved')).toBeVisible({ timeout: 15000 });
    await dismissAllToasts(page);

    // Read back the tracker ID.
    const trackerId = await page.request
      .get('/api/web_scraping/api_trackers')
      .then((r) => r.json())
      .then(
        ({ items }: { items: Array<{ id: string; name: string }> }) =>
          items.find((t) => t.name === 'API Logs Demo')?.id,
      );

    const FIXED_TS = 1740000000;
    const mockLogs = [
      {
        id: '00000000-0000-0000-0000-000000000011',
        trackerId,
        startedAt: FIXED_TS,
        finishedAt: FIXED_TS + 2,
        status: 'success',
        isManual: false,
        hasChanges: true,
        durationMs: 485,
        revisionSize: 4096,
        phases: [
          { phase: 'fetch', durationMs: 400, status: 'success' },
          { phase: 'extract', durationMs: 50, status: 'success' },
          { phase: 'compare', durationMs: 5, status: 'success', meta: { changed: true } },
          { phase: 'persist', durationMs: 30, status: 'success' },
        ],
      },
      {
        id: '00000000-0000-0000-0000-000000000012',
        trackerId,
        startedAt: FIXED_TS - 3600,
        finishedAt: FIXED_TS - 3598,
        status: 'failure',
        error: 'Connection refused',
        isManual: false,
        durationMs: 5000,
        retryAttempt: 1,
        maxRetryAttempts: 3,
        phases: [{ phase: 'fetch', durationMs: 5000, status: 'failure' }],
      },
    ];

    // Mock a revision so the control panel (with the Logs button) is visible,
    // and mock execution logs and health summary.
    const mockRevision = {
      id: '00000000-0000-0000-0000-000000000099',
      data: { original: '{"status":"ok"}' },
      createdAt: FIXED_TS,
    };
    await page.route('**/api/web_scraping/api_trackers/*/_history', async (route) => {
      await route.fulfill({ json: [mockRevision] });
    });

    await page.route('**/api/web_scraping/api_trackers/*/_logs', async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback();
        return;
      }
      await route.fulfill({ json: mockLogs });
    });

    await page.route('**/api/web_scraping/api_trackers/_logs_summary', async (route) => {
      await route.fulfill({ json: { [trackerId!]: mockLogs.slice(0, 5) } });
    });

    // Reload the page so the route interceptors take effect for the initial load.
    await goto(page, '/ws/web_scraping__api');
    const trackerRow = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'API Logs Demo' }) });
    await expect(trackerRow).toBeVisible({ timeout: 15000 });

    await trackerRow.getByRole('button', { name: 'Show history' }).click();

    const logsButton = page.getByRole('button', { name: 'Logs' });
    await expect(logsButton).toBeVisible({ timeout: 10000 });
    await logsButton.click();
    await page.waitForTimeout(1000);

    await page.screenshot({ path: join(IMG_DIR, 'api_logs_step1_view.png') });
  });
});
