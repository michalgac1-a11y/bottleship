/**
 * Server-side save storage for the worker's cloud sync (src/worker/runtime/filesystem/cloud-sync.ts).
 *
 *   GET  /api/saves/<gameId>   the player's save container (store-only zip), 404 when none
 *   PUT  /api/saves/<gameId>   replace it
 *
 * The X-Player-Code header is the only credential. Storage is keyed by its SHA-256, so the
 * code itself is never written down; the previous upload is kept as a backup.
 */
import path from "path";
import { mkdir, rename, stat } from "node:fs/promises";
import { createHash } from "node:crypto";

const MAX_SAVE_BYTES = 32 * 1024 * 1024;
const CODE_RE = /^[A-Za-z0-9-]{16,128}$/;
const GAME_RE = /^[A-Za-z0-9:._-]{1,128}$/;
/** Uploads per player per minute — enough for saves, not for using the store as a disk. */
const PUSHES_PER_MINUTE = 30;

const recentPushes = new Map<string, number[]>();

function allowPush(key: string): boolean {
    const now = Date.now();
    const times = (recentPushes.get(key) ?? []).filter((t) => now - t < 60_000);
    if (times.length >= PUSHES_PER_MINUTE) return false;
    times.push(now);
    recentPushes.set(key, times);
    return true;
}

export function createSaveHandler(root: string, headers: Record<string, string>) {
    const reply = (status: number, body: BodyInit | null = null, extra: Record<string, string> = {}) =>
        new Response(body, { status, headers: { ...headers, "Cache-Control": "no-store", ...extra } });

    return async function handle(req: Request, pathname: string): Promise<Response> {
        const gameId = pathname.slice("/api/saves/".length);
        const code = req.headers.get("X-Player-Code") ?? "";
        if (!GAME_RE.test(gameId)) return reply(400, "bad game id");
        if (!CODE_RE.test(code)) return reply(401, "bad player code");

        const player = createHash("sha256").update(code).digest("hex");
        const game = createHash("sha256").update(gameId).digest("hex").slice(0, 32);
        const dir = path.join(root, player);
        const file = path.join(dir, `${game}.zip`);

        if (req.method === "GET") {
            const f = Bun.file(file);
            if (!(await f.exists())) return reply(404, "no save");
            return reply(200, f, { "Content-Type": "application/zip" });
        }
        if (req.method === "PUT") {
            if (!allowPush(player)) return reply(429, "too many uploads");
            const length = Number(req.headers.get("Content-Length") ?? "0");
            if (length > MAX_SAVE_BYTES) return reply(413, "save too large");
            const body = new Uint8Array(await req.arrayBuffer());
            if (body.length === 0 || body.length > MAX_SAVE_BYTES) return reply(413, "save too large");
            // A store-only zip starts with a local file header.
            if (body[0] !== 0x50 || body[1] !== 0x4b) return reply(400, "not a zip");
            await mkdir(dir, { recursive: true });
            const tmp = `${file}.tmp`;
            await Bun.write(tmp, body);
            if (await stat(file).then(() => true, () => false)) await rename(file, `${file}.bak`);
            await rename(tmp, file);
            return reply(204);
        }
        return reply(405, null, { Allow: "GET, PUT" });
    };
}
