// A local working copy of a GitHub branch. Pulls compare remote blob identity with saved local text.
// Pending renames and deletions publish only after complete-tree checks; unsupported files stay read-only.
import * as app from '../app.ts';
import * as viewer from '../doc/viewer.js';
import { readFileSource } from '../io/source.ts';
import { openThreads } from '../share/merge.ts';
import * as db from '../store/db.ts';
import {
    acknowledgeGitHubSend,
    githubSchedule,
    githubScheduleKey,
    githubSendPending,
    noteSyncEdit,
    readSchedule,
    resumeGitHubSend,
    saveSchedule,
    syncEdit,
    watchSchedule,
    type SyncSchedule,
} from '../sync/schedule.ts';
import { newId, textBytes, type TreeNode } from '../tree/model.ts';
import {
    gitBlobOid,
    GitHubApi,
    GitHubError,
    writablePath,
    type GitHubFile,
    type GitHubHead,
    type GitHubSource,
    type GitHubTreeEntry,
} from './api.ts';
import { githubRoot } from './binding.ts';
import { excludedJobPath, githubExclusion } from './exclusions.ts';
import { fileDecision, mergeGitHubText, type GitHubConflict } from './merge.ts';
import { openGitHubToken, type GitHubCredential } from './credentials.ts';
import {
    hasGitHubCredential,
    saveGitHubCredential,
    withGitHubCredential,
    type GitHubAuthorization,
} from './credential-store.ts';
import { findGitHubRenames, similarGitHubRenames } from './reconcile.ts';
import { LOCAL_STRUCTURE_CHANGED, planGitHubStructure, type StructuralJob } from './structure.ts';

const RETRY_MS = 60_000;
const BUSY_RETRY_MS = 1_000;
const MAX_PULL_BYTES = 20 * 1024 * 1024;
const MAX_BATCH_FILES = 30;
const MAX_BATCH_TEXT_BYTES = 4 * 1024 * 1024;
const relativeTime = new Intl.RelativeTimeFormat('en');

interface Session {
    // Named credentials never keep plaintext in a session; each operation reads the current record.
    token: string;
    attachment?: string;
    scope?: string;
    busy?: Promise<string>;
    retryAt?: number;
    receivedAt?: number;
    wakeAt?: number;
    watch?: AbortController;
    receive?: AbortController;
    sendAgain?: boolean;
    message?: string;
    uploadNotice?: string;
    paused?: boolean;
}

interface BranchIndex {
    v: 1;
    source: GitHubSource;
    authenticated: boolean;
    authScope?: string;
    head: GitHubHead;
    files: GitHubFile[];
    checkedAt: number;
}

interface PollState {
    retryAt: number;
    message: string;
    authScope?: string;
}

const getIndex = async (root: string, source: GitHubSource, auth: GitHubAuthorization) => {
    const index = await db.getSide<BranchIndex>('github-index', root);
    return index?.v === 1 &&
        index.source.repository === source.repository &&
        index.source.branch === source.branch &&
        index.authenticated === Boolean(auth.token) &&
        index.authScope === auth.scope
        ? index
        : undefined;
};

/** Paths from the last GitHub check and the supplied working tree, including excluded files. Does not contact GitHub. */
export async function knownGitHubPaths(root: string, workingTree?: TreeNode[]) {
    const [index, nodes] = await Promise.all([
        db.getSide<BranchIndex>('github-index', root),
        workingTree ?? db.allNodes(),
    ]);
    return [
        ...new Set([
            ...(index?.files.map((file) => file.path) ?? []),
            ...nodes.flatMap((node) => (node.githubFile?.root === root ? [node.githubFile.path] : [])),
        ]),
    ];
}

/** Returns the effective schedule for the current attachment, not the credential draft in the dialog. */
export const gitHubScheduleOptions = (source: NonNullable<TreeNode['github']>) =>
    githubSchedule(Boolean(source.credentialId || (source.authenticated ?? source.write)), source.write);

// Serialize same-folder passes across tabs. Automatic passes don't queue behind another tab's work.
async function withBranch<T>(id: string, automatic: boolean, run: () => Promise<T>): Promise<T | undefined> {
    if (!navigator.locks) return run();
    return navigator.locks.request(`mars.github:${id}`, { ifAvailable: automatic }, (lock) =>
        lock ? run() : undefined,
    );
}

/** Serialize an explicit GitHub file operation with pulls, uploads, and disconnect. */
export async function withGitHubWrite<T>(id: string, run: (api: GitHubApi, source: GitHubSource) => Promise<T>) {
    if (disconnecting.has(id)) throw new Error('This folder is disconnecting.');
    return withBranch(id, false, async () => {
        const source = (await db.getNode(id))?.github;
        if (disconnecting.has(id) || !source?.write)
            throw new Error('Connect a write-capable token in Sync to change GitHub files.');
        return authorize(id, source, sessions.get(id), async ({ token }) => {
            if (!token) throw new Error('Connect a write-capable token in Sync to change GitHub files.');
            return run(new GitHubApi(token), source);
        });
    });
}

/** Wait for any in-flight write before resolving a job, even when its token is no longer available. */
export const withGitHubJobLock = <T>(id: string, run: () => Promise<T>) => withBranch(id, false, run);

// Active PATs are held in memory. The library may also hold a sealed credential in a private side record.
const sessions = new Map<string, Session>();
const disconnecting = new Set<string>();

/** Import progress. A zero total means GitHub is still returning branch details. */
export type GitHubProgress = (done: number, total: number, stage: 'details' | 'download' | 'save') => void;

/** Sync status or the next action for a GitHub folder. */
const githubStatus = (id: string) =>
    sessions.get(id)?.message ??
    (!sessions.has(id) && (app.node(id)?.github?.authenticated ?? app.node(id)?.github?.write)
        ? 'Enter a token to resume sync.'
        : '');

/** Reuse a tab-only token when its settings change, without filling it into the form. */
const activeGitHubToken = (id: string) => {
    const source = app.node(id)?.github,
        session = sessions.get(id);
    return !source?.credentialId && session?.attachment === source?.authRevision ? (session?.token ?? '') : '';
};

/** Check for a folder-only token without decrypting it or returning its value to the UI. */
export async function hasFolderGitHubToken(id: string) {
    return !!(activeGitHubToken(id) || (await db.getSide('github-auth', id)));
}

function authorize<T>(
    id: string,
    source: NonNullable<TreeNode['github']>,
    session: Session | undefined,
    run: (auth: GitHubAuthorization) => Promise<T>,
) {
    if (source.credentialId) return withGitHubCredential(source.credentialId, run);
    return (async () => {
        if (!(source.authenticated ?? source.write)) return run({ token: '' });
        const token = (session?.attachment === source.authRevision && session?.token) || (await savedGitHubToken(id));
        if (!token) throw new Error('Enter a token in Sync to resume this GitHub connection.');
        return run({ token, scope: source.authRevision });
    })();
}

/** Stop polling and drop the in-memory token when deleting the local folder. */
export function forgetGitHubSession(id: string) {
    const session = sessions.get(id);
    session?.watch?.abort();
    session?.receive?.abort();
    sessions.delete(id);
    planGitHub();
}

