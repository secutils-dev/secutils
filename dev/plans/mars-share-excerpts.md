# MARS: share an excerpt

## Decision

**Share excerpt** sends a standalone snapshot of the selected passage. It does not send the whole document and highlight the passage.
If collaborators need the whole document for context, a future **Copy link to passage** can take them to a passage in a document they can already open.

## User flow

1. Select text in Preview. The selection toolbar shows **Share excerpt** beside **Comment**.
2. Open **Share excerpt**. The dialog shows the content that the recipient will get and says, “Only this excerpt is shared.”
3. Choose **Full** or **Short**. The Full link contains the excerpt and uploads nothing. The Short link uploads an encrypted excerpt and shows **Expires**.
4. Copy the link. The recipient opens an **Excerpt** in a temporary session and can save it as a separate document.

The dialog has no Live, Access, or folder path controls. The title defaults to **Excerpt**, not the source document name.
**Share excerpt** follows existing snapshot permissions. It does not require permission to edit or comment.
The toolbar action works with keyboard and touch. It does not depend on the user being able to click a floating button.
If the Full link exceeds a practical URL budget, offer Short or **Copy text**. Do not upload or truncate the excerpt automatically.
As with other temporary documents, the recipient's reload link can retain the excerpt in browser history.

## Implementation

1. Capture the selection in `dev/tools/mars/src/doc/viewer.js` before the dialog takes focus. Pass it to the share code through the viewer host API.
   Keep only text from the current Preview.
   Preserve paragraph and code line breaks. Exclude hidden text, tool controls, and generated labels. Reject a stale selection and ask the reader to select again.
   Use the same rule after a pending block or table edit changes the Preview.
2. Start with literal text. Encode it as Markdown without treating selected characters as markup. Do not expand the selection to recover formatting.
   The formatter's `selectionSourceRange` can expand to a whole formatted run. That is correct for editing, but it can reveal unselected text in a share.
   Later, preserve supported formatting from the selected rendered content. Do not include link targets or media that the preview does not show as part of the excerpt.
3. Reuse the Full and Short snapshot encoders in `dev/tools/mars/src/share/share.ts`. Build an excerpt bundle from the captured text, not the source node.
   Reuse the Copy link controls for format, expiry, and the result. Start the clipboard write in the copy gesture.
   Use a random `excerpt:<uuid>` origin, an empty path, and `t=1`. Exclude source frontmatter, review threads, source identifiers, and connection data.
   Keep the source node ID in the sender's link registry only, so the sender can delete the Short link later.
   Make no library entry on the sender side. Keep the excerpt origin through temporary reloads.
   If the recipient saves the excerpt, use the origin prefix to bypass origin and content matching and add a new document.
4. Keep the Comment limit separate. `startDraft()` rejects indexed selection text over 2,000 UTF-16 code units after trimming.
   The toolbar still offers **Comment**. Show the limit at the selection and keep **Share excerpt** available.
   If users need comments on longer passages, design bounded start and end anchors as a separate change.

## Completion checks

- Open both link formats in a new profile and in one that already has the source document. No action replaces or edits the source.
- Decode the Full link and decrypt the Short snapshot in tests. Neither contains unselected text, hidden URLs, source metadata, or review threads.
- Cover partial words, Unicode, backward selection, several paragraphs, lists, code, and selections longer than the comment limit.
- Cover a stale Preview, keyboard and touch activation, clipboard failure, the size limit, and expiration. Run the browser cases in Chromium, Firefox, and WebKit.
