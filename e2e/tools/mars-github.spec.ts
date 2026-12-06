import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { expect, type Locator, type Page, test } from '@playwright/test';

const baseURL = process.env.MARS_BASE_URL ?? 'https://mars.secutils.dev';
test.use({ baseURL });
type EditorWindow = Window & { __suEditorAPI: { setText(text: string): void } };

test('GitHub import is available in the library and disabled in temporary sessions', async ({ page }) => {
  let githubRequests = 0;
  page.on('request', (request) => {
    if (request.url().startsWith('https://api.github.com/')) githubRequests++;
  });
  await page.goto('/');
  await expect(page.locator('html')).not.toHaveClass(/mars-boot/);
  await page.getByRole('button', { name: 'New document, folder, or import' }).click();
  await expect(page.getByRole('menuitem', { name: 'Import from GitHub…' })).toBeEnabled();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Privacy', exact: true }).click();
  const privacy = page.getByRole('dialog', { name: 'Privacy', exact: true });
  await expect(privacy.getByText('GitHub Sync.', { exact: true })).toBeVisible();
  await privacy.getByRole('button', { name: 'Close', exact: true }).click();
  expect(githubRequests).toBe(0);
  await page.goto('/?temporary=1');
  await expect(page.locator('html')).not.toHaveClass(/mars-boot/);
  await page.getByRole('button', { name: 'New document, folder, or import' }).click();
  await expect(page.getByRole('menuitem', { name: 'Import from GitHub…' })).toBeDisabled();
  expect(githubRequests).toBe(0);
});

async function addCredential(page: Page, parent: Locator, token: string, name = 'Test credential') {
  await parent.getByRole('button', { name: 'Manage credentials' }).click();
  const manager = page.getByRole('dialog', { name: 'GitHub credentials', exact: true });
  await manager.getByRole('button', { name: 'Add credential' }).click();
  const editor = page.getByRole('dialog', { name: 'Add GitHub credential' });
  await editor.getByLabel('Credential name').fill(name);
  await editor.getByLabel('Fine-grained personal access token').fill(token);
  await editor.getByRole('button', { name: 'Save credential' }).click();
  await expect(editor).not.toBeVisible();
  await manager.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(parent.getByRole('combobox', { name: 'GitHub credential' }).locator('option:checked')).toContainText(
    name,
  );
}

async function openSettings(page: Page, summary = page.getByRole('dialog', { name: 'Sync', exact: true })) {
  await summary.locator('header').getByRole('button', { name: 'Sync settings', exact: true }).click();
  return page.getByRole('dialog', { name: 'Sync settings', exact: true });
}

const githubEditMarker = (page: Page) =>
  page.evaluate(() => {
    const key = Object.keys(localStorage).find((key) => /^mars\.syncSchedule:github:.*:edited$/.test(key));
    return key ? localStorage.getItem(key) : null;
  });

const testToken = 'github_pat_synthetic_test';
type CommitFiles = { additions: { path: string; contents: string }[]; deletions?: { path: string }[] };

// Replace only GitHub's HTTP API. The browser still runs MARS's real IndexedDB, scheduler, and commit client.
async function mockGitHubBranch(page: Page) {
  const files = new Map([
    ['Notes.md', '# Original notes\n'],
    ['keep.js', 'unchanged'],
  ]);
  const commits: CommitFiles[] = [];
  const controls = {
    beforeHead: undefined as Promise<void> | undefined,
    beforeCommit: undefined as Promise<void> | undefined,
    nextResult: 'ok' as 'ok' | 'reject' | 'lose-response',
  };
  const hash = (text: string) => createHash('sha1').update(text).digest('hex');
  // Playwright's WebKit interceptor cannot fulfill a 304. It still exercises the same Git tree and commit API.
  const canMockNotModified = page.context().browser()?.browserType().name() !== 'webkit';
  const blobs = new Map<string, string>();
  const trees = new Map<string, { path: string; mode: string; type: string; sha: string; size?: number }[]>();
  let version = 0;
  let head = { commit: '', tree: '' };
  const update = (mutate?: (files: Map<string, string>) => void) => {
    mutate?.(files);
    const directories = new Set<string>();
    const tree = [...files].map(([path, text]) => {
      for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1))
        directories.add(path.slice(0, end));
      const size = Buffer.byteLength(text);
      const sha = hash(`blob ${size}\0${text}`);
      blobs.set(sha, text);
      return { path, sha, size, mode: '100644', type: 'blob' };
    });
    const entries = [
      ...tree,
      ...[...directories].map((path) => ({ path, sha: hash(path), mode: '040000', type: 'tree' })),
    ];
    head = { commit: hash(`commit ${++version}`), tree: hash(JSON.stringify(entries)) };
    trees.set(head.tree, entries);
  };
  update();

  await page.route('https://api.github.com/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, content-type, if-none-match',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-expose-headers': 'ETag',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    expect(await request.headerValue('authorization')).toBe(`Bearer ${testToken}`);
    const respond = (json: unknown, status = 200) => route.fulfill({ status, headers, json });
    if (url.pathname === '/repos/fake/notes')
      return respond({ full_name: 'fake/notes', default_branch: 'main', private: true });
    if (url.pathname === '/repos/fake/notes/branches/main') {
      await controls.beforeHead;
      const etag = `"${head.commit}"`;
      if (canMockNotModified && (await request.headerValue('if-none-match')) === etag)
        return route.fulfill({ status: 304, headers: { ...headers, etag } });
      return route.fulfill({
        headers: { ...headers, etag },
        json: { commit: { sha: head.commit, commit: { tree: { sha: head.tree } } } },
      });
    }
    const objectId = url.pathname.split('/').at(-1)!;
    if (url.pathname.includes('/git/trees/') && url.searchParams.get('recursive') === '1')
      return trees.has(objectId) ? respond({ tree: trees.get(objectId), truncated: false }) : respond({}, 404);
    if (url.pathname.includes('/git/blobs/') && blobs.has(objectId))
      return respond({
        sha: objectId,
        encoding: 'base64',
        content: Buffer.from(blobs.get(objectId)!).toString('base64'),
      });
    if (url.pathname === '/graphql' && request.method() === 'POST') {
      const { query, variables } = request.postDataJSON();
      if (query.startsWith('query MarsBlobs')) {
        const repository: Record<string, unknown> = {};
        for (const [key, sha] of Object.entries(variables as Record<string, string>))
          if (key.startsWith('oid') && blobs.has(sha))
            repository[`b${key.slice(3)}`] = { oid: sha, isTruncated: false, isBinary: false, text: blobs.get(sha) };
        return respond({ data: { repository } });
      }
      expect(query).toContain('createCommitOnBranch');
      const { input } = variables;
      const change: CommitFiles = input.fileChanges;
      expect(input.branch).toEqual({ repositoryNameWithOwner: 'fake/notes', branchName: 'main' });
      commits.push(change);
      await controls.beforeCommit;
      if (input.expectedHeadOid !== head.commit) return respond({ errors: [{ message: 'Expected head changed' }] });
      const result = controls.nextResult;
      controls.nextResult = 'ok';
      if (result === 'reject') return respond({ message: 'Resource not accessible by personal access token' }, 403);
      update((files) => {
        for (const item of change.deletions ?? []) expect(files.delete(item.path)).toBe(true);
        for (const item of change.additions) files.set(item.path, Buffer.from(item.contents, 'base64').toString());
      });
      if (result === 'lose-response') return route.abort('connectionreset');
      return respond({ data: { createCommitOnBranch: { commit: { oid: head.commit } } } });
    }
    return respond({}, 404);
  });
  return { files, commits, controls, update };
}

const treeRow = (page: Page, name: string) =>
  page.getByRole('treeitem').filter({ has: page.getByRole('button', { name: `Actions for ${name}`, exact: true }) });

const pendingBadge = (page: Page, name: string) =>
  treeRow(page, name).getByRole('button', { name: 'Pending Sync', exact: true });

async function gitHubAction(page: Page, item: string, entry: string) {
  await page.getByRole('button', { name: `Actions for ${item}`, exact: true }).click();
  await page.getByRole('menuitem', { name: entry, exact: true }).click();
}

async function importWritableBranch(page: Page, send: 'manual' | '60000') {
  await page.goto('/');
  await page.getByRole('button', { name: 'New document, folder, or import' }).click();
  await page.getByRole('menuitem', { name: 'Import from GitHub…' }).click();
  const importer = page.getByRole('dialog', { name: 'Import from GitHub' });
  await importer.getByLabel('Repository (required)').fill('fake/notes');
  await addCredential(page, importer, testToken);
  await importer.getByLabel('Receive updates').selectOption('manual');
  await importer.getByLabel('Send updates').selectOption(send);
  await importer.getByRole('button', { name: 'Import folder' }).click();
  await expect(importer).not.toBeVisible();
  await expect(treeRow(page, 'notes')).toBeVisible();
}

async function createGitHubDocument(page: Page, parent: string, name: string) {
  await gitHubAction(page, parent, 'New document');
  const create = page.getByRole('dialog', { name: 'New document' });
  await create.getByLabel('Document name').fill(name);
  await create.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('link', { name, exact: true })).toBeVisible();
}