function saveGitHubSession(id: string, session: Session) {
    forgetGitHubSession(id);
    session.watch = new AbortController();
    sessions.set(id, session);
    watchSchedule(githubScheduleKey(id), planGitHub, session.watch.signal);
    planGitHub();
}

/** Stop this browser's GitHub Sync. Keep the folder and its files at their existing locations. */
export async function disconnectGitHub(id: string) {
    if (disconnecting.has(id)) return;
    disconnecting.add(id);
    try {
        await viewer.flush();
        await withBranch(id, false, () =>
            app.serializePersistence(async () => {
                await db.detachGitHubFolder(id);
                forgetGitHubSession(id);
                await app.load();
                viewer.refreshConnection();
            }),
        );
    } finally {
        disconnecting.delete(id);
    }
}

/** Create a local document with a new identity, leaving the read-only GitHub file connected. */
export async function makeGitHubCopy(id: string) {
    await viewer.flush();
    const original = await db.getDocument(id);
    if (!original || !githubReadOnly(original.node)) return;
    const copy = await app.createDoc({
        name: app.uniqueName(`${original.node.name} (copy)`, null),
        parentId: null,
        text: original.text,
        readingWidth: original.node.readingWidth,
    });
    if (app.state.currentId === copy.id) viewer.setViewMode('edit');
}

/** GitHub authorization and local intervals. An absent send interval means read-only, not Manual. */
export interface GitHubSettings {
    authorization: { credentialId: string } | { keepFolderToken: true } | { publicOnly: true };
    schedule: SyncSchedule;
}

/** Save settings without fetching or publishing a branch. Keep local work and the existing folder identity. */
export async function saveGitHubSettings(id: string, expectedRevision: string | undefined, settings: GitHubSettings) {
    if (db.isTemporaryStorage()) throw new Error('Open your library to change GitHub settings.');
    await withBranch(id, false, async () => {
        const root = await db.getNode(id);
        if (!root?.github || root.github.authRevision !== expectedRevision || disconnecting.has(id))
            throw new Error('This GitHub connection changed in another tab. Reopen Sync settings and try again.');
        const { authorization, schedule } = settings;
        const previous = root.github;
        const credentialId = 'credentialId' in authorization ? authorization.credentialId : undefined;
        const reuse = 'keepFolderToken' in authorization;
        const apply = async (auth: GitHubAuthorization) => {
            const authenticated = Boolean(auth.token);
            const write = schedule.send !== undefined;
            if (write && !authenticated) throw new Error('Choose a GitHub credential before allowing writes.');
            const key = githubScheduleKey(id);
            saveSchedule(key, githubSchedule(authenticated, write), schedule);
            if (write && !previous.write) noteSyncEdit(key);
            const session = sessions.get(id);
            const sameCredential = credentialId
                ? credentialId === previous.credentialId
                : !previous.credentialId && (reuse || !(previous.authenticated ?? previous.write));
            if (session && sameCredential && previous.write === write) return;
            const authRevision = newId();
            await app.serializePersistence(async () => {
                const latest = await db.getNode(id);
                if (!latest?.github || latest.github.authRevision !== expectedRevision)
                    throw new Error(
                        'This GitHub connection changed in another tab. Reopen Sync settings and try again.',
                    );
                await db.putNodes(
                    [{ ...latest, github: { ...latest.github, credentialId, authenticated, authRevision, write } }],
                    {},
                    {
                        expectedGitHubRoot: id,
                        replaceGitHubConnection: true,
                        ...(reuse ? {} : { extras: { [`github-auth:${id}`]: null } }),
                    },
                );
                await app.load();
                viewer.refreshConnection();
            });
            saveGitHubSession(id, {
                token: credentialId ? '' : auth.token,
                attachment: authRevision,
                scope: reuse ? authRevision : auth.scope,
                receivedAt: sameCredential ? session?.receivedAt : Date.now(),
            });
        };
        if (credentialId) await withGitHubCredential(credentialId, apply);
        else if (reuse && !previous.credentialId) await authorize(id, previous, sessions.get(id), apply);
        else await apply({ token: '' });
    });
}

/** Import a branch. The folder and its initial settings become available after the download succeeds. */
export async function connectGitHub(
    source: GitHubSource,
    { authorization, schedule }: GitHubSettings,
    signal?: AbortSignal,
    progress?: GitHubProgress,
) {
    if (db.isTemporaryStorage()) throw new Error('Open your library to connect GitHub.');
    progress?.(0, 0, 'details');
    const credentialId = 'credentialId' in authorization ? authorization.credentialId : undefined;
    const authRevision = newId();
    const use = <T>(run: (auth: GitHubAuthorization) => Promise<T>) =>
        credentialId ? withGitHubCredential(credentialId, run) : run({ token: '' });
    const { target, scope } = await use(async ({ token, scope }) => ({
        target: await new GitHubApi(token).resolve(source, signal),
        scope,
    }));
    const existing = app.state.nodes.find(
        (node) =>
            node.github?.repository.toLowerCase() === target.repository.toLowerCase() &&
            node.github.branch === target.branch,
    );
    const rootId = existing?.id ?? newId();
    if (existing && sessions.get(existing.id)?.busy) throw new Error('Wait for the current GitHub sync to finish.');
    const root: TreeNode = existing
        ? { ...existing }
        : {
              id: rootId,
              parentId: null,
              kind: 'folder',
              name: app.uniqueName(target.repository.split('/')[1], null),
              order: app.state.nodes.length,
              createdAt: Date.now(),
              updatedAt: Date.now(),
              open: true,
          };
    return withBranch(root.id, false, () =>
        use(async (auth) => {
            if (scope !== auth.scope) throw new Error('This GitHub credential changed. Try again.');
            if (existing?.github) {
                const current = (await db.getNode(root.id))?.github;
                if (!current || current.authRevision !== existing.github.authRevision)
                    throw new Error('This GitHub connection changed in another tab. Reopen Sync and try again.');
            }
            root.github = {
                ...target,
                write: Boolean(auth.token) && schedule.send !== undefined,
                authenticated: Boolean(auth.token),
                credentialId,
                authRevision,
            };
            const session: Session = {
                token: credentialId ? '' : auth.token,
                attachment: authRevision,
                scope,
                receivedAt: Date.now(),
            };
            const message = await runGitHub(root, session, auth, {
                signal,
                pullOnly: true,
                clearFolderToken: true,
                progress,
                newAttachment: !existing,
                beforeSave: () =>
                    saveSchedule(
                        githubScheduleKey(root.id),
                        githubSchedule(Boolean(auth.token), root.github!.write),
                        schedule,
                    ),
            });
            if (!existing) acknowledgeGitHubSend(githubScheduleKey(root.id), '');
            saveGitHubSession(root.id, session);
            return message;
        }),
    );
}

/** Retrieve a saved token for reconnect without putting it back into the form. */
async function savedGitHubToken(id: string) {
    const auth = await db.getSide<GitHubCredential | null>('github-auth', id);
    return auth ? openGitHubToken(auth, id) : '';
}

