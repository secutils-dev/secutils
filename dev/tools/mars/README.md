# MARS

MARS (Markdown Annotation & Review System) is a browser app to read, edit, and review Markdown.
It runs at <https://mars.secutils.dev/>. It needs no account, no extension, and no local helper.

- Agents: read [SKILL.md](SKILL.md) (served at `/llms.txt`) to use MARS, and [AGENTS.md](AGENTS.md) to change it.
- Sync internals: [src/sync/README.md](src/sync/README.md). Search internals: [src/search/README.md](src/search/README.md).

## What MARS does

- Renders GitHub-flavored Markdown with Mermaid diagrams, KaTeX math, GeoJSON/TopoJSON maps, STL/3MF models, and GitHub alerts.
- Keeps documents and folders in the browser. A document survives a reload without a server.
- Lets a reader select text and start a review thread. Threads travel inside the Markdown file.
- Shares a document as a snapshot link or as a Live link with view, comment, or edit access.
- Syncs selected documents and folders between your own devices.
- Exports standalone HTML, PDF, and Markdown.
- Shows what changed when a reviewed document comes back with new text.

Gantt task labels support clock times such as `13:00` before a whitespace-prefixed task separator (` :`).
MARS escapes these colons only for rendering. Source text, shared links, and Markdown downloads stay unchanged.
Other Mermaid errors appear beside their source, without an extra error diagram outside the document.
Mermaid labels support math (`$$…$$`) and Font Awesome icons (`fa:fa-car`, `fab:fa-github`). The icons load from jsDelivr only when a diagram uses them.

## Privacy and analytics

The Privacy dialog in the app is the full policy. This table is the summary.

| Mode | Where the content goes | Encrypted by MARS | Expiry |
|------|------------------------|-------------------|--------|
| Local library | IndexedDB in this browser | No | Until you delete it or clear site data |
| Download, ZIP export | A file on your disk | No | None |
| Full snapshot link | The URL fragment only. MARS does not upload it. | No (compressed only) | None |
| Short snapshot link | Encrypted copy on the MARS service | Yes, in the browser | 1, 7, 14, or 30 days |
| Sync | Encrypted copy on the MARS service | Yes, in the browser | 30 days without activity |
| Live link | Encrypted copy on the MARS service | Yes, in the browser | 1, 7, 14, or 30 days |

Three facts apply to every mode:

- **A shared link is a secret.** The link contains the key or the content. Browser history and each service where you paste the link can keep it.
- **The service cannot decrypt.** It stores ciphertext, signed headers, and access records. It has no master key and no recovery key.
- **Encryption needs trusted browser code.** MARS and the scripts that it loads can read decrypted content and keys.

MARS bundles the official Plausible tracker and sends events to a self-hosted Plausible instance.
Before an event leaves the browser, `src/platform/analytics.ts` rebuilds it from an allowlist:
the site root URL, the domain, the referrer origin, the event name, and the tracker version.
Document names, content, URL queries, fragments, and link secrets never enter an event.
Link-click, file-download, form, and hash-route tracking are off. The tracker has no `window.plausible` binding.

The page sends no referrer (`<meta name="referrer" content="no-referrer">`), with one exception:
OpenStreetMap map tiles send the site origin (`referrerpolicy="strict-origin"`), because the
OpenStreetMap tile policy blocks requests without a referrer.

## Use MARS

### Documents and folders

- **Open** a file, drop it on the page, paste Markdown, or use **Load URL**. The browser fetches a URL directly, without a proxy.
- Use **+** at the top of the Documents sidebar to create or import at the top level.
- To create or import inside a folder, use that folder’s menu. This also works for nested folders.
- The default folder receives files you open, shared links, and URLs you load. Use **Use as default** in a folder menu to change it. A star marks the default folder.
- Local files use their filenames without source extensions as document names, not their frontmatter titles or headings.
  Folder and ZIP imports preserve the subfolder structure. Duplicate names receive a numeric suffix.
