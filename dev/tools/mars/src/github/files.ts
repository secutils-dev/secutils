// Explicit GitHub operations publish against a fresh, complete tree, never a filtered or stale view.
import * as app from '../app.ts';
import * as db from '../store/db.ts';
import * as viewer from '../doc/viewer.js';
import type { InputOperation } from '../io/input.ts';
import { openThreads } from '../share/merge.ts';
import { ancestors, descendants, newId, nextOrder, textBytes, type TreeNode } from '../tree/model.ts';
import { MAX_FILE_BYTES, validPath, writablePath } from './api.ts';
import { githubRoot } from './binding.ts';
import { excludedJobPath, githubExclusion } from './exclusions.ts';
import { knownGitHubPaths, scheduleGitHubSync, withGitHubJobLock } from './workspace.ts';
import type { StructuralJob } from './structure.ts';

type FileAction =
    | { kind: 'create' | 'duplicate'; name: string; text: string; parent: string; originalPath?: string }
    | { kind: 'folder'; name: string; parent: string }
    | { kind: 'rename'; name: string; id: string }
    | { kind: 'delete'; id: string };

const excludedChange = () => new Error('This change touches an excluded path. Include it in Sync before continuing.');

const validSegment = (name: string) =>
    !!name.trim() && !/^[.]+$/.test(name) && name.toLowerCase() !== '.git' && !/[/\\\x00-\x1f\x7f]/.test(name);

function pathSegment(name: string) {
    if (!validSegment(name)) throw new Error('Use a file or folder name without slashes or special path characters.');
    return name;
}

const join = (parent: string, name: string) => (parent ? `${parent}/${name}` : name);
const folderPath = (nodes: TreeNode[], folder: TreeNode, root: string) =>
    folder.id === root
        ? ''
        : [...ancestors(nodes, folder.id), folder]
              .filter((n) => n.id !== root)
              .map((n) => pathSegment(n.name))
              .join('/');
const extension = (path: string) => path.match(/\.(?:md|markdown|mdx|txt)$/i)?.[0] ?? '.md';

// Old versions queued remote jobs even when there were no tracked files to rename. Keep the
// optimistic names, rebind the unsent files, and release the rows without contacting GitHub.
function settleLocalRenames(jobs: StructuralJob[], nodes: TreeNode[]) {
    const changed: TreeNode[] = [];
    for (const job of [...jobs]) {
        if (
            job.kind !== 'rename' ||
            !job.folder ||
            (job.blocked && job.blocked.reason !== 'source') ||
            job.files.some((file) => file.sha || file.attemptedSha)
        )
            continue;
        const items = nodes.filter((node) => node.githubChange?.id === job.id);
        if (items.some((node) => node.githubFile?.sha)) continue;
        for (const item of items) {
            const file = job.files.find((file) => file.id === item.id);
            if (item.githubFile && file?.to) item.githubFile = { ...item.githubFile, path: file.to };
            delete item.githubChange;
            changed.push(item);
        }
        jobs.splice(jobs.indexOf(job), 1);
    }
    return changed;
}

async function editWorkingTree<T>(
    root: string,
    edit: (
        jobs: StructuralJob[],
        nodes: TreeNode[],
        repo: TreeNode,
        paths: Set<string>,
    ) => ReturnType<Parameters<typeof db.updateGitHubJobs<T>>[1]>,
) {
    await viewer.flush();
    return withGitHubJobLock(root, () =>
        app.serializePersistence(async () => {
            const known = await knownGitHubPaths(root, []);
            const result = await db.updateGitHubJobs(root, (jobs, nodes) => {
                const repo = nodes.find((node) => node.id === root)!;
                if (!repo.github?.write) throw new Error('This folder is no longer writable on GitHub.');
                const settled = settleLocalRenames(jobs, nodes);
                const paths = new Set([
                    ...known,
                    ...nodes.flatMap((node) => (node.githubFile?.root === root ? [node.githubFile.path] : [])),
                ]);
                for (const job of jobs) for (const file of job.files) if (file.to) paths.add(file.to);
                const result = edit(jobs, nodes, repo, paths);
                result.changed.push(...settled);
                return result;
            });
            await app.load();
            return result;
        }),
    );
}