/** Save a folder-only PAT under a name and bind this folder to it, without contacting GitHub. */
export async function reuseGitHubToken(id: string, label: { name: string; owner: string }) {
    const credentialId = await withBranch(id, false, async () => {
        const root = await db.getNode(id);
        if (!root?.github || root.github.credentialId) throw new Error('This folder no longer uses its own token.');
        const token = activeGitHubToken(id) || (await savedGitHubToken(id));
        if (!token) throw new Error('This folder has no token to save.');
        const credentialId = await saveGitHubCredential(label, token);
        return app.serializePersistence(async () => {
            const current = await db.getNode(id);
            if (!current?.github) throw new Error('This folder is no longer synced with GitHub.');
            const authRevision = newId();
            await db.putNodes(
                [{ ...current, github: { ...current.github, credentialId, authRevision } }],
                {},
                {
                    expectedGitHubRoot: id,
                    replaceGitHubConnection: true,
                    extras: { [`github-auth:${id}`]: null },
                },
            );
            saveGitHubSession(id, {
                token: '',
                attachment: authRevision,
                receivedAt: sessions.get(id)?.receivedAt ?? Date.now(),
            });
            await app.load();
            return credentialId;
        });
    });
    return credentialId!;
}

/** Forget stale sessions when another tab changes a folder's authorization. */
export async function refreshGitHubSessions(ids: string[]) {
    for (const id of ids) {
        const source = app.node(id)?.github,
            session = sessions.get(id);
        if (session && (!source || session.attachment !== source.authRevision)) forgetGitHubSession(id);
        // A settings change elsewhere in this profile is not a request for a fresh receive.
        if (source && !sessions.has(id)) await restoreGitHubSession(id, source, Date.now());
    }
}

/** Refresh status and retries after a reusable credential changes, without making a request. */
export async function refreshGitHubCredential(id: string) {
    const found = await hasGitHubCredential(id);
    for (const root of app.state.nodes) {
        if (root.github?.credentialId !== id) continue;
        const session = sessions.get(root.id);
        if (!session) continue;
        session.retryAt = undefined;
        session.paused = !found;
        session.message = found ? undefined : 'GitHub Sync is paused. Choose another credential in Sync.';
    }
    planGitHub();
}

/** Resume saved and public connections after reading the browser library. */
export async function restoreGitHubConnections() {
    if (db.isTemporaryStorage()) return;
    for (const node of app.state.nodes) {
        if (node.github && !sessions.has(node.id)) await restoreGitHubSession(node.id, node.github);
    }
    planGitHub();
}

async function restoreGitHubSession(id: string, source: NonNullable<TreeNode['github']>, receivedAt?: number) {
    try {
        const credentialId = source.credentialId;
        const token = credentialId ? '' : await savedGitHubToken(id);
        if (!credentialId && !token && (source.authenticated ?? source.write)) return;
        const paused = credentialId ? !(await hasGitHubCredential(credentialId)) : false;
        if (!sessions.has(id) && app.node(id)?.github?.authRevision === source.authRevision && app.node(id)?.github)
            saveGitHubSession(id, {
                token,
                attachment: source.authRevision,
                receivedAt,
                paused,
                message: paused ? 'GitHub Sync is paused. Choose another credential in Sync.' : undefined,
            });
    } catch {
        // Local documents remain readable. Reconnecting replaces an unavailable credential.
    }
}

type GitHubPass = 'receive' | 'send' | 'manual';

/** Runs an explicit sync, or one automatic direction. Manual never joins a receive-only pass. */
export async function syncGitHub(id: string, pass: GitHubPass = 'manual'): Promise<string> {
    const automatic = pass !== 'manual';
    const source = app.node(id)?.github;
    let session = sessions.get(id);
    if (disconnecting.has(id)) return '';
    if (!session && source?.credentialId) {
        session = { token: '', attachment: source.authRevision };
        saveGitHubSession(id, session);
    }
    if (!source || !session) return Promise.reject(new Error('Reconnect GitHub in this tab to resume sync.'));
    if (session.busy) {
        const status = await session.busy;
        return automatic ? status : syncGitHub(id, pass);
    }
    session.busy = withBranch(id, automatic, async () => {
        const root = await db.getNode(id);
        if (disconnecting.has(id) || !root?.github || (automatic && !githubAvailable())) return '';
        const current = session;
        return authorize(id, root.github, current, async (auth) => {
            if (current.scope !== auth.scope) {
                current.scope = auth.scope;
                current.retryAt = undefined;
                current.message = undefined;
            }
            if ((current.retryAt ?? 0) > Date.now()) return current.message ?? '';
            const key = `github-poll:${id}:${auth.token ? 'auth' : 'public'}`;
            const backoff = await db.getMeta<PollState>(key);
            if (backoff && backoff.authScope === auth.scope && backoff.retryAt > Date.now()) {
                current.retryAt = backoff.retryAt;
                return (current.message = backoff.message);
            }
            const scheduleKey = githubScheduleKey(id);
            const settings = () => readSchedule(scheduleKey, githubSchedule(Boolean(auth.token), root.github!.write));
            const revision = syncEdit(scheduleKey);
            const canSend = () => {
                if (!auth.token || !root.github?.write || disconnecting.has(id)) return false;
                if (pass === 'manual') return true;
                const delay = settings().send;
                return (
                    pass === 'send' &&
                    githubAvailable() &&
                    typeof delay === 'number' &&
                    syncEdit(scheduleKey).marker === revision.marker &&
                    Date.now() >= revision.at + delay
                );
            };
            if (pass === 'receive' && settings().receive === 'manual') return '';
            if (pass === 'send' && (!githubSendPending(scheduleKey) || !canSend())) return '';
            const read = automatic ? new AbortController() : undefined;
            current.receive = read;
            try {
                current.sendAgain = false;
                const message = await runGitHub(root, current, auth, {
                    pass,
                    canSend,
                    signal: read?.signal,
                    canReceive: () => !automatic || (githubAvailable() && settings().receive !== 'manual'),
                });
                if (pass !== 'receive' && canSend() && !current.sendAgain)
                    acknowledgeGitHubSend(scheduleKey, revision.marker);
                if (current.sendAgain) current.wakeAt = Date.now() + BUSY_RETRY_MS;
                return message;
            } catch (error) {
                if (error instanceof GitHubError && error.rateLimited) {
                    await db.setMeta(key, {
                        retryAt: Date.now() + Math.max(RETRY_MS, error.retryAfterMs),
                        message: error.message,
                        authScope: auth.scope,
                    });
                }
                throw error;
            } finally {
                if (current.receive === read) current.receive = undefined;
            }
        });
    })
        .catch((error) => {
            if (error instanceof Error && (error.message === LOCAL_STRUCTURE_CHANGED || error.name === 'AbortError')) {
                session.wakeAt = Date.now() + BUSY_RETRY_MS;
                return '';
            }
            session.message = error instanceof Error ? error.message : 'Could not sync with GitHub.';
            session.retryAt =
                error instanceof GitHubError && error.status === 401
                    ? Infinity
                    : Date.now() + Math.max(RETRY_MS, error instanceof GitHubError ? error.retryAfterMs : 0);
            return session.message;
        })
        .then((message) => {
            if (message === undefined) session.wakeAt = Date.now() + BUSY_RETRY_MS;
            return message ?? githubStatus(id);
        })
        .finally(() => {
            session.busy = undefined;
            planGitHub();
        });
    const status = await session.busy;
    if (!automatic && (session.retryAt ?? 0) > Date.now()) throw new Error(status);
    return status;
}