- Re-import into the same destination to update existing files. MARS matches complete relative paths, including extensions and case.
  Unchanged files keep their document IDs, timestamps, and search indexes. Changed files keep their comments and show **Review changes**.
  Labels and moves within MARS do not change saved file identity. Files absent from an import stay in the library.
  New files go into the current MARS folders of their source folders, also after a folder rename in MARS.
- If an import into one destination matches files that MARS imported into another destination, **Update the earlier import?** asks first.
  **Update earlier import** is the default. **Add copies here** starts a separate identity in the new destination.
- **Review imported files** collects conflicts in one dialog. Each file offers **Keep my text**, **Review changes**, or **Save as a copy**.
  Copies are the default. Cancel makes no import changes. Older imports require confirmation before MARS saves their file identity.
- File identity is local to this browser and this import destination. It does not travel through Sync, snapshots, or downloads.
  Browsers expose relative paths, not absolute paths. Use separate destinations for unrelated folders with identical names and structure.
  Ordinary file selections do not expose parent directories. Files with indistinguishable paths stay separate as copies.
  A disk rename or move adds a new file. Re-imports do not watch or write files on disk.
- **Sidebar options > Sort by** selects **Manual**, **Name**, or **Modification time** (newest or oldest first).
  **Manual** is the default and keeps the drag-and-drop order. The other keys sort the rows again after each add, rename, or save.
  **Folders always on top** applies to **Name**. In a time sort, folders stay on top, sorted by name.
  The sort applies only to the sidebar in this browser. Sync, links, and exports keep the manual order.
  In a sorted view, a drag moves an item into another folder only.
- Right-click a document for MARS actions. **Shift + right-click** shows the browser link menu. The `⋮` button always opens MARS actions.
- Each document has a link of the form `#doc=<id>`. The link works only in the same browser profile.
- In the library, browser **Back** and **Forward** return to documents you opened. Pending edits save before the switch.
  Reloads, repeated clicks on the current document, and incoming-link conversion do not add history entries.
  A deleted document opens the empty state. Temporary sessions keep their current-document recovery behavior.
- In Preview, `←` and `→` open the previous and next documents. The toolbar offers the same actions.
  Navigation follows the visible sidebar order, including sorting and search results. It skips folders and collapsed contents and stops at either end.
  Editors, text selections, menus, tables, and interactive diagrams keep their arrow keys. A hidden sidebar stays hidden.
- Every deletion asks for confirmation. **Undo** restores a locally deleted document as a local copy.
- The first name you give a new folder or document in the creating tab saves without a notification.
  A later rename shows **Undo** for six seconds. Title edits use the same action.
  Undo restores only the name. It keeps text edits and does not replace a later name from another tab or device.

The header menu button shows or hides the documents sidebar.
MARS remembers the latest choice for the docked sidebar across window resizing and reloads.
At 900px or narrower, the sidebar starts hidden and opens as an overlay.
Overlay actions do not change the docked choice.
Background updates keep the sidebar scroll position and the focused row control.

An HTML file that MARS exported with embedded source opens as editable Markdown. Other HTML stays raw HTML.

### Review

- Select rendered text in Preview to add a comment. Reply, edit, resolve, or delete in the thread card.
- Double-click a block in Preview to edit only that block. **Source** opens the full Markdown editor.
- The block actions menu offers **Copy text** for rendered text and **Copy source** for the block's Markdown.
  **Copy source** keeps formatting markers, code fences, and indentation. A heading copies only the heading, not its section.
- The selection toolbar applies bold, italic, strikethrough, highlight, and inline code. `Ctrl/Cmd+Z` reverts an edit.
- The selection toolbar also offers **Copy text** and **Copy source**, including selections across multiple blocks and inside code.
  **Copy source** keeps complete selected blocks and the Markdown between partial endpoints. Copying does not change the document.
  The copy buttons remain available in read-only documents. Comment and formatting actions still require their existing permissions.
