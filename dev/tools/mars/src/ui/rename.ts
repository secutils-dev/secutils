// Rename feedback shared by the sidebar and the document title. Name changes use the app's
// persistence queue, not the Markdown undo stack. Pending text is saved before either write.
import * as app from '../app.ts';
import * as viewer from '../doc/viewer.js';
import { githubRoot } from '../github/binding.ts';
import { changeGitHubFiles } from '../github/files.ts';

/** Saves a name and offers Undo for a rename, but not for initial naming. Failures retain the saved name. */
export async function renameNode(id: string, name: string) {
    try {
        const n = app.node(id),
            repo = githubRoot(app.state.nodes, n);
        if (n && repo && n.id !== repo.id) {
            if (!repo.github?.write || n.name === name.trim()) return;
            await changeGitHubFiles(repo.id, { kind: 'rename', id, name });
            return;
        }
        await viewer.flush();
        const result = await app.rename(id, name);
        if (!result?.undo) return;
        const { name: savedName, undo } = result;
        const run = async () => {
            try {
                await viewer.flush();
                viewer.toast((await undo()) ? 'Rename undone' : 'Rename changed again. Nothing was undone.');
            } catch {
                viewer.toast('rename-undo-failed: Could not undo the rename. Try again.', { label: 'Undo', run });
            }
        };
        viewer.toast(`Renamed to "${savedName}"`, { label: 'Undo', run });
    } catch (error) {
        const n = app.node(id);
        viewer.toast(
            n && githubRoot(app.state.nodes, n) && error instanceof Error
                ? error.message
                : 'rename-failed: Could not save the name. Try again.',
        );
    }
}