/** After the editor saves an attached file, schedule one coalesced commit for the branch. */
export function githubSaved(node: TreeNode) {
    if (!node.githubFile) return;
    scheduleGitHubSync(node.githubFile.root);
}

/** Schedule queued changes in the same debounce window as document edits. */
export function scheduleGitHubSync(id: string) {
    const source = app.node(id)?.github;
    if (!disconnecting.has(id) && source?.write) noteSyncEdit(githubScheduleKey(id));
}

/** Compare a retained local deletion with the exact upstream version that blocked it. */
export async function readBlockedGitHubDelete(root: string, job: StructuralJob) {
    if (job.kind !== 'delete' || job.blocked?.reason !== 'source' || !job.blocked.sha)
        throw new Error('This change has no upstream text to compare.');
    const block = job.blocked;
    const id = job.files.find((file) => file.from === block.path)?.id;
    return withGitHubWrite(root, async (api, source) => {
        const head = await api.head(source);
        const file = (await api.files(source, head.tree!)).find(
            (file) => file.path === block.path && file.sha === block.sha,
        );
        if (!id || !file) throw new Error('GitHub changed again. Sync and review the new version.');
        const remote = await api.text(source, file, undefined, head.commit);
        if (remote === null || (await gitBlobOid(remote)) !== file.sha)
            throw new Error('This upstream file cannot be reviewed in MARS.');
        return { local: (await db.getText(id)) ?? '', remote, sha: file.sha, path: block.path };
    });
}

async function publishStructuralJobs(
    root: string,
    api: GitHubApi,
    source: GitHubSource,
    head: GitHubHead,
    jobs: StructuralJob[],
    excludes: ReturnType<typeof githubExclusion>,
    signal: AbortSignal | undefined,
    canSend: () => boolean,
) {
    const tree = new Map((await api.tree(source, head.tree!, signal)).map((entry) => [entry.path, entry]));
    const finished: StructuralJob[] = [],
        ready: StructuralJob[] = [],
        blocked = new Map<string, StructuralJob['blocked']>();
    const changes: { path: string; text: string }[] = [],
        deletions: string[] = [];
    let batchBytes = 0;
    for (const job of jobs) {
        const excluded = excludedJobPath(job, excludes);
        if (excluded) {
            blocked.set(job.id, { reason: 'excluded', path: excluded });
            continue;
        }
        const plan = planGitHubStructure(job, tree);
        if ('blocked' in plan) {
            blocked.set(job.id, plan.blocked);
            continue;
        }
        if (plan.complete) {
            finished.push(job);
            continue;
        }
        const local = await db.readGitHubWorkingCopies(job.files.map((file) => file.id));
        const files = await Promise.all(
            job.files.map(async (file) => {
                const text = local.get(file.id)?.text ?? '';
                return { ...file, local: text, ...(file.to ? { attemptedSha: await gitBlobOid(text) } : {}) };
            }),
        );
        const bytes = files.reduce((size, file) => size + (file.to ? textBytes(file.local) : 0), 0);
        if (bytes > MAX_BATCH_TEXT_BYTES || files.some((file) => file.to && textBytes(file.local) > 2 * 1024 * 1024)) {
            blocked.set(job.id, { reason: 'limit', path: job.from });
            continue;
        }
        if (batchBytes + bytes > MAX_BATCH_TEXT_BYTES || changes.length + deletions.length + files.length * 2 > 200)
            continue;
        batchBytes += bytes;
        for (const change of plan.changes) {
            const file = files.find((entry) => entry.id === change.id)!;
            deletions.push(file.from);
            if (file.to) changes.push({ path: file.to, text: file.local });
        }
        // Reserve paths for the rest of this batch. Another operation must not overwrite them.
        for (const file of files)
            if (file.to) tree.set(file.to, { path: file.to, sha: file.attemptedSha!, type: 'blob', mode: '100644' });
        ready.push({ ...job, files, blocked: undefined });
    }
    const attempted = new Map(ready.map((job) => [job.id, job]));
    // Save exact attempted content before the network write so a lost acknowledgement is recoverable.
    if (attempted.size || blocked.size)
        await app.serializePersistence(async () => {
            await db.updateGitHubJobs(root, (stored, nodes) => {
                const changed: TreeNode[] = [];
                for (const [i, job] of stored.entries()) {
                    const next = attempted.get(job.id),
                        block = blocked.get(job.id);
                    if (next) stored[i] = next;
                    else if (block) job.blocked = block;
                    else continue;
                    for (const node of nodes.filter((n) => n.githubChange?.id === job.id)) {
                        node.githubChange = { id: job.id, kind: job.kind, ...(block ? { blocked: true } : {}) };
                        changed.push(node);
                    }
                }
                return { value: undefined, changed };
            });
            await app.load();
        });
    let published: string | undefined;
    if (ready.length && canSend() && !disconnecting.has(root)) {
        if (changes.length || deletions.length) {
            signal?.throwIfAborted();
            published = await api.commit(source, head.commit, changes, undefined, deletions);
        }
        finished.push(...ready);
    }
    if (finished.length)
        await app.serializePersistence(async () => {
            const current = await db.readGitHubWorkingCopies(
                finished.flatMap((job) => job.files.map((file) => file.id)),
            );
            await db.updateGitHubJobs(root, (stored, nodes) => {
                const changed: TreeNode[] = [],
                    remove: string[] = [];
                const bases: Record<string, string> = {};
                for (const job of finished) {
                    const index = stored.findIndex((entry) => entry.id === job.id);
                    if (index < 0) continue;
                    stored.splice(index, 1);
                    for (const node of nodes.filter((n) => n.githubChange?.id === job.id)) {
                        delete node.githubChange;
                        const file = job.files.find((entry) => entry.id === node.id);
                        if (job.kind === 'delete') {
                            if (!file || (file.local !== undefined && current.get(file.id)?.text === file.local))
                                remove.push(node.id);
                            else {
                                delete node.githubFile;
                                node.parentId = null;
                                node.name += ' (local edits)';
                                changed.push(node);
                            }
                        } else {
                            if (file?.to) {
                                node.githubFile = { root, path: file.to, sha: file.attemptedSha ?? file.sha };
                                if (file.attemptedSha) bases[node.id] = file.local ?? '';
                            }
                            changed.push(node);
                        }
                    }
                }
                return { value: undefined, changed, remove, bases, clearIndex: true };
            });
            await app.load();
        });
    return published;
}