test('GitHub import loads nested files and sends one commit with the expected branch head', async ({ page }) => {
  await page.clock.install();
  const token = 'github_pat_synthetic_test';
  const oldHead = '1'.repeat(40),
    blob = '3'.repeat(40);
  let tree = '2'.repeat(40);
  const bodies: unknown[] = [];
  const leaked: string[] = [];
  const branchValidators: (string | undefined)[] = [];
  let trees = 0,
    blobs = 0;
  let releaseBlob!: () => void;
  const firstBlob = new Promise<void>((resolve) => {
    releaseBlob = resolve;
  });
  let head = oldHead,
    file = blob,
    remoteText = '# GitHub document\n';
  page.on('request', (request) => {
    if (
      !request.url().startsWith('https://api.github.com/') &&
      (request.url().includes(token) ||
        request.postData()?.includes(token) ||
        Object.values(request.headers()).some((value) => value.includes(token)))
    )
      leaked.push(request.url());
  });
  await page.route('https://api.github.com/**', async (route) => {
    const request = route.request(),
      path = new URL(request.url()).pathname;
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, content-type, if-none-match',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-expose-headers': 'etag',
      etag: `"${head}"`,
    };
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers });
      return;
    }
    expect(request.headers().authorization).toBe(`Bearer ${token}`);
    let response: unknown;
    if (path === '/repos/fake/notes') response = { full_name: 'fake/notes', default_branch: 'preview' };
    else if (path.endsWith('/branches/preview')) {
      const validator = request.headers()['if-none-match'];
      branchValidators.push(validator);
      if (validator === headers.etag) {
        await route.fulfill({ status: 304, headers });
        return;
      }
      response = { commit: { sha: head, commit: { tree: { sha: tree } } } };
    } else if (path.includes('/trees/')) {
      trees++;
      response = {
        tree: [{ type: 'blob', mode: '100644', path: 'Nested/Welcome.md', sha: file, size: remoteText.length }],
      };
    } else if (path.includes('/blobs/')) {
      blobs++;
      await firstBlob;
      response = { sha: file, encoding: 'base64', content: Buffer.from(remoteText).toString('base64') };
    } else if (path === '/graphql') {
      const input = request.postDataJSON().variables.input;
      expect(input.branch).toEqual({ repositoryNameWithOwner: 'fake/notes', branchName: 'preview' });
      bodies.push(input);
      response = { data: { createCommitOnBranch: { commit: { oid: '4'.repeat(40) } } } };
    } else {
      await route.abort();
      return;
    }
    await route.fulfill({ json: response, headers });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'New document, folder, or import' }).click();
  const importItem = page.getByRole('menuitem', { name: 'Import from GitHub…' });
  await expect(importItem.locator('[data-icon="logoGithub"] svg')).toBeVisible();
  await importItem.click();
  const dialog = page.getByRole('dialog', { name: 'Import from GitHub' });
  await dialog.getByLabel('Repository (required)').fill('fake/notes');
  const picker = dialog.getByRole('combobox', { name: 'GitHub credential' });
  const write = dialog.getByLabel('Send updates');
  await expect(picker.locator('option:checked')).toHaveText('None (public read-only)');
  await expect(dialog.locator('input[type="password"]')).toHaveCount(0);
  const manage = dialog.getByRole('button', { name: 'Manage credentials' });
  await expect(manage.locator('svg[aria-hidden="true"]')).toBeVisible();
  const selectBox = (await picker.boundingBox())!;
  const buttonBox = (await manage.boundingBox())!;
  expect(buttonBox.x).toBeCloseTo(selectBox.x + selectBox.width, 0);
  expect(buttonBox.y).toBe(selectBox.y);
  expect(buttonBox.height).toBe(selectBox.height);
  await expect(write).toBeDisabled();
  await expect(write).toHaveValue('never');
  await expect(dialog.getByLabel('Receive updates')).toHaveValue('180000');
  await expect(dialog.locator('strong', { hasText: 'Contents: Read and write' })).toBeVisible();
  await expect(dialog).not.toContainText('Manual runs only');
  await dialog.getByRole('button', { name: 'About send timing' }).focus();
  await expect(page.getByRole('tooltip')).toContainText('Contents: Read and write');
  await addCredential(page, dialog, token);
  await expect(manage).toBeFocused();
  await expect(write).toBeEnabled();
  await expect(write).toHaveValue('never');
  await expect(dialog.getByLabel('Receive updates')).toHaveValue('60000');
  await write.selectOption('60000');
  await dialog.getByRole('button', { name: 'Import folder' }).click();
  await expect(page.getByRole('progressbar', { name: 'GitHub download' })).toHaveAttribute('max', '1');
  releaseBlob();
  await expect(dialog).not.toBeVisible();
  await page.getByRole('link', { name: 'Welcome', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'GitHub document' })).toBeVisible();
  await expect(page.locator('#documentAccess')).toBeHidden();
  const edit = async (text: string) => {
    const before = await githubEditMarker(page);
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    await page.evaluate((source) => (window as EditorWindow).__suEditorAPI.setText(source), text);
    await page.getByRole('button', { name: 'Preview', exact: true }).click();
    await expect.poll(() => githubEditMarker(page)).not.toBe(before);
  };
  await edit('# First draft\n');
  await page.clock.fastForward(40_000);
  expect(bodies).toHaveLength(0);
  await edit('# Edited from MARS\n');
  await expect(page.getByRole('heading', { name: 'Edited from MARS' })).toBeVisible();
  await page.clock.fastForward(30_000);
  await expect.poll(() => branchValidators.length).toBeGreaterThan(1);
  expect(bodies).toHaveLength(0);
  await page.clock.fastForward(32_000);
  await expect.poll(() => bodies.length).toBe(1);
  expect(branchValidators).toContain(`"${oldHead}"`);
  expect(bodies[0]).toMatchObject({
    expectedHeadOid: oldHead,
    message: { headline: 'docs(mars): sync document edits' },
    branch: { repositoryNameWithOwner: 'fake/notes', branchName: 'preview' },
    fileChanges: {
      additions: [{ path: 'Nested/Welcome.md', contents: Buffer.from('# Edited from MARS\n').toString('base64') }],
    },
  });
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const open = indexedDB.open('mars');
        return new Promise<boolean>((resolve, reject) => {
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result,
              read = db.transaction('nodes').objectStore('nodes').getAll();
            read.onerror = () => reject(read.error);
            read.onsuccess = () => {
              db.close();
              resolve(
                read.result.some(
                  (item) => item.githubFile?.path === 'Nested/Welcome.md' && item.githubFile.sha !== '3'.repeat(40),
                ),
              );
            };
          };
        });
      }),
    )
    .toBe(true);
  const checksBeforeReload = branchValidators.length;
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Edited from MARS' })).toBeVisible();
  expect(branchValidators).toHaveLength(checksBeforeReload);
  head = '4'.repeat(40);
  await page.getByRole('button', { name: 'Actions for Welcome', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: /Reconnect GitHub/ })).toHaveCount(0);
  await expect(page.getByText(/Never expires/)).toHaveCount(0);
  await expect(page.getByRole('menu').getByText('fake/notes', { exact: false })).toHaveCount(0);
  await page.getByRole('menuitem', { name: 'Sync', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Sync', exact: true });
  await expect(settings.getByText('fake/notes', { exact: true })).toBeVisible();
  await expect(settings.locator('footer').getByRole('button')).toHaveText(['Disconnect this device', 'Sync now']);
  const config = await openSettings(page, settings);
  await expect(config.getByLabel('GitHub credential').locator('option:checked')).toHaveText('Test credential · fake');
  await expect(config.locator('input[type="password"]')).toHaveCount(0);
  await expect(config.getByLabel('Send updates')).toHaveValue('60000');
  await config.getByLabel('Send updates').selectOption('never');
  await config.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(settings.getByText('Read and write', { exact: true })).toBeVisible();
  await settings.getByRole('button', { name: 'Sync now' }).click();
  await expect(settings).not.toBeVisible();
  await expect(page.getByText('Checked GitHub.', { exact: true })).toHaveCount(0);
  expect(trees).toBe(1);
  expect(blobs).toBe(1);
  head = '5'.repeat(40);
  file = '6'.repeat(40);
  tree = '7'.repeat(40);
  remoteText = '# Edited from GitHub\n';
  await page.getByRole('button', { name: 'Actions for Welcome', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Sync', exact: true }).click();
  await settings.getByRole('button', { name: 'Sync now' }).click();
  await expect(page.getByRole('heading', { name: 'Edited from GitHub' })).toBeVisible();
  expect(trees).toBe(2);
  expect(blobs).toBe(2);
  await page.getByRole('button', { name: 'Actions for Welcome', exact: true }).click();
  await expect(page.getByRole('menu').getByRole('menuitem', { name: /share a live copy/i })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Copy link', exact: true }).click();
  const sharing = page.getByRole('dialog', { name: 'Copy link', exact: true });
  await expect(sharing.getByRole('radio', { name: 'Live', exact: true, includeHidden: true })).toHaveCount(0);
  await expect(sharing.getByRole('button', { name: 'Live links', exact: true, includeHidden: true })).toHaveCount(0);
  await expect(sharing.getByRole('radio', { name: 'Full', exact: true })).toBeChecked();
  await sharing.getByRole('button', { name: 'Copy link', exact: true }).click();
  await expect(sharing.getByRole('textbox', { name: 'Link', exact: true })).toHaveValue(/#(?:name|b)=/);
  await sharing.getByRole('radio', { name: 'Short', exact: true }).check();
  await expect(page.getByText(/Short links upload an encrypted copy to Secutils/)).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Actions for notes', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  const deletion = page.getByRole('dialog', { name: 'Delete "notes"?' });
  await expect(deletion.getByText(/GitHub repository and its files will not be deleted/)).toBeVisible();
  await deletion.getByRole('button', { name: 'Delete folder' }).click();
  await expect(page.getByRole('link', { name: 'Welcome', exact: true })).toHaveCount(0);
  expect(bodies).toHaveLength(1);
  expect(leaked).toEqual([]);
});

test('named credentials are explicit per repository, rotate across tabs, and pause on removal', async ({
  page,
  context,
}) => {
  const tokens = {
    acme: 'github_pat_synthetic_acme',
    other: 'github_pat_synthetic_other',
    replacement: 'github_pat_synthetic_rotated',
  };
  const accepted = new Map([
    ['acme', tokens.acme],
    ['other', tokens.other],
  ]);
  const traffic: { repo: string; auth: string }[] = [];
  const leaks: string[] = [];
  context.on('request', (request) => {
    if (
      !request.url().startsWith('https://api.github.com/') &&
      Object.values(tokens).some(
        (token) =>
          request.url().includes(token) ||
          request.postData()?.includes(token) ||
          Object.values(request.headers()).some((value) => value.includes(token)),
      )
    )
      leaks.push(request.url());
  });
  await context.route('https://api.github.com/**', async (route) => {
    const request = route.request();
    const [, , owner, name, ...path] = new URL(request.url()).pathname.split('/');
    const repo = `${owner}/${name}`;
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, content-type, if-none-match',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    expect(request.method()).toBe('GET');
    const auth = request.headers().authorization ?? '';
    traffic.push({ repo, auth });
    if (!accepted.has(owner) || auth !== `Bearer ${accepted.get(owner)}`)
      return route.fulfill({ status: 404, headers });
    const text = `# ${name}\n`;
    const sha = '3'.repeat(40);
    let json: unknown;
    if (!path.length) json = { full_name: repo, default_branch: 'main', private: true };
    else if (path[0] === 'branches')
      json = { commit: { sha: '1'.repeat(40), commit: { tree: { sha: '2'.repeat(40) } } } };
    else if (path[1] === 'trees')
      json = { tree: [{ path: `About-${name}.md`, mode: '100644', type: 'blob', sha, size: Buffer.byteLength(text) }] };
    else if (path[1] === 'blobs') json = { sha, encoding: 'base64', content: Buffer.from(text).toString('base64') };
    else return route.abort();
    return route.fulfill({ json, headers });
  });
  const open = async (repo: string) => {
    await page.getByRole('button', { name: 'New document, folder, or import' }).click();
    await page.getByRole('menuitem', { name: 'Import from GitHub…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Import from GitHub' });
    await dialog.getByLabel('Repository (required)').fill(repo);
    return dialog;
  };
  const settings = async (tab: typeof page, repo: string) => {
    await tab
      .getByRole('treeitem', { name: `${repo} Actions for ${repo}`, exact: true })
      .getByRole('button', { name: `Actions for ${repo}`, exact: true })
      .click();
    await tab.getByRole('menuitem', { name: 'Sync', exact: true }).click();
    return tab.getByRole('dialog', { name: 'Sync', exact: true });
  };
  await page.goto('/');
  let dialog = await open('acme/handbook');
  await addCredential(page, dialog, tokens.acme, 'Acme docs');
  await expect(dialog.getByLabel('Send updates')).toHaveValue('never');
  expect(traffic).toHaveLength(0);
  await dialog.getByRole('button', { name: 'Import folder' }).click();
  await expect(dialog).not.toBeVisible();
  dialog = await open('other/manuals');
  await addCredential(page, dialog, tokens.other, 'Other docs');
  await dialog.getByRole('button', { name: 'Import folder' }).click();
  await expect(dialog).not.toBeVisible();
  dialog = await open('acme/guides');
  const picker = dialog.getByRole('combobox', { name: 'GitHub credential' });
  await expect(picker.locator('optgroup[label="Suggested for acme"]')).toContainText('Acme docs');
  await expect(picker).toHaveValue('public');
  await picker.selectOption({ label: 'Other docs · other' });
  const beforeDenied = traffic.length;
  await dialog.getByRole('button', { name: 'Import folder' }).click();
  await expect(dialog.getByRole('alert')).toContainText('whether your token has access');
  expect(traffic.slice(beforeDenied)).toEqual([{ repo: 'acme/guides', auth: `Bearer ${tokens.other}` }]);
  await picker.selectOption({ label: 'Acme docs · acme' });
  await dialog.getByLabel('Send updates').selectOption('60000');
  await dialog.getByRole('button', { name: 'Import folder' }).click();
  await expect(dialog).not.toBeVisible();
  dialog = await open('acme/guides');
  await expect(picker.locator('option:checked')).toHaveText('Acme docs · acme');
  await expect(dialog.getByLabel('Send updates')).toHaveValue('never');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  const otherTab = await context.newPage();
  await otherTab.goto('/');
  let remoteSummary = await settings(otherTab, 'guides');
  let remoteSettings = await openSettings(otherTab, remoteSummary);
  await expect(remoteSettings.getByLabel('GitHub credential').locator('option:checked')).toHaveText('Acme docs · acme');
  const localSettings = await openSettings(page, await settings(page, 'handbook'));
  await localSettings.getByRole('button', { name: 'Manage credentials' }).click();
  const manager = page.getByRole('dialog', { name: 'GitHub credentials', exact: true });
  await expect(manager.getByText('acme · 2 folders')).toBeVisible();
  const editButton = manager.getByRole('button', { name: 'Edit Acme docs' });
  const removeButton = manager.getByRole('button', { name: 'Remove Acme docs' });
  for (const action of [editButton, removeButton]) {
    await expect(action.locator('svg[aria-hidden="true"]')).toBeVisible();
    await expect(action).toHaveText('');
  }
  await editButton.click();
  const edit = page.getByRole('dialog', { name: 'Edit GitHub credential' });
  const replacement = edit.getByLabel('Replacement token (optional)');
  await expect(replacement).toHaveValue('');
  await replacement.fill(tokens.replacement);
  await edit.getByRole('button', { name: 'Save credential' }).click();
  await expect(edit).not.toBeVisible();
  accepted.set('acme', tokens.replacement);
  await manager.getByRole('button', { name: 'Close', exact: true }).click();
  const beforeRotation = traffic.length;
  await remoteSettings.getByRole('button', { name: 'Back', exact: true }).click();
  await remoteSummary.getByRole('button', { name: 'Sync now' }).click();
  await expect(remoteSummary).not.toBeVisible();
  expect(traffic.slice(beforeRotation).filter(({ repo }) => repo === 'acme/guides')).not.toHaveLength(0);
  expect(
    traffic
      .slice(beforeRotation)
      .filter(({ repo }) => repo === 'acme/guides')
      .every(({ auth }) => auth === `Bearer ${tokens.replacement}`),
  ).toBe(true);
  remoteSummary = await settings(otherTab, 'guides');
  remoteSettings = await openSettings(otherTab, remoteSummary);
  await localSettings.getByRole('button', { name: 'Manage credentials' }).click();
  await manager.getByRole('button', { name: 'Remove Acme docs' }).click();
  await page
    .getByRole('dialog', { name: 'Remove Acme docs?' })
    .getByRole('button', { name: 'Remove credential' })
    .click();
  await expect(manager.getByText('Acme docs', { exact: true })).toHaveCount(0);
  await expect(remoteSettings.getByLabel('GitHub credential').locator('option:checked')).toHaveText(
    'Credential unavailable',
  );
  const beforePause = traffic.length;
  await expect(remoteSettings.getByLabel('Send updates')).toBeDisabled();
  await remoteSettings.getByRole('button', { name: 'Save' }).click();
  await expect(remoteSettings.getByRole('alert')).toContainText('no longer available');
  expect(traffic.slice(beforePause).filter(({ repo }) => repo === 'acme/guides')).toHaveLength(0);
  await remoteSettings.getByRole('button', { name: 'Close', exact: true }).click();
  await remoteSummary.getByRole('button', { name: 'Close', exact: true }).click();
  await otherTab.getByRole('link', { name: 'About-guides', exact: true }).click();
  await expect(otherTab.locator('#previewArticle')).toContainText('guides');
  await otherTab.getByRole('button', { name: 'Source', exact: true }).click();
  await otherTab.evaluate(() => (window as EditorWindow).__suEditorAPI.setText('# Preserved draft\n'));
  await otherTab.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(otherTab.locator('#previewArticle')).toContainText('Preserved draft');
  await expect(otherTab.locator('#saveState')).toHaveText('Saved');
  await otherTab.reload();
  await expect(otherTab.locator('#previewArticle')).toContainText('Preserved draft');
  expect(traffic.slice(beforePause).filter(({ repo }) => repo === 'acme/guides')).toHaveLength(0);

  remoteSummary = await settings(otherTab, 'guides');
  remoteSettings = await openSettings(otherTab, remoteSummary);
  await addCredential(otherTab, remoteSettings, tokens.replacement, 'Acme guides read-only');
  await expect(remoteSettings.getByLabel('GitHub credential').locator('option:checked')).toHaveText(
    'Acme guides read-only · acme',
  );
  await remoteSettings.getByLabel('Send updates').selectOption('never');
  const beforeSave = traffic.length;
  await remoteSettings.getByRole('button', { name: 'Save' }).click();
  await expect(remoteSettings).not.toBeVisible();
  expect(traffic.slice(beforeSave).filter(({ repo }) => repo === 'acme/guides')).toHaveLength(0);
  await expect(otherTab.locator('#previewArticle')).toContainText('Preserved draft');
  await expect(remoteSummary.getByText('Read-only', { exact: true })).toBeVisible();
  remoteSettings = await openSettings(otherTab, remoteSummary);
  await expect(remoteSettings.getByLabel('GitHub credential').locator('option:checked')).toHaveText(
    'Acme guides read-only · acme',
  );
  await expect(remoteSettings.getByLabel('Send updates')).toHaveValue('never');
  expect(leaks).toEqual([]);
});

test('Sync keeps a legacy folder token selected and lets you save it from the manager', async ({ page }) => {
  const token = 'github_pat_legacy_fixture';
  const root = 'legacy-test-root';
  const sha = '4'.repeat(40);
  const text = '# Existing draft\n';
  let requests = 0;
  await page.route('https://api.github.com/**', async (route) => {
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    requests++;
    expect(route.request().headers().authorization).toBe(`Bearer ${token}`);
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/branches/main'))
      return route.fulfill({
        headers,
        json: { commit: { sha: '1'.repeat(40), commit: { tree: { sha: '2'.repeat(40) } } } },
      });
    if (path.includes('/trees/'))
      return route.fulfill({
        headers,
        json: { tree: [{ path: 'Draft.md', type: 'blob', mode: '100644', sha, size: text.length }] },
      });
    return route.abort();
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'New document, folder, or import' }).waitFor();
  await page.evaluate(
    async ({ root, token, sha, text }) => {
      const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(root) },
        key,
        new TextEncoder().encode(token),
      );
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('mars');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result,
            tx = db.transaction(['nodes', 'docs'], 'readwrite');
          const fields = { order: 0, createdAt: 1, updatedAt: 1 };
          tx.objectStore('nodes').put({
            ...fields,
            id: root,
            kind: 'folder',
            name: 'Legacy notes',
            open: true,
            parentId: null,
            github: { repository: 'fake/notes', branch: 'main', write: true, authenticated: true },
          });
          tx.objectStore('nodes').put({
            ...fields,
            id: 'legacy-draft',
            kind: 'doc',
            name: 'Draft',
            parentId: root,
            githubFile: { root, path: 'Draft.md', sha },
          });
          tx.objectStore('docs').put({ key, iv, ciphertext }, `github-auth:${root}`);
          tx.objectStore('docs').put(text, 'legacy-draft');
          tx.objectStore('docs').put(text, 'github-base:legacy-draft');
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      });
    },
    { root, token, sha, text },
  );
  await page.reload();
  await expect.poll(() => requests).toBeGreaterThanOrEqual(2);
  await page.getByRole('button', { name: 'Actions for Legacy notes', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Sync', exact: true }).click();
  const settings = await openSettings(page);
  const picker = settings.getByLabel('GitHub credential');
  await expect(picker.locator('option:checked')).toHaveText('This folder’s token');
  await settings.getByRole('button', { name: 'Manage credentials' }).click();
  const manager = page.getByRole('dialog', { name: 'GitHub credentials', exact: true });
  await manager.getByRole('button', { name: 'Save as reusable…' }).click();
  const editor = page.getByRole('dialog', { name: 'Save a reusable credential' });
  await expect(editor.locator('input[type="password"]')).toHaveCount(0);
  await editor.getByLabel('Credential name').fill('Existing notes credential');
  const before = requests;
  await editor.getByRole('button', { name: 'Save credential' }).click();
  await manager.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(picker.locator('option:checked')).toHaveText('Existing notes credential · fake');
  await expect(settings.getByLabel('Send updates')).toHaveValue('60000');
  expect(requests).toBe(before);
});

test('a read-only GitHub document can be copied or disconnected without modifying GitHub', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (text: string) => {
          (window as { __readonlyCopy?: string }).__readonlyCopy = text;
        },
      },
    });
  });
  const commit = '1'.repeat(40),
    tree = '2'.repeat(40),
    blob = '3'.repeat(40);
  const text = '# Public notes\n';
  const nested = '# Nested notes\n';
  const nestedBlob = '4'.repeat(40);
  let networkCalls = 0;
  const headers = { 'access-control-allow-origin': '*' };
  await page.route('https://api.github.com/**', (route) => {
    networkCalls++;
    expect(route.request().method()).toBe('GET');
    const path = new URL(route.request().url()).pathname;
    if (path === '/repos/fake/notes')
      return route.fulfill({ json: { full_name: 'fake/notes', default_branch: 'main', private: false }, headers });
    if (path.endsWith('/branches/main'))
      return route.fulfill({ json: { commit: { sha: commit, commit: { tree: { sha: tree } } } }, headers });
    if (path.includes('/trees/'))
      return route.fulfill({
        json: {
          tree: [
            { type: 'blob', mode: '100644', path: 'Notes.md', sha: blob, size: text.length },
            { type: 'blob', mode: '100644', path: 'Nested/Second.md', sha: nestedBlob, size: nested.length },
          ],
        },
        headers,
      });
    return route.abort();
  });
  await page.route(`https://raw.githubusercontent.com/fake/notes/${commit}/Notes.md`, (route) =>
    route.fulfill({ body: text, headers }),
  );
  await page.route(`https://raw.githubusercontent.com/fake/notes/${commit}/Nested/Second.md`, (route) =>
    route.fulfill({ body: nested, headers }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'New document, folder, or import' }).click();
  await page.getByRole('menuitem', { name: 'Import from GitHub…' }).click();
  const importer = page.getByRole('dialog', { name: 'Import from GitHub' });
  await importer.getByLabel('Repository (required)').fill('fake/notes');
  await importer.getByRole('button', { name: 'Import folder' }).click();
  await expect(importer).not.toBeVisible();
  const root = page
    .getByRole('treeitem', { name: 'notes', exact: false })
    .filter({ has: page.getByRole('button', { name: 'Actions for notes', exact: true }) });
  await expect(root.locator('.tree-github-lock')).toBeVisible();
  await expect(root).toHaveAttribute('aria-description', /GitHub.*Read-only/);
  await root.getByRole('button', { name: 'Actions for notes', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Import files…', exact: true })).toHaveCount(0);
  await expect(page.getByRole('menuitem', { name: 'Import a folder…', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('link', { name: 'Notes', exact: true }).click();
  const badge = page.locator('#documentAccess');
  await expect(badge).toBeVisible();
  await expect(badge).toHaveText('Read-only');
  await expect(badge).toHaveAttribute('data-tooltip', /enable write access in Sync/);
  await page.locator('#previewArticle h1').evaluate((heading) => {
    const range = document.createRange();
    range.selectNodeContents(heading);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  });
  const selectionBar = page.getByRole('toolbar', { name: 'Format selection' });
  await expect(selectionBar).toBeVisible();
  await expect(selectionBar.getByRole('button')).toHaveCount(2);
  await expect(selectionBar.getByRole('button', { name: 'Comment', exact: true })).toBeHidden();
  await selectionBar.getByRole('button', { name: 'Copy source', exact: true }).click();
  await expect(page.locator('#toast')).toHaveText('Copied source');
  expect(await page.evaluate(() => (window as { __readonlyCopy?: string }).__readonlyCopy)).toBe(text);
  await expect(badge).toBeVisible();
  await page.keyboard.press('Escape');
  const copy = page.getByRole('button', { name: 'Make a copy', exact: true });
  await copy.click();
  await expect(page.getByRole('link', { name: 'Notes (copy)', exact: true })).toBeVisible();
  await expect(badge).toBeHidden();
  await expect(copy).toBeHidden();
  await page.evaluate(() => (window as EditorWindow).__suEditorAPI.setText('# My editable copy\n'));
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'My editable copy' })).toBeVisible();
  await page.getByRole('link', { name: 'Notes', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Public notes' })).toBeVisible();
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  await expect(badge).toBeVisible();
  const callsBeforeDisconnect = networkCalls;
  await page.getByRole('button', { name: 'Actions for Second', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Exclude from Sync', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Second', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Actions for Notes', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Sync', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Sync', exact: true });
  await expect(settings.getByText('Read-only', { exact: true }).first()).toBeVisible();
  await settings.getByRole('button', { name: 'Sync settings' }).click();
  const timing = page.getByRole('dialog', { name: 'Sync settings' });
  await expect(timing.getByLabel('Receive updates')).toHaveValue('180000');
  await expect(timing.getByLabel('Send updates')).toBeDisabled();
  await expect(timing.getByLabel('Send updates')).toHaveValue('never');
  await timing.getByRole('button', { name: 'Back', exact: true }).click();
  await settings.getByRole('button', { name: 'Disconnect this device' }).click();
  let confirmation = page.getByRole('dialog', { name: 'Disconnect this device?' });
  await confirmation.getByRole('button', { name: 'Cancel' }).click();
  await expect(settings).toBeVisible();
  await settings.getByRole('button', { name: 'Disconnect this device' }).click();
  confirmation = page.getByRole('dialog', { name: 'Disconnect this device?' });
  await expect(confirmation.getByText(/GitHub repository and other devices are unchanged/)).toBeVisible();
  await confirmation.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(settings).not.toBeVisible();
  await expect(badge).toBeHidden();
  await expect(page.getByRole('link', { name: 'Second', exact: true })).toBeVisible();
  await page.evaluate(() => (window as EditorWindow).__suEditorAPI.setText('# Disconnected notes\n'));
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Disconnected notes' })).toBeVisible();
  await page.getByRole('link', { name: 'Second', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Nested notes' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Nested notes' })).toBeVisible();
  await page.getByRole('link', { name: 'Notes', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Disconnected notes' })).toBeVisible();
  expect(networkCalls).toBe(callsBeforeDisconnect);
});

test('a writable GitHub folder can import, add, rename and delete files without changing the repository root', async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const { files: remote, commits: requests, controls, update } = await mockGitHubBranch(page);
  const action = (item: string, entry: string) => gitHubAction(page, item, entry);
  await importWritableBranch(page, '60000');
  const syncDialog = page.getByRole('dialog', { name: 'Sync', exact: true });
  const syncNow = async () => {
    await action('notes', 'Sync');
    await syncDialog.getByRole('button', { name: 'Sync now' }).click();
    await expect(syncDialog).not.toBeVisible();
  };
  await action('notes', 'Sync');
  await syncDialog.getByRole('button', { name: 'Sync settings' }).click();
  const timing = page.getByRole('dialog', { name: 'Sync settings' });
  await expect(timing.getByLabel('Receive updates')).toHaveValue('manual');
  await expect(timing.getByLabel('Send updates')).toHaveValue('60000');
  await timing.getByLabel('Send updates').selectOption('manual');
  await timing.getByRole('button', { name: 'Save' }).click();
  await syncDialog.getByRole('button', { name: 'Close', exact: true }).click();
  const rename = page.locator('.tree-rename');
  const saveName = async (name: string) => {
    await rename.fill(name);
    await rename.press('Enter');
    await expect(page.getByRole('button', { name: `Actions for ${name}`, exact: true })).toBeVisible();
  };
  await action('notes', 'New folder');
  await saveName('Drafts');
  await expect(page.getByRole('button', { name: 'Pending Sync', exact: true })).toHaveCount(0);

  // Restore the pending empty-folder rename that older MARS builds left in IndexedDB.
  const treeId = (name: string) =>
    page
      .getByRole('treeitem')
      .filter({ has: page.getByRole('button', { name: `Actions for ${name}`, exact: true }) })
      .getAttribute('data-id');
  await page.evaluate(
    async ({ root, child }) => {
      const request = indexedDB.open('mars');
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise<void>((resolve, reject) => {
        const tx = database.transaction(['nodes', 'docs'], 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        const nodes = tx.objectStore('nodes');
        const id = crypto.randomUUID();
        const folder = nodes.get(child);
        folder.onsuccess = () => nodes.put({ ...folder.result, githubChange: { id, kind: 'rename' } });
        const repo = nodes.get(root);
        repo.onsuccess = () => nodes.put({ ...repo.result, githubReview: { pending: 1, blocked: 0 } });
        tx.objectStore('docs').put(
          [
            {
              id,
              node: child,
              kind: 'rename',
              ids: [child],
              name: 'New folder',
              from: 'New folder',
              to: 'Drafts',
              folder: true,
              files: [],
            },
          ],
          `github-jobs:${root}`,
        );
      });
      database.close();
    },
    { root: (await treeId('notes'))!, child: (await treeId('Drafts'))! },
  );
  await page.reload();
  await expect(page.getByRole('button', { name: 'Pending Sync', exact: true })).toHaveCount(2);
  await action('Drafts', 'New folder');
  await saveName('Sections');
  await expect(pendingBadge(page, 'Sections')).toHaveCount(0);
  await createGitHubDocument(page, 'Sections', 'Draft');
  for (const name of ['notes', 'Drafts', 'Sections', 'Draft']) await expect(pendingBadge(page, name)).toBeVisible();
  await action('Draft', 'Rename');
  await saveName('Renamed draft');
  await action('Sections', 'Rename');
  await saveName('Chapters');

  const confirmImport = page.getByRole('dialog', { name: 'Import for GitHub' });
  const filePick = page.waitForEvent('filechooser');
  await action('notes', 'Import files…');
  const bomText = '\ufeff# From disk\r\n';
  await (
    await filePick
  ).setFiles([
    { name: 'From disk.MDX', mimeType: 'text/markdown', buffer: Buffer.from(bomText) },
    { name: 'Notes.md', mimeType: 'text/markdown', buffer: Buffer.from('Must not replace upstream notes') },
    { name: 'Skipped.html', mimeType: 'text/html', buffer: Buffer.from('<p>Unsupported</p>') },
  ]);
  await expect(confirmImport.getByText(/fake\/notes \(main\)/)).toBeVisible();
  await confirmImport.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.getByText(/Imported 1 for GitHub Sync · skipped 2/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'From disk', exact: true })).toBeVisible();

  const directory = testInfo.outputPath('Picked');
  await mkdir(join(directory, 'nested'), { recursive: true });
  await writeFile(join(directory, 'nested', 'Reference.TXT'), 'Folder import\n');
  const folderPick = page.waitForEvent('filechooser');
  await action('Chapters', 'Import a folder…');
  await (await folderPick).setFiles(directory);
  await confirmImport.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Reference', exact: true })).toBeVisible();
  await action('Drafts', 'Rename');
  await saveName('Workshop');
  for (const name of ['notes', 'Workshop', 'Chapters', 'Renamed draft', 'From disk', 'Picked', 'nested', 'Reference'])
    await expect(pendingBadge(page, name)).toBeVisible();
  await pendingBadge(page, 'Workshop').hover();
  await expect(page.getByRole('tooltip')).toHaveText('Manual sync. Select Sync now to send changes.');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  expect(requests).toHaveLength(0);
  await action('notes', 'Sync');
  await openSettings(page, syncDialog);
  await timing.getByLabel('Send updates').selectOption('never');
  await timing.getByRole('button', { name: 'Save' }).click();
  await expect(syncDialog.getByText('Read-only', { exact: true })).toBeVisible();
  await expect(syncDialog.getByText('3 new files are waiting to sync to GitHub. Sending is off.')).toBeVisible();
  await syncDialog.getByRole('button', { name: 'Sync now' }).click();
  await expect(syncDialog).not.toBeVisible();
  await pendingBadge(page, 'Renamed draft').focus();
  await expect(page.getByRole('tooltip')).toHaveText('Sending is off. Open Sync settings to enable it.');
  expect(requests).toHaveLength(0);
  await page.reload();
  await expect(pendingBadge(page, 'Renamed draft')).toBeVisible();
  await expect(pendingBadge(page, 'Workshop')).toBeVisible();
  expect(requests).toHaveLength(0);
  await action('notes', 'Sync');
  await openSettings(page, syncDialog);
  await expect(timing.getByLabel('Send updates')).toHaveValue('never');
  await timing.getByLabel('Send updates').selectOption('manual');
  await timing.getByRole('button', { name: 'Save' }).click();
  await expect(syncDialog.getByText('Read and write', { exact: true })).toBeVisible();
  await syncDialog.getByRole('button', { name: 'Close', exact: true }).click();
  await syncNow();
  expect(requests[0].additions.map(({ path }) => path).sort()).toEqual([
    'From disk.MDX',
    'Workshop/Chapters/Picked/nested/Reference.TXT',
    'Workshop/Chapters/Renamed draft.md',
  ]);
  expect(remote.get('From disk.MDX')).toBe(bomText);
  expect(remote.get('Workshop/Chapters/Picked/nested/Reference.TXT')).toBe('Folder import\n');
  await expect(page.getByRole('button', { name: 'Pending Sync', exact: true })).toHaveCount(0);
  await action('Notes', 'Duplicate');
  await expect(page.getByRole('link', { name: 'Notes (copy)', exact: true })).toBeVisible();
  expect(remote.has('Notes (copy).md')).toBe(false);
  await syncNow();
  expect(remote.get('Notes (copy).md')).toBe('# Original notes\n');
  await action('Notes (copy)', 'Rename');
  await rename.fill('Archive');
  const renameHead = Promise.withResolvers<void>();
  controls.beforeHead = renameHead.promise;
  await rename.press('Enter');
  await expect(page.getByRole('link', { name: 'Archive', exact: true })).toBeVisible();
  await expect(
    page
      .getByRole('treeitem')
      .filter({ has: page.getByRole('link', { name: 'Archive', exact: true }) })
      .getByRole('button', { name: 'Pending Sync' }),
  ).toBeVisible();
  expect(remote.has('Notes (copy).md')).toBe(true);
  expect(remote.has('Archive.md')).toBe(false);
  update((files) => files.set('Archive.md', '# Existing upstream\n'));
  renameHead.resolve();
  await syncNow();
  await expect(page.getByRole('button', { name: 'Rename blocked', exact: true })).toBeVisible({ timeout: 12_000 });
  expect(remote.get('Archive.md')).toBe('# Existing upstream\n');
  await action('Archive', 'Exclude from Sync');
  await expect(page.getByText(/These rules match a pending rename or deletion/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Archive', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Rename blocked', exact: true }).click();
  await page.getByRole('button', { name: 'Choose another name', exact: true }).click();
  const choose = page.getByRole('dialog', { name: 'Choose another name' });
  await choose.getByLabel('Name', { exact: true }).fill('Renamed notes');
  await choose.getByRole('button', { name: 'Rename', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Review pending changes' })
    .locator('header')
    .getByRole('button', { name: 'Close', exact: true })
    .click();
  await expect(page.getByRole('link', { name: 'Renamed notes', exact: true })).toBeVisible();
  await syncNow();
  await expect.poll(() => remote.has('Renamed notes.md'), { timeout: 12_000 }).toBe(true);
  expect(remote.has('Notes (copy).md')).toBe(false);
  expect(remote.get('Renamed notes.md')).toBe('# Original notes\n');
  await expect(page.getByRole('button', { name: 'Pending Sync', exact: true })).toHaveCount(0);
  await action('Renamed notes', 'Delete');
  const remove = page.getByRole('dialog', { name: 'Delete "Renamed notes"?' });
  await expect(remove.getByText(/deletes the selected files from the GitHub branch/)).toBeVisible();
  const deleteHead = Promise.withResolvers<void>();
  controls.beforeHead = deleteHead.promise;
  await remove.getByRole('button', { name: 'Delete document' }).click();
  await expect(page.getByRole('link', { name: 'Renamed notes', exact: true })).toHaveCount(0);
  expect(remote.get('Renamed notes.md')).toBe('# Original notes\n');
  update((files) => files.set('Renamed notes.md', '# Edited upstream\n'));
  deleteHead.resolve();
  await syncNow();
  await expect(page.getByRole('button', { name: 'GitHub changes blocked', exact: true })).toBeVisible({
    timeout: 12_000,
  });
  await page.reload();
  await expect(page.getByRole('link', { name: 'Renamed notes', exact: true })).toHaveCount(0);
  await action('notes', 'Sync');
  await page.getByRole('button', { name: 'Review pending changes', exact: true }).click();
  const review = page.getByRole('dialog', { name: 'Review pending changes' });
  await expect(review.getByText('Delete blocked', { exact: true })).toBeVisible();
  await expect(review.getByRole('button', { name: 'Delete the latest version' })).toBeDisabled();
  await review.getByRole('button', { name: 'Compare changes' }).click();
  const compare = page.getByRole('dialog', { name: 'Compare changes' });
  await expect(compare.getByText('Local copy', { exact: true })).toBeVisible();
  await expect(compare.getByText('Edited upstream', { exact: false })).toBeVisible();
  await compare.getByRole('button', { name: 'Close', exact: true }).click();
  await review.getByRole('button', { name: 'Delete the latest version' }).click();
  const confirm = page.getByRole('dialog', { name: 'Delete the latest version?' });
  await confirm.getByRole('button', { name: 'Delete the latest version', exact: true }).click();
  if (await review.isVisible())
    await review.locator('header').getByRole('button', { name: 'Close', exact: true }).click();
  if (await syncDialog.isVisible()) await syncDialog.getByRole('button', { name: 'Close', exact: true }).click();
  await syncNow();
  await expect.poll(() => remote.has('Renamed notes.md'), { timeout: 12_000 }).toBe(false);
  expect(remote.get('Archive.md')).toBe('# Existing upstream\n');
  expect(remote.get('Notes.md')).toBe('# Original notes\n');
  expect(remote.get('keep.js')).toBe('unchanged');
  expect(requests).toHaveLength(4);
});

test('a scheduled GitHub addition shows Pending Sync until the commit response arrives', async ({ page }) => {
  await page.clock.install();
  const { files, commits, controls } = await mockGitHubBranch(page);
  await importWritableBranch(page, '60000');
  await createGitHubDocument(page, 'notes', 'New draft');
  const before = await githubEditMarker(page);
  const text = '# Draft from MARS\n';
  await page.evaluate((text) => (window as EditorWindow).__suEditorAPI.setText(text), text);
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect.poll(() => githubEditMarker(page)).not.toBe(before);
  await expect(page.getByRole('heading', { name: 'Draft from MARS' })).toBeVisible();
  await expect(pendingBadge(page, 'notes')).toBeVisible();
  const pending = pendingBadge(page, 'New draft');
  await pending.focus();
  const tooltip = page.getByRole('tooltip');
  await expect(tooltip).toHaveText(/^Next upload in (1 minute|\d+ seconds)\.$/);
  await expect(pending).toHaveAccessibleDescription(/^Next upload in /);
  const dialog = page.getByRole('dialog', { name: 'Sync', exact: true });
  const status = dialog.getByText('1 new file is waiting to sync to GitHub.');

  const commit = Promise.withResolvers<void>();
  controls.beforeCommit = commit.promise;
  try {
    await page.clock.fastForward(30_000);
    await expect(tooltip).toHaveText(/^Next upload in ([12]\d|3[0-2]) seconds\.$/);
    expect(commits).toHaveLength(0);
    await page.clock.fastForward(31_000);
    await expect.poll(() => commits.length).toBe(1);
    await expect(tooltip).toHaveText('GitHub Sync in progress.');
    await pending.press('Enter');
    await expect(status).toBeVisible();
    expect(files.has('New draft.md')).toBe(false);
    expect(commits[0].additions).toEqual([{ path: 'New draft.md', contents: Buffer.from(text).toString('base64') }]);
  } finally {
    commit.resolve();
  }
  await expect(status).toBeHidden();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(pending).toHaveCount(0);
  await expect(pendingBadge(page, 'notes')).toHaveCount(0);
  expect(files.get('New draft.md')).toBe(text);
});

for (const outcome of ['reject', 'lose-response'] as const) {
  test(`a GitHub addition stays pending after ${outcome === 'reject' ? 'a rejected commit' : 'a lost commit response'}`, async ({
    page,
  }) => {
    await page.clock.install();
    const { files, commits, controls } = await mockGitHubBranch(page);
    await importWritableBranch(page, '60000');
    await createGitHubDocument(page, 'notes', 'Retry draft');
    controls.nextResult = outcome;

    await page.clock.fastForward(61_000);
    await expect(page.getByText(/Your edit is saved in MARS but not synced to GitHub/)).toBeVisible();
    await expect(pendingBadge(page, 'Retry draft')).toBeVisible();
    await expect(pendingBadge(page, 'notes')).toBeVisible();
    await pendingBadge(page, 'Retry draft').focus();
    await expect(page.getByRole('tooltip')).toHaveText(/^Retry in /);
    expect(commits).toHaveLength(1);
    expect(files.has('Retry draft.md')).toBe(outcome === 'lose-response');

    await page.clock.fastForward(61_000);
    await expect(pendingBadge(page, 'Retry draft')).toHaveCount(0);
    await expect(pendingBadge(page, 'notes')).toHaveCount(0);
    expect(files.get('Retry draft.md')).toBe('');
    expect(commits).toHaveLength(outcome === 'reject' ? 2 : 1);
  });
}

test('different names for a GitHub folder are resolved without a duplicate', async ({ page }) => {
  const { createHash } = await import('node:crypto');
  const text = '# Guide\n';
  const sha = createHash('sha1')
    .update(`blob ${Buffer.byteLength(text)}\0${text}`)
    .digest('hex');
  let name = 'agent-guides';
  let version = 1;
  let writes = 0;
  const oid = (n: number) => n.toString(16).repeat(40);
  await page.route('https://api.github.com/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, content-type, if-none-match',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    let json: unknown;
    if (path === '/repos/fake/notes') json = { full_name: 'fake/notes', default_branch: 'main' };
    else if (path.endsWith('/branches/main'))
      json = { commit: { sha: oid(version), commit: { tree: { sha: oid(version + 8) } } } };
    else if (path.includes('/trees/'))
      json = { tree: [{ path: `dev/${name}/Guide.md`, mode: '100644', type: 'blob', sha, size: text.length }] };
    else if (path.includes('/blobs/'))
      json = { sha, encoding: 'base64', content: Buffer.from(text).toString('base64') };
    else if (path === '/graphql') {
      writes++;
      return route.abort();
    } else return route.abort();
    return route.fulfill({ json, headers });
  });
  const menu = async (row: string, label: string) => {
    await page.getByRole('button', { name: `Actions for ${row}`, exact: true }).click();
    await page.getByRole('menuitem', { name: label, exact: true }).click();
  };
  await page.goto('/');
  await page.getByRole('button', { name: 'New document, folder, or import' }).click();
  await page.getByRole('menuitem', { name: 'Import from GitHub…' }).click();
  const importer = page.getByRole('dialog', { name: 'Import from GitHub' });
  await importer.getByLabel('Repository (required)').fill('fake/notes');
  await addCredential(page, importer, 'github_pat_synthetic_test');
  await importer.getByLabel('Send updates').selectOption('60000');
  await importer.getByRole('button', { name: 'Import folder' }).click();
  await expect(importer).not.toBeVisible();
  const guide = page.getByRole('link', { name: 'Guide', exact: true });
  const id = await guide.getAttribute('href');
  await menu('agent-guides', 'Rename');
  const input = page.locator('.tree-rename');
  await input.fill('agent-guides-mars');
  await input.press('Enter');
  name = 'agent-guides-repo';
  version++;
  await menu('notes', 'Sync');
  await page.getByRole('button', { name: 'Sync now', exact: true }).click();
  await page.getByRole('button', { name: 'Rename blocked', exact: true }).first().click();
  const review = page.getByRole('dialog', { name: 'Review pending changes' });
  await expect(review.getByText('Different names for the same item')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Actions for agent-guides-repo', exact: true })).toHaveCount(0);
  await review.getByRole('button', { name: 'Keep GitHub’s name', exact: true }).click();
  await expect(review).not.toBeVisible();
  await expect(page.getByRole('button', { name: 'Actions for agent-guides-repo', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Actions for agent-guides-mars', exact: true })).toHaveCount(0);
  await expect(guide).toHaveCount(1);
  await expect(guide).toHaveAttribute('href', id!);
  expect(writes).toBe(0);
});

test('GitHub exclusions hide files and subtrees, skip sync, and restore cached drafts', async ({ page }) => {
  const { createHash } = await import('node:crypto');
  const remote = new Map([
    ['Draft.md', '# Draft\n\nOriginal draft.\n'],
    ['docs/archive/Old.md', '# Archived note\n'],
    ['docs/Guide.md', '# Guide\n'],
    ['docs/Keep.txt', 'Keep this.\n'],
    ['docs/Transcript.txt', 'Transcript.\n'],
  ]);
  const oid = (n: number) => n.toString(16).repeat(40);
  const blob = (text: string) =>
    createHash('sha1')
      .update(`blob ${Buffer.byteLength(text)}\0${text}`)
      .digest('hex');
  const downloaded: string[] = [];
  const writes: unknown[] = [];
  let version = 1;
  await page.route('https://api.github.com/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, content-type, if-none-match',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    let json: unknown;
    if (path === '/repos/fake/notes') json = { full_name: 'fake/notes', default_branch: 'main', private: true };
    else if (path.endsWith('/branches/main'))
      json = { commit: { sha: oid(version), commit: { tree: { sha: oid(version + 8) } } } };
    else if (path.includes('/trees/'))
      json = {
        tree: [...remote].map(([path, text]) => ({
          type: 'blob',
          mode: '100644',
          path,
          sha: blob(text),
          size: Buffer.byteLength(text),
        })),
      };
    else if (path.includes('/blobs/')) {
      const sha = path.split('/').at(-1)!;
      const [name, text] = [...remote].find(([, value]) => blob(value) === sha)!;
      downloaded.push(name);
      json = { sha, encoding: 'base64', content: Buffer.from(text).toString('base64') };
    } else if (path === '/graphql') {
      const input = request.postDataJSON().variables?.input;
      if (!input) return route.fulfill({ status: 400, headers });
      writes.push(input);
      return route.abort();
    } else if (path.includes('/compare/')) json = { status: 'diverged' };
    else return route.abort();
    return route.fulfill({ json, headers });
  });
  const menu = async (row: string, label: string) => {
    await page.getByRole('button', { name: `Actions for ${row}`, exact: true }).click();
    await page.getByRole('menuitem', { name: label, exact: true }).click();
  };
  const settings = page.getByRole('dialog', { name: 'Sync', exact: true });
  const config = page.getByRole('dialog', { name: 'Sync settings', exact: true });
  const exclusions = page.getByRole('dialog', { name: 'Manage exclusions' });
  const rules = exclusions.getByLabel('Exclusion rules');
  const manage = async () => {
    await menu('notes', 'Sync');
    await openSettings(page, settings);
    await config.getByRole('button', { name: 'Manage exclusions' }).click();
  };
  const saveRules = async (text: string) => {
    await rules.fill(text);
    await exclusions.getByRole('button', { name: 'Save exclusions' }).click();
    await expect(exclusions).not.toBeVisible();
    await config.getByRole('button', { name: 'Close', exact: true }).click();
  };
  const link = (name: string) => page.getByRole('link', { name, exact: true });
  const archive = page.getByRole('button', { name: 'Actions for archive', exact: true });

  await page.goto('/');
  await page.getByRole('button', { name: 'New document, folder, or import' }).click();
  await page.getByRole('menuitem', { name: 'Import from GitHub…' }).click();
  const importer = page.getByRole('dialog', { name: 'Import from GitHub' });
  await importer.getByLabel('Repository (required)').fill('fake/notes');
  await addCredential(page, importer, 'github_pat_synthetic_test');
  await importer.getByLabel('Send updates').selectOption('60000');
  await importer.getByRole('button', { name: 'Import folder' }).click();
  await expect(importer).not.toBeVisible();
  const draftId = (await link('Draft').getAttribute('href'))!;
  await link('Draft').click();
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  await page.evaluate(() => (window as EditorWindow).__suEditorAPI.setText('# Draft\n\nUnsynced local text.\n'));
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await menu('Draft', 'Exclude from Sync');
  await expect(link('Draft')).toHaveCount(0);
  await expect(page).not.toHaveURL(new RegExp(`${draftId}$`));
  await menu('archive', 'Exclude from Sync');
  await expect(archive).toHaveCount(0);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(archive).toBeVisible();
  await expect(link('Old')).toBeVisible();
  await menu('archive', 'Exclude from Sync');
  await expect(archive).toHaveCount(0);
  await expect(link('Old')).toHaveCount(0);
  await expect(link('Guide')).toBeVisible();

  await manage();
  const exactRules = '/Draft.md\n/docs/archive/';
  await expect(rules).toHaveValue(exactRules);
  await rules.fill('/docs/Guide.md');
  await exclusions.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(exclusions).not.toBeVisible();
  const manageButton = config.getByRole('button', { name: 'Manage exclusions', exact: true });
  await expect(manageButton).toBeFocused();
  await manageButton.click();
  await expect(rules).toHaveValue(exactRules);
  await rules.fill(`${exactRules}\n**/*.txt\n!/docs/Keep.txt`);
  await exclusions.getByRole('button', { name: 'Preview matches' }).click();
  await expect(exclusions.getByText('3 known files match.')).toBeVisible();
  await expect(exclusions.getByText('docs/archive/Old.md', { exact: true })).toBeVisible();
  const combined = await rules.inputValue();
  await saveRules(combined);
  await settings.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(link('Keep')).toBeVisible();
  await expect(link('Transcript')).toHaveCount(0);

  downloaded.length = 0;
  remote.set('docs/archive/New.md', '# Hidden new file\n');
  remote.set('docs/New.txt', 'Hidden new transcript.\n');
  remote.set('docs/Moved.md', remote.get('docs/archive/Old.md')!);
  remote.delete('docs/archive/Old.md');
  remote.set('docs/Guide.md', '# Guide updated on GitHub\n');
  version++;
  await menu('notes', 'Sync');
  await settings.getByRole('button', { name: 'Sync now' }).click();
  await expect(settings).not.toBeVisible();
  await expect(link('Moved')).toBeVisible();
  expect(downloaded.sort()).toEqual(['docs/Guide.md', 'docs/Moved.md']);
  expect(writes).toHaveLength(0);
  await page.reload();
  await expect(link('Moved')).toBeVisible();
  await expect(link('Draft')).toHaveCount(0);
  await expect(archive).toHaveCount(0);
  await manage();
  await expect(rules).toHaveValue(combined);
  await saveRules(exactRules);
  await settings.getByRole('button', { name: 'Sync now' }).click();
  await expect(settings).not.toBeVisible();
  await expect(link('New')).toBeVisible();
  await expect(link('Transcript')).toBeVisible();
  expect(writes).toHaveLength(0);

  await manage();
  await saveRules('/docs/archive/');
  await settings.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(link('Draft')).toHaveAttribute('href', draftId);
  await expect(link('Transcript')).toBeVisible();
  await link('Draft').click();
  await expect(page.locator('#previewArticle')).toContainText('Unsynced local text.');
  expect(writes).toHaveLength(0);

  const other = await page.context().newPage();
  await other.goto(draftId);
  await expect(other.locator('#previewArticle')).toContainText('Unsynced local text.');
  await menu('Draft', 'Exclude from Sync');
  await expect(other.getByRole('link', { name: 'Draft', exact: true })).toHaveCount(0);
  await expect(other).not.toHaveURL(new RegExp(`${draftId}$`));
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  const restored = other.getByRole('link', { name: 'Draft', exact: true });
  await expect(restored).toHaveAttribute('href', draftId);
  await restored.click();
  await expect(other.locator('#previewArticle')).toContainText('Unsynced local text.');
});

test('GitHub not-found errors distinguish public import from token access', async ({ page }) => {
  await page.route('https://api.github.com/**', (route) =>
    route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' } }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'New document, folder, or import' }).click();
  await page.getByRole('menuitem', { name: 'Import from GitHub…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Import from GitHub' });
  await dialog.getByLabel('Repository (required)').fill('fake/notes');
  await dialog.getByRole('button', { name: 'Import folder' }).click();
  await expect(dialog.getByRole('alert')).toContainText('could not find a public repository or branch');
  await expect(dialog.getByRole('alert')).not.toContainText('token');
  await addCredential(page, dialog, 'github_pat_synthetic_test');
  await dialog.getByRole('button', { name: 'Import folder' }).click();
  await expect(dialog.getByRole('alert')).toContainText('whether your token has access');
});

test('GitHub tree follows edited renames and deletions after history is rewritten', async ({ page }) => {
  const { createHash } = await import('node:crypto');
  const sha = (text: string) =>
    createHash('sha1')
      .update(`blob ${Buffer.byteLength(text)}\0${text}`)
      .digest('hex');
  const exact = '# Notes\n\nThe exact file moved unchanged.\n';
  const before = '# Second\n\nInstall the required tools.\nUse the workspace directory.\nOld line.\n';
  const after = before.replace('Old line.', 'New line.');
  let current = 'a'.repeat(40);
  let tree = 'b'.repeat(40);
  let previousUnavailable = false;
  const remote = new Map([
    ['Old/Notes.md', exact],
    ['Old/Second.md', before],
    ['Remove.md', '# Deleted upstream\n'],
    ['Retain.md', '# Retain local\n'],
  ]);
  await page.route('https://api.github.com/**', async (route) => {
    const request = route.request(),
      path = new URL(request.url()).pathname;
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, content-type, if-none-match',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-expose-headers': 'etag',
      etag: `"${current}"`,
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    let json: unknown;
    if (path === '/repos/fake/notes') json = { full_name: 'fake/notes', default_branch: 'main' };
    else if (path.endsWith('/branches/main')) json = { commit: { sha: current, commit: { tree: { sha: tree } } } };
    else if (path.includes('/compare/')) {
      previousUnavailable = true;
      return route.fulfill({ status: 404, headers, json: { message: 'Not Found' } });
    } else if (path.includes('/trees/')) {
      json = {
        tree: [...remote].map(([name, text]) => ({
          path: name,
          mode: '100644',
          type: 'blob',
          sha: sha(text),
          size: Buffer.byteLength(text),
        })),
      };
    } else if (path.includes('/blobs/')) {
      const text = [...remote.values()].find((value) => path.endsWith(sha(value)))!;
      json = { sha: sha(text), encoding: 'base64', content: Buffer.from(text).toString('base64') };
    } else if (path === '/graphql') {
      // GraphQL optionally batches private blob reads. REST fallback is also supported.
      const body = request.postDataJSON();
      expect(body.query).toContain('query MarsBlobs');
      const blobs = Object.fromEntries(
        Object.entries(body.variables)
          .filter(([key]) => key.startsWith('oid'))
          .map(([key, id]) => {
            const text = [...remote.values()].find((value) => sha(value) === id)!;
            return [`b${key.slice(3)}`, { oid: id, text, isBinary: false, isTruncated: false }];
          }),
      );
      json = { data: { repository: blobs } };
    } else return route.abort();
    return route.fulfill({ json, headers });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'New document, folder, or import' }).click();
  await page.getByRole('menuitem', { name: 'Import from GitHub…' }).click();
  const importer = page.getByRole('dialog', { name: 'Import from GitHub' });
  await importer.getByLabel('Repository (required)').fill('fake/notes');
  await addCredential(page, importer, 'github_pat_synthetic_test');
  await importer.getByLabel('Send updates').selectOption('60000');
  await importer.getByRole('button', { name: 'Import folder' }).click();
  await expect(importer).not.toBeVisible();
  const originalNotes = await page.getByRole('link', { name: 'Notes', exact: true }).getAttribute('href');
  const originalSecond = await page.getByRole('link', { name: 'Second', exact: true }).getAttribute('href');
  await page.getByRole('link', { name: 'Retain', exact: true }).click();
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  await page.evaluate(() => (window as EditorWindow).__suEditorAPI.setText('# My unsynced edit\n'));
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  current = 'c'.repeat(40);
  tree = 'd'.repeat(40);
  remote.clear();
  remote.set('New/Notes.md', exact);
  remote.set('New/Renamed.md', after);
  await page.getByRole('button', { name: 'Actions for notes', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Sync', exact: true }).click();
  const sync = page.getByRole('dialog', { name: 'Sync', exact: true });
  await sync.getByRole('button', { name: 'Sync now' }).click();
  await expect(sync).not.toBeVisible();
  expect(previousUnavailable).toBe(true);
  await expect(page.getByRole('button', { name: 'Actions for Old', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Actions for New', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Notes', exact: true })).toHaveAttribute('href', originalNotes!);
  await expect(page.getByRole('link', { name: 'Renamed', exact: true })).toHaveAttribute('href', originalSecond!);
  await expect(page.getByRole('link', { name: 'Remove', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Second', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Retain (local edits)', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: /^My unsynced edit/ })).toBeVisible();
  await page.getByRole('link', { name: 'Renamed', exact: true }).click();
  await expect(page.locator('#previewArticle')).toContainText('New line.');
});

test('a rejected automatic push tells the user that their local edit is not synced', async ({ page }) => {
  await page.clock.install();
  const commit = '1'.repeat(40),
    tree = '2'.repeat(40),
    blob = '3'.repeat(40);
  const text = '# Original\n';
  await page.route('https://api.github.com/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, content-type',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    let json: unknown;
    if (path === '/repos/fake/notes') json = { full_name: 'fake/notes', default_branch: 'test' };
    else if (path.endsWith('/branches/test')) json = { commit: { sha: commit, commit: { tree: { sha: tree } } } };
    else if (path.includes('/trees/'))
      json = { tree: [{ type: 'blob', mode: '100644', path: 'Notes.md', sha: blob, size: text.length }] };
    else if (path.includes('/blobs/'))
      json = { sha: blob, encoding: 'base64', content: Buffer.from(text).toString('base64') };
    else if (path === '/graphql') {
      expect(route.request().postDataJSON().variables.input.branch).toEqual({
        repositoryNameWithOwner: 'fake/notes',
        branchName: 'test',
      });
      json = { errors: [{ type: 'FORBIDDEN', message: 'Raw GitHub details' }] };
    } else return route.abort();
    return route.fulfill({ json, headers });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'New document, folder, or import' }).click();
  await page.getByRole('menuitem', { name: 'Import from GitHub…' }).click();
  const importer = page.getByRole('dialog', { name: 'Import from GitHub' });
  await importer.getByLabel('Repository (required)').fill('fake/notes');
  await addCredential(page, importer, 'github_pat_synthetic_test');
  await importer.getByLabel('Send updates').selectOption('60000');
  await importer.getByRole('button', { name: 'Import folder' }).click();
  await expect(importer).not.toBeVisible();
  await page.getByRole('link', { name: 'Notes', exact: true }).click();
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  await page.evaluate(() => (window as EditorWindow).__suEditorAPI.setText('# Still local\n'));
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect.poll(() => githubEditMarker(page)).not.toBeNull();
  await page.clock.fastForward(61_000);
  await expect(
    page.getByText(/Your edit is saved in MARS but not synced to GitHub.*Contents: Read and write/),
  ).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Raw GitHub details')).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Still local' })).toBeVisible();
});

test('GitHub sync merges independent edits and resolves an overlap after reload', async ({ page }) => {
  const token = 'github_pat_synthetic_test';
  let version = 1;
  let remote = '# Notes\n\nFirst original.\n\nMiddle original.\n\nLast original.\n';
  const writes: string[] = [];
  const oid = (n: number) => n.toString(16).repeat(40);
  await page.route('https://api.github.com/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, content-type, if-none-match',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    let json: unknown;
    if (path === '/repos/fake/notes') json = { full_name: 'fake/notes', default_branch: 'main' };
    else if (path.endsWith('/branches/main'))
      json = { commit: { sha: oid(version), commit: { tree: { sha: oid(version + 5) } } } };
    else if (path.includes('/trees/'))
      json = {
        tree: [
          { type: 'blob', mode: '100644', path: 'Notes.md', sha: oid(version + 9), size: Buffer.byteLength(remote) },
        ],
      };
    else if (path.includes('/blobs/'))
      json = { sha: oid(version + 9), encoding: 'base64', content: Buffer.from(remote).toString('base64') };
    else if (path === '/graphql') {
      const body = request.postDataJSON().variables.input;
      expect(body.branch).toEqual({ repositoryNameWithOwner: 'fake/notes', branchName: 'main' });
      expect(body.expectedHeadOid).toBe(oid(version));
      remote = Buffer.from(body.fileChanges.additions[0].contents, 'base64').toString();
      writes.push(remote);
      json = { data: { createCommitOnBranch: { commit: { oid: oid(++version) } } } };
    } else return route.abort();
    await route.fulfill({ json, headers });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'New document, folder, or import' }).click();
  await page.getByRole('menuitem', { name: 'Import from GitHub…' }).click();
  const importer = page.getByRole('dialog', { name: 'Import from GitHub' });
  await importer.getByLabel('Repository (required)').fill('fake/notes');
  await addCredential(page, importer, token);
  await importer.getByLabel('Send updates').selectOption('60000');
  await importer.getByRole('button', { name: 'Import folder' }).click();
  await expect(importer).not.toBeVisible();
  await page.getByRole('link', { name: 'Notes', exact: true }).click();
  const edit = async (text: string) => {
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    await page.evaluate((value) => (window as EditorWindow).__suEditorAPI.setText(value), text);
    await page.getByRole('button', { name: 'Preview', exact: true }).click();
  };
  const sync = async () => {
    await page.getByRole('button', { name: 'Actions for Notes', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Sync', exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'Sync', exact: true });
    await settings.getByRole('button', { name: 'Sync now' }).click();
    await expect(settings).not.toBeVisible();
  };
  await edit(remote.replace('First original.', 'Local first.'));
  remote = remote.replace('Last original.', 'GitHub last.');
  version++;
  await sync();
  expect(writes).toHaveLength(1);
  expect(writes[0]).toContain('Local first.');
  expect(writes[0]).toContain('GitHub last.');
  const originalViewport = page.viewportSize()!;
  for (const width of [1100, 320]) {
    await page.setViewportSize({ width, height: originalViewport.height });
    const changes = page.getByRole('group', { name: 'Changes since your last review' });
    await expect(changes).toBeVisible();
    for (const name of ['Compare changes', 'Mark reviewed']) {
      const action = changes.getByRole('button', { name });
      await expect(action).toBeInViewport();
      await expect(action).toHaveText('');
      await expect(action.locator('svg[aria-hidden="true"]')).toBeVisible();
    }
    const layout = await changes.evaluate((bar) => {
      const rect = bar.getBoundingClientRect();
      const toolbar = document.querySelector('.toolbar')!.getBoundingClientRect();
      const preview = document.querySelector('#previewPane')!.getBoundingClientRect();
      const controls = Array.from(bar.querySelectorAll('button:not([hidden])')).map((element) =>
        element.getBoundingClientRect(),
      );
      return {
        belowToolbar: rect.top >= toolbar.bottom,
        abovePreview: rect.bottom <= preview.top,
        controlsFit: controls.every((control) => control.left >= rect.left && control.right <= rect.right),
        centered: Math.abs(rect.left + rect.width / 2 - (preview.left + preview.width / 2)) < 1,
      };
    });
    expect(layout).toEqual({ belowToolbar: true, abovePreview: true, controlsFit: true, centered: true });
  }
  await page.setViewportSize(originalViewport);
  const compareChanges = page.getByRole('button', { name: 'Compare changes' });
  await compareChanges.hover();
  await expect(page.locator('#marsTooltip')).toHaveText('Compare changes');
  await compareChanges.click();
  const review = page.getByRole('dialog', { name: 'Compare changes' });
  await expect(review.getByText('Before your last review', { exact: true })).toBeVisible();
  await expect(review.getByText('Change 1 of 1', { exact: true })).toBeVisible();
  await review.getByRole('button', { name: 'Close', exact: true }).click();
  await edit(remote.replace('Middle original.', 'Mine.'));
  remote = remote.replace('Middle original.', 'Theirs.');
  version++;
  await sync();
  expect(writes).toHaveLength(1);
  await page.reload();
  await expect(page.locator('#previewArticle')).toContainText('Mine.');
  const banner = page.locator('#githubConflictBar');
  expect(
    await banner.evaluate(
      (bar) => bar.getBoundingClientRect().top >= document.querySelector('.toolbar')!.getBoundingClientRect().bottom,
    ),
  ).toBe(true);
  await page.getByRole('button', { name: 'Resolve conflicts', exact: true }).click();
  const resolver = page.getByRole('dialog', { name: 'Resolve conflicts' });
  await expect(resolver.getByText('Conflict 1 of 1 · 1 left')).toBeVisible();
  await expect(resolver.getByRole('button', { name: 'Apply changes' })).toBeDisabled();
  const result = resolver.locator('.cm-content[aria-label="Result"]');
  await expect(result).toContainText('GitHub last.');
  await expect(resolver.locator('.cm-content[aria-label="Local"]')).toContainText('Mine.');
  await expect(resolver.locator('.cm-content[aria-label="GitHub"]')).toContainText('Theirs.');
  await resolver.getByRole('button', { name: '← Use GitHub', exact: true }).click();
  await expect(result).toContainText('Theirs.');
  await resolver.getByRole('button', { name: 'Use local →', exact: true }).click();
  await expect(result).toContainText('Mine.');
  await result.fill(remote.replace('Theirs.', 'Manually resolved.'));
  await resolver.getByRole('button', { name: 'Mark resolved', exact: true }).click();
  await resolver.getByRole('button', { name: 'Apply changes' }).click();
  await expect(resolver).not.toBeVisible();
  await expect(page.locator('#previewArticle')).toContainText('Manually resolved.');
  await sync();
  expect(writes).toHaveLength(2);
  expect(writes[1]).toContain('Manually resolved.');
  expect(writes[1]).toContain('GitHub last.');
});

test('GitHub import exposes anonymous limits using the shared error callout', async ({ page }) => {
  await page.route('https://api.github.com/**', (route) =>
    route.fulfill({
      status: 403,
      headers: {
        'access-control-allow-origin': '*',
        'access-control-expose-headers': 'x-ratelimit-remaining, x-ratelimit-reset',
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 300),
      },
    }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'New document, folder, or import' }).click();
  await page.getByRole('menuitem', { name: 'Import from GitHub…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Import from GitHub' });
  await dialog.getByLabel('Repository (required)').fill('fake/notes');
  await dialog.getByRole('button', { name: 'Import folder' }).click();
  await expect(dialog.getByRole('alert')).toContainText('anonymous limit for this IP address');
  await expect(dialog.getByRole('alert')).toContainText('Retry after');
  await expect(dialog.getByRole('button', { name: /ZIP/ })).toHaveCount(0);
});