/** Saves a rename or delete in the working tree. Only tracked files need a structural GitHub job. */
async function queueGitHubStructure(root: string, action: Extract<FileAction, { id: string }>) {
    let open: string | null = null;
    const pending = await editWorkingTree(root, (jobs, nodes, repo, paths) => {
        open = app.state.currentId;
        const selected = nodes.find((n) => n.id === action.id);
        if (!selected || selected.id === root || githubRoot(nodes, selected)?.id !== root)
            throw new Error('This item is no longer writable on GitHub.');
        const items = [selected, ...descendants(nodes, selected.id)];
        const ids = items.map((n) => n.id);
        if (items.some((n) => n.githubChange) || ancestors(nodes, selected.id).some((n) => n.githubChange))
            throw new Error('Finish the pending GitHub change before changing this item again.');
        const folder = selected.kind === 'folder';
        const from = folder ? folderPath(nodes, selected, root) : selected.githubFile?.path;
        if (!from) throw new Error('This file is not synced with GitHub.');
        const name = action.kind === 'rename' ? pathSegment(action.name.trim()) : selected.name;
        if (action.kind === 'rename' && name === selected.name) return { value: false, changed: [] };
        if (
            action.kind === 'rename' &&
            nodes.some(
                (n) =>
                    n.id !== selected.id &&
                    n.parentId === selected.parentId &&
                    n.name === name &&
                    n.githubChange?.kind !== 'delete',
            )
        )
            throw new Error('That name already exists in this folder.');
        const to =
            action.kind === 'rename'
                ? join(from.split('/').slice(0, -1).join('/'), name + (folder ? '' : extension(from)))
                : undefined;
        const files = items
            .filter((n) => n.kind === 'doc')
            .map((n) => {
                const file = n.githubFile;
                if (
                    !file ||
                    file.root !== root ||
                    !writablePath(file.path) ||
                    file.conflict ||
                    (folder && !file.path.startsWith(`${from}/`))
                )
                    throw new Error('Resolve conflicts and unsupported files before changing this item.');
                return {
                    id: n.id,
                    from: file.path,
                    sha: file.sha,
                    ...(to ? { to: folder ? `${to}${file.path.slice(from.length)}` : to } : {}),
                };
            });
        const id = newId(),
            job: StructuralJob = {
                id,
                node: selected.id,
                kind: action.kind,
                name: selected.name,
                ids,
                from,
                to,
                folder,
                files,
            };
        if (excludedJobPath(job, githubExclusion(repo.githubExcludes))) throw excludedChange();
        const localPaths = new Set(files.map((file) => file.from));
        if (
            files.every((file) => !file.sha) &&
            (!folder || ![...paths].some((path) => path.startsWith(`${from}/`) && !localPaths.has(path)))
        ) {
            if (!to) return { value: files.length > 0, changed: [], remove: ids };
            if ([...paths].some((path) => path === to || path.startsWith(`${to}/`) || to.startsWith(`${path}/`)))
                throw new Error(`That GitHub path is already in use: ${to}`);
            if (!validPath(to) || files.some((file) => !validPath(file.to)))
                throw new Error('The new GitHub path is too long. Use a shorter name.');
            selected.name = name;
            const byId = new Map(files.map((file) => [file.id, file]));
            for (const item of items) {
                const file = byId.get(item.id);
                if (item.githubFile && file?.to) item.githubFile = { ...item.githubFile, path: file.to };
            }
            return { value: files.length > 0, changed: items };
        }
        if (files.some((file) => !file.sha)) throw new Error('Sync the new files before changing this folder.');
        if (items.length > 100) throw new Error('This folder has too many items to change at once.');
        jobs.push(job);
        selected.name = name;
        for (const item of items) item.githubChange = { id, kind: job.kind };
        return { value: true, changed: items };
    });
    if (open && app.state.currentId === null && !app.node(open)) app.closeDoc();
    else if (app.state.currentId === action.id && action.kind === 'rename')
        viewer.renameDocument(app.node(action.id)!.name);
    if (pending) scheduleGitHubSync(root);
}