async function sendGitHubFiles(
    root: string,
    api: GitHubApi,
    source: NonNullable<TreeNode['github']>,
    head: GitHubHead,
    files: GitHubFile[],
    excludes: ReturnType<typeof githubExclusion>,
    session: Session,
    canSend: () => boolean,
    signal?: AbortSignal,
) {
    const docs = (await db.allNodes()).filter((node) => node.githubFile?.root === root && !node.githubChange);
    const snapshots = await db.readGitHubWorkingCopies(docs.map((node) => node.id));
    const remoteFiles = new Map(files.map((file) => [file.path, file.sha]));
    const edits: { id: string; path: string; text: string; previousSha: string }[] = [];
    let bytes = 0,
        blocked = 0,
        acknowledged = false;
    let tree: Map<string, GitHubTreeEntry> | undefined;
    for (const [id, current] of snapshots) {
        const binding = current.node.githubFile;
        if (binding?.root !== root || excludes(binding.path) || !writablePath(binding.path)) continue;
        const { path, sha: previousSha } = binding;
        const size = textBytes(current.text);
        if (previousSha && current.text === current.base) continue;
        if (id === app.state.currentId && (viewer.isEditing() || !viewer.canPublishConnection())) {
            session.sendAgain = true;
            continue;
        }
        if (current.conflict || (previousSha && remoteFiles.get(path) !== previousSha)) {
            blocked++;
            continue;
        }
        if (!previousSha) {
            // Untracked paths must be checked against the complete tree, not the filtered file index.
            tree ??= new Map((await api.tree(source, head.tree!, signal)).map((file) => [file.path, file]));
            const existing = tree.get(path);
            if (existing?.mode === '100644' && existing.sha === (await gitBlobOid(current.text))) {
                await db.acknowledgeGitHubBlob(id, '', existing.sha, current.text);
                acknowledged = true;
                continue;
            }
            if (
                existing ||
                path
                    .split('/')
                    .slice(0, -1)
                    .some((_, i, parts) => {
                        const parent = tree!.get(parts.slice(0, i + 1).join('/'));
                        return parent && parent.type !== 'tree';
                    })
            ) {
                blocked++;
                continue;
            }
        }
        if (size > 2 * 1024 * 1024) {
            blocked++;
            continue;
        }
        if (edits.length >= MAX_BATCH_FILES || bytes + size > MAX_BATCH_TEXT_BYTES) {
            session.sendAgain = true;
            continue;
        }
        edits.push({ id, path, text: current.text, previousSha });
        bytes += size;
    }
    // BroadcastChannel only refreshes other tabs. Update this tab after recovering a lost receipt.
    if (acknowledged) await app.serializePersistence(app.load);
    if (edits.length && canSend()) {
        signal?.throwIfAborted();
        const live = await db.getNode(root);
        if (!canSend() || !live?.github?.write || live.github.authRevision !== source.authRevision)
            return { sent: 0, blocked };
        const commit = await api.commit(source, head.commit, edits);
        const oids = await Promise.all(edits.map((edit) => gitBlobOid(edit.text)));
        await app.serializePersistence(async () => {
            for (const [i, edit] of edits.entries())
                await db.acknowledgeGitHubBlob(edit.id, edit.previousSha, oids[i], edit.text);
            // Reuse a known branch index after our commit, but do not postpone the next receive.
            const index = await db.getSide<BranchIndex>('github-index', root);
            if (index?.head.commit === head.commit) {
                const next = new Map(index.files.map((file) => [file.path, file]));
                for (const [i, edit] of edits.entries())
                    next.set(edit.path, { path: edit.path, sha: oids[i], size: textBytes(edit.text) });
                await db.putSide('github-index', root, {
                    ...index,
                    head: { commit, tree: null },
                    files: [...next.values()],
                });
            }
            await app.load();
        });
        return { sent: edits.length, blocked };
    }
    return { sent: 0, blocked };
}

let githubTimer: ReturnType<typeof setTimeout> | undefined;
let suspended = false;
const githubAvailable = () => !suspended && !document.hidden && navigator.onLine && !db.isTemporaryStorage();

function scheduledGitHubTimes(id: string, source: NonNullable<TreeNode['github']>, session: Session) {
    const key = githubScheduleKey(id);
    const { receive, send } = readSchedule(key, gitHubScheduleOptions(source));
    return {
        send,
        receiveAt: typeof receive === 'number' ? (session.receivedAt ?? 0) + receive : Infinity,
        sendAt: typeof send === 'number' && githubSendPending(key) ? syncEdit(key).at + send : Infinity,
        notBefore: Math.max(session.retryAt ?? 0, session.wakeAt ?? 0),
    };
}

/** Describes the next outgoing sync for a pending row, using the same deadlines as the scheduler. */
export function gitHubSendTooltip(id: string) {
    const repo = githubRoot(app.state.nodes, app.node(id));
    if (!repo?.github) return 'Pending Sync';
    if (!repo.github.write) return 'Sending is off. Open Sync settings to enable it.';
    const session = sessions.get(repo.id);
    if (!session || session.paused || session.retryAt === Infinity) return 'Sync paused. Check your GitHub credential.';
    if (session.busy) return 'GitHub Sync in progress.';
    const { send, sendAt, notBefore } = scheduledGitHubTimes(repo.id, repo.github, session);
    if (send === 'manual') return 'Manual sync. Select Sync now to send changes.';
    if (!navigator.onLine) return 'Offline. Sync resumes when you reconnect.';
    if (!Number.isFinite(sendAt)) return 'No upload scheduled. Open Sync for details.';
    const now = Date.now();
    const seconds = Math.ceil((Math.max(sendAt, notBefore) - now) / 1_000);
    if (seconds <= 0) return 'Upload due now.';
    const time =
        seconds < 60 ? relativeTime.format(seconds, 'second') : relativeTime.format(Math.round(seconds / 60), 'minute');
    return `${(session.retryAt ?? 0) > now ? 'Retry' : 'Next upload'} ${time}.`;
}

function planGitHub() {
    clearTimeout(githubTimer);
    if (!githubAvailable()) {
        for (const session of sessions.values()) session.receive?.abort();
        return;
    }
    const now = Date.now();
    let next = Infinity;
    for (const [id, session] of sessions) {
        const source = app.node(id)?.github;
        if (!source) {
            session.watch?.abort();
            session.receive?.abort();
            sessions.delete(id);
            continue;
        }
        if (session.paused || session.busy) continue;
        const { receiveAt, sendAt, notBefore } = scheduledGitHubTimes(id, source, session);
        const due = Math.max(Math.min(receiveAt, sendAt), notBefore);
        if (due <= now) {
            const pass = sendAt <= receiveAt ? 'send' : 'receive';
            void syncGitHub(id, pass)
                .then((status) => {
                    if (pass === 'send' && status && status !== session.uploadNotice) {
                        session.uploadNotice = status;
                        viewer.toast(`Your edit is saved in MARS but not synced to GitHub. ${status}`);
                    } else if (pass === 'send' && !status) session.uploadNotice = undefined;
                })
                .catch(() => {});
        } else next = Math.min(next, due);
    }
    if (Number.isFinite(next)) githubTimer = setTimeout(planGitHub, Math.max(0, next - now));
}

/** Wakes only when a folder is due. Hidden or offline tabs cancel automatic reads until they resume. */
export function installGitHubPolling() {
    document.addEventListener('visibilitychange', planGitHub);
    window.addEventListener('online', planGitHub);
    window.addEventListener('offline', planGitHub);
    window.addEventListener('pagehide', () => {
        suspended = true;
        planGitHub();
    });
    window.addEventListener('pageshow', () => {
        suspended = false;
        planGitHub();
    });
}

/** True when the viewer must not edit a GitHub attachment (HTML remains a read-only import). */
export function githubReadOnly(node?: TreeNode) {
    return (
        !!node?.githubFile && (!githubRoot(app.state.nodes, node)?.github?.write || !writablePath(node.githubFile.path))
    );
}