- When a selection spans several blocks, or several items of one list, the selection toolbar also shows **Delete selected blocks**.
  `Delete` or `Backspace` does the same. Each touched block is deleted as a whole, as one edit that `Ctrl/Cmd+Z` or the toast's **Undo** reverts.
  A heading deletes only the heading, not its section. A table takes its column-width comment with it.
- When a document comes back with new text, **Review changes** marks added and edited blocks until you click **Mark reviewed**.
- To restore parts of your earlier copy, open **Compare changes** in the review bar. Select **Keep previous** for each section you want back.
  Click **Finish review** to save your choices and mark the document as reviewed.
  If all sections use **Use current**, **Finish review** keeps the document as it is.
  The received copy remains the source for **Show changes since opened**. Review threads stay in the document.
- **Share > Copy for agent** gives an AI agent the file name, the open threads, and the reply steps.

### Share

**New → Import from GitHub** imports a repository branch on production, dev, and local MARS hosts.
Use a fine-grained token restricted to the repositories you need. In GitHub, set **Repository permissions → Contents** to **Read-only** or **Read and write**.

In **Import from GitHub** or **Sync → Sync settings**, use the **GitHub credential** dropdown. It starts with the credential used for this import or **None (public read-only)**. The optional GitHub owner puts credentials under **Suggested for** that organization or account. MARS does not try other tokens automatically.
New imports set **Send updates** to **Never**, even with a token. **Never** keeps the folder read-only. Sending updates requires a credential with **Contents: Read and write** permission.

Use the key button next to the dropdown to open **Manage credentials**. Add a credential there, or use the pencil and trash buttons to edit or remove one. Replacement applies to every folder that uses the credential. Removal pauses those connections without deleting files or pending edits. Removal does not revoke the token on GitHub.

Existing folder-only tokens still work. To reuse one, choose **Save as reusable…** in **Manage credentials**. The local encryption key does not protect against code that runs on the MARS origin.
Public file downloads use GitHub's raw content host without sending the token. The repository and branch lookups still use the GitHub API and its anonymous quota when no token is supplied.
MARS remembers the branch head, its ETag, and the supported file list in IndexedDB. It requests only changed files and shares a polling budget across tabs. A reload can reuse a recent check.
GitHub's archive download does not allow the MARS origin to read its response. The GitHub importer uses the API and raw content host directly rather than sending repository data through a proxy.
Public repositories can be imported read-only without a token. Existing Markdown and text files can be edited and committed in batches when writes are enabled.
For a read-only document, **Make a copy** opens an editable, independent document in your library. The original still receives GitHub updates.
To keep the whole folder but stop GitHub Sync, choose **Sync → Disconnect this device**. The folder, documents, and local edits stay in place. The repository and other devices are unchanged.
The top-level folder label does not change repository paths. A small lock identifies a read-only GitHub folder, and **Sync** shows its access mode.
With write access, you can add and duplicate text documents, or rename and delete supported files and folders. Rename and delete update the library first. MARS keeps a pending deletion recoverable until GitHub confirms it. If a name is taken or a file changed upstream, open **Sync → Review pending changes**. An empty folder stays local until it contains a file. Deleting the top-level folder removes only its local copy. Drag-and-drop moves and writing HTML are not supported.

In a writable GitHub folder, choose **Import files…** or **Import a folder…** from the folder menu.
MARS adds UTF-8 Markdown and text files to the working copy and keeps their relative paths and extensions.
It also accepts ZIP archives of these files and skips paths already in use, excluded paths, and unsupported files.
The folder’s **Send updates** setting controls when MARS commits the additions. With **Manual**, use **Sync now** to send them.
You can rename new files and folders before the first send. Read-only GitHub folders do not accept local imports.
The **Pending Sync** clock marks new files and their containing folders until GitHub confirms the upload.
Hover over or focus the clock to see the time until the next upload. The tooltip also shows manual or paused sync.
An empty folder has no files to send, so it has no clock. Open **Sync** to see how many new files still need to reach GitHub.