/** Explicit changes to newer upstream paths require review. Cancel restores the original local item. */
export async function reviseGitHubStructure(
    root: string,
    expected: StructuralJob,
    resolution:
        | { kind: 'cancel' }
        | { kind: 'keep-upstream' }
        | { kind: 'use-my-name' }
        | { kind: 'rename'; name: string }
        | { kind: 'delete-latest'; path: string; sha: string },
) {
    await viewer.flush();
    await withGitHubJobLock(root, () =>
        app.serializePersistence(async () => {
            await db.updateGitHubJobs(root, (jobs, nodes) => {
                const job = jobs.find((item) => item.id === expected.id);
                if (!job || JSON.stringify(job) !== JSON.stringify(expected))
                    throw new Error('This change moved on. Reopen Sync to review the latest version.');
                if (job.kind === 'rename' && job.files.some((file) => file.attemptedSha) && !job.blocked)
                    throw new Error('Sync first to check whether GitHub accepted the rename.');
                const items = nodes.filter((n) => n.githubChange?.id === job.id);
                const selected = items.find((n) => n.id === job.node);
                if (!selected) throw new Error('The local item no longer exists.');
                const excludes = githubExclusion(nodes.find((n) => n.id === root)?.githubExcludes);
                if (resolution.kind === 'keep-upstream' || resolution.kind === 'use-my-name') {
                    if (job.kind !== 'rename' || job.blocked?.reason !== 'renamed')
                        throw new Error('Sync again to check where GitHub moved this item.');
                    const upstream = job.blocked.path;
                    const keep = resolution.kind === 'keep-upstream' || upstream === job.to;
                    // Earlier versions imported the upstream path before reporting the conflict.
                    // Reconcile those duplicates in the same transaction without losing local edits.
                    const duplicates = nodes.filter(
                        (n) =>
                            !n.githubChange &&
                            n.githubFile?.root === root &&
                            job.files.some(
                                (file) => n.githubFile?.path === `${upstream}${file.from.slice(job.from.length)}`,
                            ),
                    );
                    const duplicateFolders = job.folder
                        ? [
                              ...new Map(
                                  duplicates
                                      .flatMap((node) => ancestors(nodes, node.id))
                                      .filter((n) => n.id !== root && !n.githubChange)
                                      .map((n) => [n.id, n]),
                              ).values(),
                          ]
                        : [];
                    for (const file of job.files) {
                        const path = `${upstream}${file.from.slice(job.from.length)}`;
                        delete file.attemptedSha;
                        file.from = path;
                        const original = items.find((item) => item.id === file.id);
                        if (original?.githubFile) original.githubFile = { ...original.githubFile, path };
                    }
                    job.from = upstream;
                    if (excludedJobPath(job, excludes)) throw excludedChange();
                    if (keep) {
                        jobs.splice(jobs.indexOf(job), 1);
                        const name = upstream.split('/').at(-1)!;
                        selected.name = job.folder ? name : name.slice(0, -extension(name).length);
                        for (const item of items) delete item.githubChange;
                    } else {
                        delete job.blocked;
                        for (const item of items) item.githubChange = { id: job.id, kind: 'rename' };
                    }
                    const candidates = duplicateFolders
                        .filter((folder) => {
                            const path = folderPath(nodes, folder, root);
                            return path === upstream || path.startsWith(`${upstream}/`);
                        })
                        .sort((a, b) => folderPath(nodes, a, root).length - folderPath(nodes, b, root).length);
                    return {
                        value: undefined,
                        changed: items,
                        dropDuplicateGitHubNodes: duplicates.map((node) => node.id),
                        pruneGitHubFolders: candidates.map((node) => node.id),
                        clearIndex: true,
                    };
                } else if (resolution.kind === 'cancel') {
                    jobs.splice(jobs.indexOf(job), 1);
                    selected.name = job.name;
                    for (const item of items) delete item.githubChange;
                } else {
                    if (resolution.kind === 'rename') {
                        if (job.kind !== 'rename') throw new Error('This item is not waiting to be renamed.');
                        const name = pathSegment(resolution.name.trim());
                        if (
                            nodes.some(
                                (n) =>
                                    n.id !== selected.id &&
                                    n.parentId === selected.parentId &&
                                    n.name === name &&
                                    n.githubChange?.kind !== 'delete',
                            )
                        )
                            throw new Error('That name already exists in this folder.');
                        const to = join(
                            job.from.split('/').slice(0, -1).join('/'),
                            name + (job.folder ? '' : extension(job.from)),
                        );
                        if (to === job.from) throw new Error('Choose a different name, or cancel the rename.');
                        job.to = to;
                        selected.name = name;
                        for (const file of job.files) {
                            file.to = job.folder ? `${to}${file.from.slice(job.from.length)}` : to;
                            delete file.attemptedSha;
                        }
                    } else {
                        if (
                            job.kind !== 'delete' ||
                            job.blocked?.reason !== 'source' ||
                            job.blocked.path !== resolution.path ||
                            job.blocked.sha !== resolution.sha
                        )
                            throw new Error('Review the latest version before approving deletion.');
                        job.files.find((file) => file.from === resolution.path)!.sha = resolution.sha;
                    }
                    if (excludedJobPath(job, excludes)) throw excludedChange();
                    delete job.blocked;
                    for (const item of items) item.githubChange = { id: job.id, kind: job.kind };
                }
                return { value: undefined, changed: items };
            });
            await app.load();
            if (app.state.currentId === expected.node && app.current()) viewer.renameDocument(app.current()!.name);
        }),
    );
    scheduleGitHubSync(root);
}

function writableFolder(nodes: TreeNode[], parent: string, root: string) {
    const folder = nodes.find((node) => node.id === parent && node.kind === 'folder');
    if (!folder || githubRoot(nodes, folder)?.id !== root)
        throw new Error('This folder is no longer writable on GitHub.');
    if ([folder, ...ancestors(nodes, parent)].some((node) => node.githubChange))
        throw new Error('Finish the pending GitHub change before adding to this folder.');
    return folder;
}