/** Apply an explicit resolution only if the local text and saved remote conflict still match. */
export async function resolveGitHubConflict(id: string, expected: GitHubConflict, text: string) {
    await viewer.flush();
    let resolved: TreeNode | undefined;
    const root = app.node(id)?.githubFile?.root;
    if (!root) throw new Error('This GitHub document is no longer connected.');
    await withBranch(root, false, () =>
        app.serializePersistence(async () => {
            const excludes = githubExclusion((await db.getNode(root))?.githubExcludes);
            const current = (await db.readGitHubWorkingCopies([id])).get(id);
            const binding = current?.node.githubFile,
                conflict = current?.conflict;
            if (
                !current ||
                !binding ||
                excludes(binding.path) ||
                !conflict ||
                conflict.sha !== expected.sha ||
                conflict.remote !== expected.remote ||
                conflict.base !== expected.base ||
                current.text !== expected.local ||
                githubReadOnly(current.node)
            )
                throw new Error('This conflict changed. Reopen it to review the latest versions.');
            if (app.state.currentId === id && (viewer.isEditing() || !viewer.canPublishConnection()))
                throw new Error('Finish the open edit before applying this resolution.');
            resolved = {
                ...current.node,
                githubFile: { root, path: binding.path, sha: conflict.sha },
                updatedAt: Date.now(),
                size: textBytes(text),
                threads: openThreads(text),
            };
            await db.putNodes(
                [resolved],
                { [id]: text },
                {
                    expected: [current],
                    extras: {
                        [`github-base:${id}`]: conflict.remote,
                        [`github-conflict:${id}`]: null,
                    },
                },
            );
            await app.load();
            await app.adoptRemoteChange([id]);
        }),
    );
    if (resolved) githubSaved(resolved);
}

