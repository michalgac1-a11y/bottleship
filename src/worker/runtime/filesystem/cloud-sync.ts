/**
 * Server-side save sync over the SyncProvider seam (save-export.ts).
 *
 * The host hands the worker a player code and an endpoint (`set_sync`). Before a game's
 * overlay is opened the worker pulls that player's save container for the gameId, so a
 * player on another computer resumes where they left off; after the guest writes, a
 * debounced push uploads the container again. The code is the only credential: the
 * server keys storage by its hash.
 *
 * Remote wins on boot. A push follows every save within seconds, so the local copy is
 * only newer than the remote one when the last push failed. Pushing is allowed only after
 * this boot's pull answered (a save or "none yet"): a code entered after the game started,
 * or a server that could not be reached, must never let a fresh local state overwrite the
 * player's save on the server.
 */
import { setSyncProvider, getSyncProvider, syncPull, syncPush, type SyncProvider } from "./save-export";
import { Logger, LogCategory } from "../../core/logger";

const PULL_TIMEOUT_MS = 15_000;
const PUSH_QUIET_MS = 5_000;
const PUSH_MAX_WAIT_MS = 30_000;

export type SyncState = "off" | "ready" | "pulling" | "pulled" | "empty" | "pushing" | "pushed" | "error";

class HttpSyncProvider implements SyncProvider {
    readonly name = "http";
    constructor(private readonly endpoint: string, private readonly code: string) {}

    private url(gameId: string): string {
        return `${this.endpoint.replace(/\/$/, "")}/${encodeURIComponent(gameId)}`;
    }

    async pull(gameId: string): Promise<Uint8Array | null> {
        const res = await fetch(this.url(gameId), { headers: { "X-Player-Code": this.code }, cache: "no-store" });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`pull: HTTP ${res.status}`);
        return new Uint8Array(await res.arrayBuffer());
    }

    async push(gameId: string, blob: Uint8Array): Promise<void> {
        const res = await fetch(this.url(gameId), {
            method: "PUT",
            headers: { "X-Player-Code": this.code, "Content-Type": "application/zip" },
            body: blob as unknown as BodyInit,
        });
        if (!res.ok) throw new Error(`push: HTTP ${res.status}`);
    }
}

let currentGameId: string | null = null;
let flushDurable: (() => Promise<void>) | null = null;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
let dirtySince = 0;
/** The gameId whose pull answered during this boot; pushes are refused for any other. */
let pulledFor: string | null = null;
let pushChain: Promise<void> = Promise.resolve();

function report(state: SyncState, detail = ""): void {
    (self as unknown as Worker).postMessage({ type: "sync_status", state, gameId: currentGameId, detail });
}

/** `set_sync` from the host. An empty code turns sync off. */
export function configureCloudSync(code: string, endpoint: string): void {
    setSyncProvider(code && endpoint ? new HttpSyncProvider(endpoint, code) : null);
    // A new code only takes effect from the next boot's pull.
    pulledFor = null;
    report(code ? "ready" : "off");
}

/** Called once per boot, before the game's overlay is opened. Never throws: a server
 *  that cannot be reached must not keep the game from starting. */
export async function pullBeforeBoot(gameId: string, flush: () => Promise<void>): Promise<void> {
    currentGameId = gameId;
    flushDurable = flush;
    pulledFor = null;
    if (!getSyncProvider()) return;
    report("pulling");
    try {
        const pulled = await Promise.race([
            syncPull(gameId),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), PULL_TIMEOUT_MS)),
        ]);
        pulledFor = gameId;
        report(pulled ? "pulled" : "empty");
    } catch (e) {
        Logger.warn(LogCategory.SYSTEM, `cloud-sync: pull for ${gameId} failed: ${e}`);
        report("error", String(e));
    }
}

/** The guest wrote a file of the running game: push once writes have been quiet a while. */
export function noteGuestWrite(): void {
    if (!getSyncProvider() || !currentGameId || pulledFor !== currentGameId) return;
    const now = Date.now();
    if (!dirtySince) dirtySince = now;
    // A title that writes continuously (a log, a replay) is never quiet; cap the wait.
    if (now - dirtySince >= PUSH_MAX_WAIT_MS) { void pushNow(); return; }
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(() => { pushTimer = null; void pushNow(); }, PUSH_QUIET_MS);
}

/** Commit what the guest wrote and upload it. Serialized: two pushes never overlap. */
export function pushNow(): Promise<void> {
    if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
    dirtySince = 0;
    const gameId = currentGameId;
    if (!getSyncProvider() || !gameId || pulledFor !== gameId) return Promise.resolve();
    pushChain = pushChain.then(async () => {
        report("pushing");
        try {
            await flushDurable?.();
            await syncPush(gameId);
            report("pushed");
        } catch (e) {
            Logger.warn(LogCategory.SYSTEM, `cloud-sync: push for ${gameId} failed: ${e}`);
            report("error", String(e));
        }
    });
    return pushChain;
}