function workingNode(kind: TreeNode['kind'], name: string, parentId: string, order: number): TreeNode {
    const now = Date.now();
    return { kind, id: newId(), name, parentId, order, createdAt: now, updatedAt: now };
}

function workingFile(node: TreeNode, root: string, path: string, text: string): TreeNode {
    return {
        ...node,
        originId: node.id,
        threads: openThreads(text),
        size: textBytes(text),
        // Only a verified upstream acknowledgement sets the baseline.
        githubFile: { root, path, sha: '' },
    };
}

/** Saves a GitHub file or folder change locally. A scheduled or manual send publishes files. */
export async function changeGitHubFiles(root: string, action: FileAction) {
    if ('id' in action) return queueGitHubStructure(root, action);
    const id = await editWorkingTree(root, (_jobs, nodes, repo, paths) => {
        const selected = writableFolder(nodes, action.parent, root);
        const folder = action.kind === 'folder';
        const name = pathSegment(action.name.trim());
        const path = join(
            folderPath(nodes, selected, root),
            folder ? name : name + extension(action.originalPath ?? ''),
        );
        if (!validPath(path)) throw new Error('The GitHub path is too long. Use a shorter name.');
        if (githubExclusion(repo.githubExcludes)(folder ? `${path}/` : path)) throw excludedChange();
        if ([...paths].some((other) => other === path || other.startsWith(`${path}/`) || path.startsWith(`${other}/`)))
            throw new Error(`That GitHub path is already in use: ${path}`);
        const node = workingNode(folder ? 'folder' : 'doc', name, selected.id, nextOrder(nodes, selected.id));
        if (folder) {
            selected.open = true;
            return { value: node.id, changed: [selected, { ...node, open: true }] };
        }
        return {
            value: node.id,
            changed: [workingFile(node, root, path, action.text)],
            texts: { [node.id]: action.text },
        };
    });
    if (action.kind !== 'folder') scheduleGitHubSync(root);
    return id;
}

/** Adds supported text files atomically, preserving relative paths and leaving existing paths alone. */
export async function importGitHubFiles(
    root: string,
    parent: string,
    files: { sourcePath: string[]; name: string; text: string }[],
    input: InputOperation,
) {
    const ids = await editWorkingTree(root, (jobs, nodes, repo, paths) => {
        input.check();
        const target = writableFolder(nodes, parent, root);
        const base = folderPath(nodes, target, root);
        const excludes = githubExclusion(repo.githubExcludes);
        const folders = new Map(nodes.filter((n) => n.kind === 'folder').map((n) => [`${n.parentId}/${n.name}`, n]));
        const nextOrders = new Map<string | null, number>();
        for (const n of nodes) nextOrders.set(n.parentId, Math.max(nextOrders.get(n.parentId) ?? 0, n.order + 1));
        const orderFor = (id: string) => {
            const order = nextOrders.get(id) ?? 0;
            nextOrders.set(id, order + 1);
            return order;
        };
        const directories = new Set<string>();
        const reserve = (path: string) => {
            paths.add(path);
            for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1))
                directories.add(path.slice(0, end));
        };
        for (const path of paths) reserve(path);
        const changed = new Map<string, TreeNode>();
        const texts: Record<string, string> = {};
        const ids: string[] = [];
        for (const { sourcePath, name, text } of files) {
            const path = join(base, sourcePath.join('/'));
            if (
                !sourcePath.every(validSegment) ||
                !validPath(path) ||
                !writablePath(path) ||
                excludes(path) ||
                paths.has(path) ||
                directories.has(path) ||
                text.includes('\0') ||
                textBytes(text) > MAX_FILE_BYTES ||
                jobs.some(
                    (job) => job.folder && [job.from, job.to].some((prefix) => prefix && path.startsWith(`${prefix}/`)),
                )
            )
                continue;
            const segments = sourcePath.slice(0, -1);
            const parents = segments.map((_, i) => join(base, segments.slice(0, i + 1).join('/')));
            if (parents.some((path) => paths.has(path) || excludes(`${path}/`))) continue;
            let folder = target;
            for (const segment of segments) {
                const key = `${folder.id}/${segment}`;
                const child = folders.get(key) ?? {
                    ...workingNode('folder', segment, folder.id, orderFor(folder.id)),
                    open: true,
                };
                folders.set(key, child);
                folder.open = true;
                changed.set(folder.id, folder);
                folder = child;
            }
            folder.open = true;
            changed.set(folder.id, folder);
            const node = workingFile(workingNode('doc', name, folder.id, orderFor(folder.id)), root, path, text);
            changed.set(node.id, node);
            texts[node.id] = text;
            ids.push(node.id);
            reserve(path);
        }
        return { value: ids, changed: [...changed.values()], texts };
    });
    if (ids?.length) scheduleGitHubSync(root);
    return ids ?? [];
}