async function runGitHub(
    root: TreeNode,
    session: Session,
    auth: GitHubAuthorization,
    options: {
        signal?: AbortSignal;
        pullOnly?: boolean;
        clearFolderToken?: boolean;
        progress?: GitHubProgress;
        pass?: GitHubPass;
        canSend?(): boolean;
        canReceive?(): boolean;
        beforeSave?(): void;
        newAttachment?: boolean;
    } = {},
) {
    if (!root.github || db.isTemporaryStorage()) throw new Error('GitHub requires a browser library.');
    const storedRoot = options.newAttachment ? undefined : await db.getNode(root.id);
    if (!options.newAttachment && !storedRoot?.github) throw new Error('This folder is no longer synced with GitHub.');
    const rules = storedRoot?.githubExcludes ?? '';
    const excludes = githubExclusion(rules);
    const canSend = options.canSend ?? (() => false);
    const automatic = options.pass === 'receive' || options.pass === 'send';
    const source = root.github,
        api = new GitHubApi(auth.token, undefined, automatic ? 'low' : 'auto'),
        signal = options.signal;
    const cached = await getIndex(root.id, source, auth);
    const jobs = (await db.getSide<StructuralJob[]>('github-jobs', root.id)) ?? [];
    const cadence = readSchedule(githubScheduleKey(root.id), githubSchedule(Boolean(auth.token), source.write)).receive;
    if (
        options.pass === 'receive' &&
        cached &&
        typeof cadence === 'number' &&
        Date.now() - cached.checkedAt < cadence
    ) {
        session.receivedAt = cached.checkedAt;
        return session.message ?? '';
    }
    // A different token may yield a different representation. Reconnect always does a fresh branch check.
    let head = await api.head(source, signal, options.pullOnly ? undefined : cached?.head);
    let reusable = cached;
    const published =
        canSend() && jobs.length && head.tree
            ? await publishStructuralJobs(root.id, api, source, head, jobs, excludes, signal, canSend)
            : undefined;
    if (published) {
        const previous = head.commit;
        head = await api.head(source, signal);
        // The branch read can briefly lag behind the accepted commit. Do not reimport obsolete paths.
        if (head.commit === previous) {
            session.sendAgain = true;
            return '';
        }
        reusable = undefined;
    }
    const remaining = (await db.getSide<StructuralJob[]>('github-jobs', root.id)) ?? [];
    const reserved = (path: string) =>
        remaining.some(
            (job) =>
                path === job.from ||
                path === job.to ||
                (job.blocked?.reason === 'renamed' &&
                    (path === job.blocked.path || (job.folder && path.startsWith(`${job.blocked.path}/`)))) ||
                (job.folder && (path.startsWith(`${job.from}/`) || (job.to && path.startsWith(`${job.to}/`)))),
        );
    const files =
        reusable && (reusable.head.commit === head.commit || (head.tree && reusable.head.tree === head.tree))
            ? reusable.files
            : await api.files(source, head.tree!, signal);
    if (options.pass === 'send') {
        const result = await sendGitHubFiles(root.id, api, source, head, files, excludes, session, canSend, signal);
        if ((await db.getSide<StructuralJob[]>('github-jobs', root.id))?.some((job) => !job.blocked))
            session.sendAgain = true;
        return (session.message = result.blocked
            ? 'Use Sync now to check GitHub before sending the remaining changes.'
            : '');
    }
    const index: BranchIndex = {
        v: 1,
        source: { repository: source.repository, branch: source.branch },
        authenticated: Boolean(auth.token),
        authScope: auth.scope,
        head,
        files,
        checkedAt: Date.now(),
    };
    const library = await db.allNodes();
    const previousRoot = library.find((n) => n.id === root.id);
    const docs = new Map(library.filter((n) => n.githubFile?.root === root.id).map((n) => [n.githubFile!.path, n]));
    const remotePaths = new Set(files.map((file) => file.path));
    const activeOld = [...docs]
        .filter(([path, node]) => !!node.githubFile?.sha && !reserved(path) && !node.githubChange && !excludes(path))
        .map(([path, node]) => ({ path, sha: node.githubFile!.sha }));
    const activeNew = files.filter((file) => !reserved(file.path) && !excludes(file.path));
    const snapshots = await db.readGitHubWorkingCopies([...docs.values()].map(({ id }) => id));
    const renames = findGitHubRenames(activeOld, activeNew);
    const exactSources = new Set(renames.values());
    if (
        cached &&
        cached.head.commit !== head.commit &&
        activeOld.some((file) => !remotePaths.has(file.path) && !exactSources.has(file.path)) &&
        activeNew.some((file) => !docs.has(file.path) && !renames.has(file.path))
    ) {
        for (const [to, from] of findGitHubRenames(
            activeOld,
            activeNew,
            await api.renameHints(source, cached.head.commit, head.commit, signal),
        ))
            renames.set(to, from);
    }
    const oldFor = (path: string) => docs.get(renames.get(path) ?? path);
    const folders = new Map<string, TreeNode>([['', previousRoot ?? root]]);
    const localById = new Map(library.map((node) => [node.id, node]));
    // Git does not store empty directories. Reuse locally created folders when the first file appears.
    for (const node of library) {
        if (node.kind !== 'folder' || node.id === root.id) continue;
        const parts = [node.name];
        let parent = node.parentId;
        while (parent && parent !== root.id) {
            const folder = localById.get(parent);
            if (!folder || parts.length >= 256) break;
            parts.unshift(folder.name);
            parent = folder.parentId;
        }
        if (parent === root.id) folders.set(parts.join('/'), node);
    }
    const importedFolders = new Set<string>();
    for (const file of docs.values()) {
        let parent = file.parentId;
        const path = file.githubFile!.path.split('/');
        while (parent && parent !== root.id && path.length > 1) {
            path.pop();
            const folder = localById.get(parent);
            if (!folder) break;
            importedFolders.add(folder.id);
            folders.set(path.join('/'), folder);
            parent = folder.parentId;
        }
    }
    const updated: TreeNode[] = options.pullOnly ? [previousRoot ? { ...previousRoot, github: source } : root] : [];
    const texts: Record<string, string> = {},
        extras: Record<string, unknown> = {};
    const expected: db.IncomingSnapshot[] = [];
    let readyAfterReceive = false;
    if (options.clearFolderToken) extras[`github-auth:${root.id}`] = null;
    const changedFiles = activeNew.filter((file) => {
        const existing = oldFor(file.path);
        return (
            existing?.githubFile?.sha !== file.sha &&
            (!existing || snapshots.get(existing.id)?.conflict?.sha !== file.sha)
        );
    });
    const fetchSize = changedFiles.reduce((sum, file) => sum + file.size, 0);
    if (fetchSize > MAX_PULL_BYTES) throw new Error('The changed files exceed the GitHub Sync download budget.');
    const downloaded = new Map<string, string | null>();
    const blobs = new Map<string, Promise<string | null>>();
    let completed = 0;
    options.progress?.(0, changedFiles.length, changedFiles.length ? 'download' : 'save');
    // Private repositories cannot use raw content or archives. Group small blobs into a bounded GraphQL read.
    if (!source.public && auth.token) {
        const unique = [...new Map(changedFiles.map((file) => [file.sha, file])).values()];
        let batch: GitHubFile[] = [],
            bytes = 0;
        const flush = async () => {
            if (batch.length < 2) return;
            try {
                for (const [sha, text] of await api.textBatch(source, batch, signal))
                    blobs.set(sha, Promise.resolve(text));
            } catch (error) {
                if (!(error instanceof GitHubError) || error.rateLimited || ![400, 403, 422].includes(error.status))
                    throw error;
                // This credential cannot use the GraphQL query. Use authenticated REST for the remaining files.
                return false;
            }
        };
        let supported = true;
        for (const file of unique) {
            if (file.size > 1024 * 1024) continue;
            if (batch.length === 24 || bytes + file.size > 1024 * 1024) {
                if ((await flush()) === false) {
                    supported = false;
                    break;
                }
                batch = [];
                bytes = 0;
            }
            batch.push(file);
            bytes += file.size;
        }
        if (supported) await flush();
    }
    // Use a small, bounded batch for public CDN reads. Authenticated blob API calls stay sequential.
    const parallel = source.public ? 4 : 1;
    for (let start = 0; start < changedFiles.length; start += parallel) {
        await Promise.all(
            changedFiles.slice(start, start + parallel).map(async (file) => {
                let blob = blobs.get(file.sha);
                if (!blob) {
                    blob = api.text(source, file, signal, head.commit);
                    blobs.set(file.sha, blob);
                }
                downloaded.set(file.path, await blob);
                options.progress?.(++completed, changedFiles.length, 'download');
            }),
        );
    }
    const knownSources = new Set(renames.values());
    const oldText = new Map<string, string>(),
        newText = new Map<string, string>();
    for (const { path } of activeOld) {
        if (remotePaths.has(path) || knownSources.has(path)) continue;
        const base = snapshots.get(docs.get(path)!.id)?.base;
        if (base !== undefined && writablePath(path)) oldText.set(path, base);
    }
    for (const [path, text] of downloaded)
        if (text !== null && !docs.has(path) && !renames.has(path) && writablePath(path)) newText.set(path, text);
    for (const { from, to } of similarGitHubRenames(oldText, newText)) renames.set(to, from);
    // Reuse an imported folder only when all its tracked paths moved together under the same prefix.
    const renameBySource = new Map([...renames].map(([to, from]) => [from, to]));
    const movedFolders = new Map<string, TreeNode>();
    const prefixPaths = (paths: Iterable<string>) => {
        const result = new Map<string, string[]>();
        for (const path of paths) {
            for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1)) {
                const prefix = path.slice(0, end),
                    group = result.get(prefix);
                if (group) group.push(path);
                else result.set(prefix, [path]);
            }
        }
        return result;
    };
    const oldFolders = prefixPaths(docs.keys()),
        nextFolders = prefixPaths(remotePaths);
    for (const [prefix, folder] of folders) {
        if (!prefix || !importedFolders.has(folder.id) || folder.githubChange || nextFolders.has(prefix)) continue;
        const children = oldFolders.get(prefix) ?? [];
        const targets = children.map((path) => {
            const target = renameBySource.get(path),
                suffix = path.slice(prefix.length);
            return target?.endsWith(suffix) ? target.slice(0, -suffix.length) : undefined;
        });
        const target = targets[0];
        if (target && !folders.has(target) && !movedFolders.has(target) && targets.every((value) => value === target))
            movedFolders.set(target, folder);
    }
    // Relocate these folders before rendering the file moves. Do not leave their old path in the lookup.
    const relocatedFolderIds = new Set([...movedFolders.values()].map((folder) => folder.id));
    for (const [path, folder] of folders) if (relocatedFolderIds.has(folder.id)) folders.delete(path);
    const folderFor = (parts: string[]): string => {
        let parent = root.id,
            prefix = '';
        for (const name of parts) {
            prefix = prefix ? `${prefix}/${name}` : name;
            let folder = folders.get(prefix);
            if (!folder) {
                const moved = movedFolders.get(prefix);
                folder = moved
                    ? { ...moved, parentId: parent, name }
                    : {
                          id: newId(),
                          kind: 'folder',
                          parentId: parent,
                          name,
                          order: folders.size,
                          createdAt: Date.now(),
                          updatedAt: Date.now(),
                          open: true,
                      };
                if (moved) expected.push({ node: moved, text: '' });
                folders.set(prefix, folder);
                updated.push(folder);
            }
            parent = folder.id;
        }
        return parent;
    };
    let conflicts = 0;
    let deadline = performance.now() + 50;
    for (const file of activeNew) {
        if (performance.now() >= deadline) {
            if (typeof globalThis.scheduler?.yield === 'function') await scheduler.yield();
            else await new Promise<void>((resolve) => setTimeout(resolve, 0));
            deadline = performance.now() + 50;
        }
        signal?.throwIfAborted();
        const n = oldFor(file.path);
        if (n?.githubChange) continue;
        const current = n ? snapshots.get(n.id) : undefined;
        if (n && (!current || current.node.githubFile?.sha !== n.githubFile?.sha)) continue;
        const base = current?.base;
        const raw =
            current && n?.githubFile?.sha === file.sha
                ? base
                : current?.conflict?.sha === file.sha
                  ? current.conflict.remote
                  : downloaded.get(file.path);
        if (raw == null) continue;
        const parts = file.path.split('/');
        const filename = parts.pop()!;
        const incoming = writablePath(file.path) ? raw : readFileSource(raw, filename).text;
        if (!current) {
            const now = Date.now(),
                id = newId();
            updated.push({
                id,
                originId: id,
                kind: 'doc',
                parentId: folderFor(parts),
                name: readFileSource('', filename).name,
                order: updated.length,
                createdAt: now,
                updatedAt: now,
                threads: openThreads(incoming),
                size: textBytes(incoming),
                githubFile: { root: root.id, path: file.path, sha: file.sha },
            });
            texts[id] = incoming;
            extras[`github-base:${id}`] = incoming;
            continue;
        }
        const id = current.node.id;
        const moved = renames.has(file.path);
        const placement = moved ? { parentId: folderFor(parts), name: readFileSource('', filename).name } : {};
        const decision = fileDecision(base, current.text, incoming);
        let nextText = decision === 'pull' ? incoming : current.text;
        if (decision === 'conflict') {
            if (
                current.conflict?.sha === file.sha &&
                current.conflict.local === current.text &&
                current.conflict.base === (base ?? '')
            ) {
                conflicts++;
                continue;
            }
            const parts =
                base === undefined || !writablePath(file.path) ? null : mergeGitHubText(base, current.text, incoming);
            if (!parts || parts.some((part) => !('text' in part))) {
                conflicts++;
                if (
                    moved ||
                    current.conflict?.sha !== file.sha ||
                    current.conflict.local !== current.text ||
                    current.conflict.base !== (base ?? '')
                ) {
                    expected.push(current);
                    updated.push({
                        ...current.node,
                        ...placement,
                        githubFile: { ...current.node.githubFile!, path: file.path, conflict: file.sha },
                    });
                    extras[`github-conflict:${id}`] = {
                        base: base ?? '',
                        local: current.text,
                        remote: incoming,
                        sha: file.sha,
                    } satisfies GitHubConflict;
                }
                continue;
            }
            nextText = parts.map((part) => ('text' in part ? part.text : '')).join('');
        }
        const changesBody = nextText !== current.text;
        if (changesBody && id === app.state.currentId && (viewer.isEditing() || !viewer.canPublishConnection())) {
            conflicts++;
            continue;
        }
        if (nextText !== incoming && current.node.githubFile?.sha !== file.sha) readyAfterReceive = true;
        if (!moved && current.node.githubFile?.sha === file.sha && !current.node.githubFile?.conflict && !changesBody)
            continue;
        expected.push(current);
        updated.push({
            ...current.node,
            ...placement,
            githubFile: { root: root.id, path: file.path, sha: file.sha },
            ...(changesBody
                ? {
                      updatedAt: Date.now(),
                      size: textBytes(nextText),
                      threads: openThreads(nextText),
                      pending: true as const,
                  }
                : {}),
        });
        if (changesBody) {
            texts[id] = nextText;
            if (!current.node.pending) extras[`base:${id}`] = current.text;
        }
        if (current.conflict) extras[`github-conflict:${id}`] = null;
        extras[`github-base:${id}`] = incoming;
    }
    const remove: string[] = [],
        recover: string[] = [];
    for (const { path } of activeOld) {
        if (remotePaths.has(path) || renameBySource.has(path)) continue;
        const node = docs.get(path)!;
        const current = snapshots.get(node.id);
        if (!current || (node.id === app.state.currentId && !viewer.canApplyConnection())) continue;
        expected.push(current);
        if (current.base !== undefined && current.base === current.text && !current.conflict) remove.push(node.id);
        else {
            const copy = { ...current.node, parentId: null, name: `${current.node.name} (local edits)` };
            delete copy.githubFile;
            updated.push(copy);
            recover.push(node.id);
        }
    }
    // Prune vacated imported folders only. Empty folders deliberately created in MARS stay local.
    const finalNodes = new Map(library.map((node) => [node.id, node]));
    for (const node of updated) finalNodes.set(node.id, node);
    for (const id of remove) finalNodes.delete(id);
    const childCounts = new Map<string, number>();
    for (const node of finalNodes.values())
        if (node.parentId) childCounts.set(node.parentId, (childCounts.get(node.parentId) ?? 0) + 1);
    const vacant = [...importedFolders].filter((id) => !childCounts.get(id));
    while (vacant.length) {
        const id = vacant.pop()!,
            folder = finalNodes.get(id);
        if (!folder || folder.githubChange || folder.github || !importedFolders.has(id)) continue;
        expected.push({ node: localById.get(id)!, text: '' });
        remove.push(id);
        finalNodes.delete(id);
        if (folder.parentId) {
            const count = (childCounts.get(folder.parentId) ?? 1) - 1;
            childCounts.set(folder.parentId, count);
            if (count === 0) vacant.push(folder.parentId);
        }
    }
    options.progress?.(completed, changedFiles.length, 'save');
    signal?.throwIfAborted();
    await app.serializePersistence(async () => {
        signal?.throwIfAborted();
        if (options.canReceive && !options.canReceive()) return;
        if (db.isTemporaryStorage() || (previousRoot && !app.node(root.id)))
            throw new Error('The GitHub folder is no longer available.');
        const open = app.state.currentId;
        if (updated.length || remove.length) {
            if (
                app.state.currentId &&
                (Object.hasOwn(texts, app.state.currentId) || remove.includes(app.state.currentId)) &&
                !viewer.canApplyConnection()
            )
                throw new Error('Finish the open edit and sync again. Your changes are still here.');
        }
        extras[`github-index:${root.id}`] = index;
        options.beforeSave?.();
        await db.putNodes(updated, texts, {
            expected,
            extras,
            expectedGitHubRoot: options.newAttachment ? undefined : root.id,
            expectedGitHubJobs: remaining.map((job) => job.id),
            expectedGitHubExcludes: rules,
            allowGitHubInserts: true,
            replaceGitHubConnection: options.pullOnly,
            removeGitHubNodes: remove,
            recoverGitHubNodes: recover,
        });
        if (updated.length || remove.length) {
            await app.load();
            if (open && !app.node(open)) app.closeDoc();
            else {
                await app.adoptRemoteChange(updated.map((n) => n.id));
                viewer.refreshConnection();
            }
        }
    });
    session.receivedAt = index.checkedAt;
    if (readyAfterReceive && options.pass === 'receive') resumeGitHubSend(githubScheduleKey(root.id));
    const sent = canSend()
        ? (await sendGitHubFiles(root.id, api, source, head, files, excludes, session, canSend, signal)).sent
        : 0;
    const pulled = Object.keys(texts).length;
    session.message = [
        sent ? `Synced ${sent} file${sent === 1 ? '' : 's'} to GitHub.` : '',
        pulled && !options.pullOnly ? `Updated ${pulled} file${pulled === 1 ? '' : 's'} from GitHub.` : '',
        conflicts ? `${conflicts} conflicting or open edits were kept locally.` : '',
        renames.size ? `Moved ${renames.size} renamed ${renames.size === 1 ? 'file' : 'files'} from GitHub.` : '',
        recover.length
            ? `Kept ${recover.length} ${recover.length === 1 ? 'file with local edits' : 'files with local edits'} as independent copies.`
            : '',
    ]
        .filter(Boolean)
        .join(' ');
    return session.message;
}