MARS follows the latest GitHub branch tree, including after a force-push. It matches renames when GitHub or file contents identify the move. Upstream deletions remove unedited local copies; files with unsynced changes become independent local copies. MARS never force-pushes.
MARS merges independent GitHub edits against the last common file version. Overlapping edits keep both versions and show **Resolve conflicts**. The full Local and GitHub documents appear beside an editable Result. Pick a side for each conflict or edit and mark it resolved.
If you and GitHub rename the same item to different names, choose **Keep GitHub’s name** or **Use my name** under **Review pending changes**. Keeping GitHub’s name does not write to the repository.

Choose **Exclude from Sync** in a GitHub file or folder menu to hide it on this device. MARS skips matching paths during Sync and keeps cached documents and local edits. To restore items or add `.gitignore` patterns, open **Sync → Sync settings → Manage exclusions** on the repository folder. Rules are case-sensitive and stay tied to paths, not Git renames. Exclusions do not change the repository or its `.gitignore` file.
Use **Compare changes** in the review bar to compare the source side by side. Use the **Show before** eye beside an edited or removed block to see its previous rendered content.
GitHub controls access and retention. GitHub folders and their documents support Full and Short snapshot links, not Live links. Short snapshots use Secutils when selected.

**Share > Copy link** opens one dialog for all links.

| Link | Use it to | Notes |
|------|-----------|-------|
| Snapshot, Full | Send a copy that needs no server | The link contains the document. Long documents make long links. |
| Snapshot, Short | Send a copy as a short link | The browser uploads an encrypted copy. You can delete the link early from the same browser. |
| Live | Let another person view, comment, or edit one document | Changes arrive without a new link. You can disable the link at any time. |

Folders support snapshot links only. Their Copy link dialog omits the Live option.
A link also carries the reading width and the table column widths.
Snapshots omit parent-folder names by default. Under **Advanced**, **Include folder path** adds the complete parent path for Full and Short links.
The checkbox starts unchecked each time **Copy link** opens. Other snapshot copies also omit parent folders.
A document snapshot keeps its saved name, without sibling documents. A folder snapshot keeps the selected folder and its nested contents.
Recipients get the selection under their default folder, or **Shared with me**, with parent folders only when included.
Existing copies keep their placement and names. Temporary recipients get the selection at the session root.
Their reload link keeps the current document and its received folder names. **Read temporarily** retains the original parent path.
An existing snapshot stays unchanged. Create a new link to include a later rename or move.

### Sync your devices

1. Open the document or folder menu and select **Sync**.
2. Select **Sync settings → Sync link** on an existing connection. Open that link on the other device. The link expires after 10 minutes.
3. Make sure that both devices show the same code. Then approve the code on the first device.
4. On the other device, keep the download dialog open until **Sync connected** appears.

After setup, the first window can close. New documents in a synced folder join Sync automatically.
New files have a pending badge until registration and the folder manifest are complete.
Registration retries retain the same remote identity and survive reloads. Multiple tabs share enrollment through browser locks.
The Sync dialog shows unfinished enrollment. **Sync now** retries it.
Open Sync dialogs update status, pending counts, and enrollment errors as they change.
Status updates preserve keyboard focus and do not interrupt a footer action.
An enrollment failure shows its reason in the child and folder Sync dialogs, including after a reload.
At the item limit, the dialog explains that files remain local and suggests separate, smaller synced folders.

Recovery from incomplete imports is automatic. MARS retains local text and comments, and archives a saved replica before restoring its binding.
The Sync dialog for a child shows its own status and the name of its synced folder.
**Manage folder Sync** opens the folder settings. **Back** returns to the child status.
Device settings and Sync links apply to the complete synced folder.

### Folder Sync settings

Open **Sync** on a Personal Sync or GitHub folder. The **Sync settings** gear sits next to **Close**. The settings apply to that folder in this browser.
**Receive updates** sets the time between checks for remote changes. MARS receives updates only while the tab is visible and online.
**Send updates** sets how long MARS waits after your last edit. Each new edit starts the wait again. MARS keeps the edits in the local library.
If you select **Manual**, use **Sync now** to run that direction. **Sync now** runs both directions when the connection can send.
Without a GitHub credential, **Send updates** is disabled at **Never**. **Sync now** does not send GitHub updates while **Never** is selected.

