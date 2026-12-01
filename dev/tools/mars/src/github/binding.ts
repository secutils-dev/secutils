// Browser-local attachment identity. A title is never used as a Git path.
import { ancestors, type TreeNode } from '../tree/model.ts';

/** Find the GitHub root for a row, without interpreting a local folder name as a remote path. */
export const githubRoot = (nodes: TreeNode[], node?: TreeNode): TreeNode | undefined =>
    node && (node.github ? node : ancestors(nodes, node.id).find((parent) => parent.github));

/** Counts unacknowledged files in the visible library, by file and by containing GitHub folder. */
export function pendingGitHubAdditions(nodes: TreeNode[]) {
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const counts = new Map<string, number>();
    for (const node of nodes) {
        const file = node.githubFile;
        if (file?.sha !== '' || !byId.get(file.root)?.github) continue;
        const seen = new Set<string>();
        for (let item: TreeNode | undefined = node; item && !seen.has(item.id);) {
            seen.add(item.id);
            counts.set(item.id, (counts.get(item.id) ?? 0) + 1);
            if (item.id === file.root || !item.parentId) break;
            item = byId.get(item.parentId);
        }
    }
    return counts;
}