Personal Sync waits 5 seconds by default in both directions. GitHub waits 1 minute with a token and receives every 3 minutes without one.
The settings do not change initial setup, access management, or the explicit Personal Sync action **Delete everywhere**.

### Folder Sync maintenance

Legacy disconnected copies and mismatched saved state remain outside synced folders, under **Local copies**.
MARS preserves their saved data instead of uploading them again. A copy can explicitly move into Sync after disconnection.

Synced files and folders have a small blue Sync mark inside their existing icon.
The default folder keeps its star instead. Separate badges show on Sync roots, pending files, independent Live links, and individually ended connections.
Healthy children have no separate badge. Their menus and status dialogs still show Sync details.

**Disconnect this device** keeps the local copy and leaves other devices connected.
For a synced folder, this action disconnects the complete folder. A copy that leaves folder Sync moves outside the synced folder.
**Delete everywhere** deletes a synced document or folder from every paired device, including when a paired device starts the deletion.
Offline devices apply the deletion after they reconnect. Unsent edits stay separately under **Recovered Sync copies**.

Limits: one IP address can create 50 Sync collections each hour.
One Sync collection holds at most 1,000 items, including its root folder, nested folders, and documents already connected.
Local imports do not have this Sync item limit.
Connected content expires after 30 days without activity. When you open a document or folder, the period starts again.

### Live links

- The owner selects **Can view**, **Can comment**, or **Can edit**, and an expiry of 1, 7, 14, or 30 days.
- A recipient opens the document in a temporary session. **Save live document to library** keeps it.
- **Keep as local copy** stops updates for that recipient only. **Stop sharing** disables every Live link of the document.
- A recipient can forward an active link with **Copy link > Live**. The access and the expiry do not change.
- Revocation stops future access. It cannot erase a copy that a recipient saved.

The header shows the connection status. **Up to date** means that the service acknowledged your upload.
It does not mean that another person read the document.

### Backup and recovery

**Download** and **Export all** write readable Markdown, or a ZIP of it.
If the selection contains connected documents, the option **Include connections and pending changes** adds one encrypted recovery file.
That file holds the Sync and Live credentials and the changes that are not uploaded. It uses a separate password of 12 or more characters.

To restore, import the ZIP and select **Restore connections**. Existing library documents do not change.
Close MARS on the old device before you restore its credentials in another profile.

CAUTION: Keep the backup password. Secutils.dev cannot recover it.

### Delete

| Choice | Result |
|--------|--------|
| **Delete everywhere** (personal Sync) | Deletes the document or folder and its synced contents from every paired device. Offline deletions remain queued after reload. |
| **Delete document** or **Delete folder** (sharing source) | Deletes the local selection and its owned live content from the service. Saved copies on other devices remain with a broken-link icon. |
| **Delete document** (live recipient) | Deletes this browser's copy only. The owner's link stays active. |

Personal Sync offers **Delete everywhere**, not **Delete local copy**. Shared deletion is permanent and has no **Undo** action.
Source deletion also has no **Undo** action. A failed remote cleanup keeps the local document and resumes after reload.
**Disconnect this device** keeps an independent copy instead. Independent descendants move outside a deleted synced folder.
Unsent edits retain their review data and a connection archive under **Recovered Sync copies**.
Live recipients, independent copies, snapshots, and downloaded files are not remotely deleted.
Old deletions without signed receipts retain their existing local copies.

Short snapshot links stay available until they expire. To delete one early, use **Share** before you delete the document.
The delete dialog shows the live-link count in bold and offers one delete button beside **Cancel**.

### Temporary sessions

A temporary session keeps documents in memory and does not read or write the library.

- Start one with **New > New temporary document** or **Document options > Read temporarily**.
- MARS also starts one when the browser denies storage or the storage quota is full.
- The address bar holds the current document, so a reload restores it. Export other documents before you close the tab.
- **Save current to library** moves the current document into the library.

Temporary mode is not private browsing. Browser history can keep the document fragment.

### Export workspace

**Export…** opens a dialog with HTML and PDF tabs. `Ctrl/Cmd+P` opens the PDF tab.

- **HTML**: a standalone file with optional table of contents, find, PDF button, and embedded Markdown source.
- **PDF**: A4 or Letter, portrait or landscape. **Print / Save PDF** sends the prepared pages to the browser print dialog.
- **Download Markdown** keeps frontmatter, line endings, and review threads. HTML and PDF exclude review threads.

An export contains the same sanitized HTML as the preview (see [Embedded HTML](#embedded-html)).
Images, fonts, and map tiles in an export can still load from the network.

### Embedded HTML

A document can come from another person, and the page holds your library and your connection keys.
For that reason MARS sanitizes the HTML in every document, comment, and export before it shows it.

- Removed: `script`, `style`, `iframe`, `object`, `embed`, `form` controls, inline `svg` and `math`, event handlers, and `javascript:` URLs.
- Removed attributes: `style`, `class`, `id`, `name`, and `data-*`.
- Kept: text-level and structural tags such as `<sub>`, `<kbd>`, `<br>`, `<details>`, `<img>`, and `<a href>`.

The Markdown source does not change. **Download Markdown** keeps the original HTML.

`<details>` blocks support Markdown in their bodies and inline formatting in their `<summary>` labels.
Blank lines after `</summary>` are optional. Headings, lists, and nested disclosures stay inside the collapsed block.
MARS edits each top-level disclosure as one source block. Its HTML attributes follow the same safety policy.

```markdown
<details>
<summary>**Section title**</summary>
## Heading inside the section

Text with **bold**, `code`, and [links](https://example.com).
</details>
```

### Table editing

Click a table cell in Preview to show its row and column handles.

- Double-click a cell to edit its Markdown. Escape or `Ctrl/Cmd+Enter` applies the edit. Enter adds a line break (`<br>`).
- Drag a header boundary to resize two adjacent columns. Drag a handle to move a row or a column.
- The handle menus insert, remove, move, and align. Each action is one undo step.

MARS stores column proportions in a one-line comment before the table. Files, links, and exports keep it:

```markdown
<!-- su-table {"v":1,"cols":[0.25,0.75]} -->
| Name | Status |
| --- | --- |
| Alice | Ready |
```

Raw HTML tables are read-only.

### Search

The sidebar search box matches document names, folder names, document text, and review comments.
Smart search is optional and off by default. It finds passages by meaning with an embedding model that runs in the browser.
The model downloads from Hugging Face once. Document text and queries stay in the browser.
Renames reuse vectors with **Best speed**. **Best quality** includes the document name in each passage, so a rename requires new vectors.
Tabs share completed vectors and use browser locks to avoid duplicate inference.
**Pause indexing** stops after the current batch of up to eight passages. Hidden tabs stop indexing and resume when visible.
Completed batches of an incomplete document remain in the same open tab for resume. A reload keeps only complete, saved entries.
See [src/search/README.md](src/search/README.md) for models, devices, and index behavior.

### Linked files

In Chromium, a file that you open with **Open** or a drop stays linked to the document.
MARS offers a reload when the file changes on disk. **Reload linked files automatically** makes the reload automatic.
Firefox and Safari do not support the necessary file API. Remote edits from Sync or Live never write to a linked file.

## Develop

Run commands in `dev/tools/mars/`.

```bash
npm ci
npm test            # Unit tests (node --test)
npm run typecheck
npm run format      # Prettier. CI runs `npm run format:check`.
npm run serve       # Build, then serve http://localhost:7373/ and /llms.txt
```

`npm run serve` builds the same page that deployment serves. It runs the responder script on an in-memory key-value store,
so short links, Sync, and Live links work offline.
[AGENTS.md](AGENTS.md#verify-a-change) lists the browser tests and the full verification procedure.

### Layout

| Path | Contents |
|------|----------|
| `index.html` | The page shell, the Privacy and Credits dialogs, and the snapshot responder script |
| `src/main.ts`, `src/app.ts` | Startup and the document tree state |
| `src/doc/` | Renderer, HTML sanitizer, block and table editing, review changes, diagrams |
| `src/share/`, `src/io/` | Links, incoming copies, imports, and downloads |
| `src/store/`, `src/tree/` | IndexedDB or memory storage, and the tree model |
| `src/sync/` | Sync and Live links: client engine, cryptography, and the service side. `manager/` holds the client connection manager, and `responder/` the service actions. |
| `src/search/`, `eval/` | Sidebar search, smart search, and the search-quality evaluation |
| `src/export/` | HTML and PDF export |
| `src/platform/`, `src/ui/` | Analytics, feature flags, diagnostics, and UI primitives |
| `test/` | Unit tests. Browser tests are in `e2e/tools/mars*.spec.ts`. |

`npm run build` writes `dist/mars.js` (the app) and `dist/mars-sync-responder.js` (the Sync part of the responder).
Deployment inlines the app into `index.html` and publishes it as a Secutils.dev webhook responder.

`make deploy-mars-dev` publishes only the dev MARS app and skill to `mars-dev.secutils.dev`.
It uses `SECUTILS_DEV_DEMO_API_KEY`, finds the two dev responders by location, and leaves production discovery files untouched.
For scoped browser tests on dev, set `SECUTILS_DEV_MARS_TEST_OPERATOR_KEY` in the test process from an ignored local file.
It must match the dev demo account's `MARS_STATS_API_KEY` secret. Do not reuse the production operator key.
`package.json` pins every dependency to an exact version.

### Developer flags and diagnostics

Flags belong to the browser profile. A change updates open tabs and survives a reload.

```text
?flags=debug,experimental              # Replace all flags
?flags=debug:sync,experimental:live_links  # Scoped flags
?flags=debug,-debug:sync               # Category flag with a scoped opt-out
?flags=off                             # Clear all flags
?debug=sync&experimental=live_links    # Change one category only
?debug=off                             # Clear one category
```

While a flag is set, **Developer tools** appears beside Privacy and Credits.
It holds **Copy debug report** and the controls that turn flags off.
The console API does the same without a dialog:

```js
marsFlags.set('debug:sync,experimental:live_links');
marsFlags.enable('debug', 'sync');
marsFlags.disable('debug');
marsFlags.clear();
marsFlags.list();
copy(marsDebug.report());
```

A report contains browser capabilities, timing, counts, setup steps, HTTP statuses, and fixed error codes.
It excludes document names, content, identifiers, URLs, keys, and raw errors.
The latest 500 trace events stay in tab memory. MARS never uploads a report.
Experimental flags are client opt-ins, not authorization.

### Isolated browser-test data

Browser tests that write to the service use `e2e/tools/_mars_test.ts`, not the plain Playwright `test`.
The fixture registers a test scope, and every record of the test stays under `testing/v1/data/<scope>/`.
User records are outside this namespace. Teardown deletes the complete scope.

Only the Node test process holds the operator credential. The browser gets a scope capability that expires after one hour.
The local preview and the tests use the operator key `local-operator-secret` by default.
To use another key, set `MARS_STATS_API_KEY` for the preview and `MARS_TEST_OPERATOR_KEY` for the tests to the same value.

If a run stops before teardown, run the cleanup from the repository root:

```bash
# List test scopes. The output contains no capabilities and no user content.
node --env-file=.env scripts/mars-test-cleanup.ts --list https://mars.secutils.dev
# Remove expired or interrupted test scopes only.
node --env-file=.env scripts/mars-test-cleanup.ts --expired https://mars.secutils.dev
# Resume one recorded scope after a lost cleanup response.
node --env-file=.env scripts/mars-test-cleanup.ts <private-manifest.json> https://mars.secutils.dev
```

CAUTION: Do not clear `sync/v1/` or the snapshot prefixes as test cleanup. Those prefixes hold user data.
