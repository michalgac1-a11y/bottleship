/**
 * Player code for server-side saves (worker side: src/worker/runtime/filesystem/cloud-sync.ts,
 * server side: deploy/saves.ts).
 *
 * Active only when the site serves /api/saves (the probe answers 401 without a code). The
 * code lives in localStorage; the player carries it to another computer themselves.
 */
const STORE_KEY = "bs_player_code";
const ENDPOINT = "/api/saves";
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

type Status = { state: string; detail?: string };

const STATUS_TEXT: Record<string, string> = {
    off: "Zapis na serwerze: wyłączony (brak kodu gracza)",
    ready: "Zapis na serwerze: gotowy (działa od uruchomienia gry)",
    pulling: "Pobieram zapis z serwera…",
    pulled: "Zapis pobrany z serwera",
    empty: "Na serwerze nie ma jeszcze zapisu dla tej gry",
    pushing: "Wysyłam zapis na serwer…",
    pushed: "Zapis zapisany na serwerze",
    error: "Błąd zapisu na serwerze",
};

export function readCode(): string {
    try { return localStorage.getItem(STORE_KEY) ?? ""; } catch { return ""; }
}

function writeCode(code: string): void {
    try {
        if (code) localStorage.setItem(STORE_KEY, code); else localStorage.removeItem(STORE_KEY);
    } catch { /* storage blocked: the code then lasts for this page only */ }
}

export function generatePlayerCode(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(20));
    const chars = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]);
    return [0, 5, 10, 15].map((i) => chars.slice(i, i + 5).join("")).join("-");
}

function normalize(code: string): string {
    return code.trim().toUpperCase().replace(/\s+/g, "");
}

export async function serverHasSaves(): Promise<boolean> {
    try {
        const res = await fetch(`${ENDPOINT}/probe`, { cache: "no-store" });
        return res.status === 401;
    } catch {
        return false;
    }
}

export async function installCloudSaves(worker: Worker): Promise<void> {
    let code = readCode();
    const send = () => worker.postMessage({ type: "set_sync", playerCode: code, endpoint: ENDPOINT });
    // A stored code was set on a site that offers saves: hand it over before any game can
    // load, without waiting for the probe below.
    if (code) send();
    if (!(await serverHasSaves())) {
        if (code) worker.postMessage({ type: "set_sync", playerCode: "", endpoint: "" });
        return;
    }

    const badge = document.createElement("button");
    badge.type = "button";
    badge.style.cssText = "position:fixed;left:8px;bottom:8px;z-index:9000;font:13px system-ui,sans-serif;" +
        "padding:6px 10px;border-radius:8px;border:1px solid #fff3;background:#000b;color:#eee;cursor:pointer;opacity:.8";
    const show = (s: Status) => {
        badge.textContent = `☁ ${STATUS_TEXT[s.state] ?? s.state}`;
        badge.title = (s.detail ? `${s.detail}\n` : "") + "Kliknij, aby zobaczyć lub zmienić kod gracza";
        badge.style.borderColor = s.state === "error" ? "#e66" : "#fff3";
    };
    show({ state: code ? "ready" : "off" });
    const openDialog = () => {
        void askPlayerCode(code).then((next) => {
            if (!next) return;
            code = next;
            send();
            show({ state: "ready" });
        });
    };
    badge.onclick = openDialog;
    document.body.appendChild(badge);

    worker.addEventListener("message", (e: MessageEvent) => {
        if (e.data?.type === "sync_status") show(e.data as Status);
    });
    document.addEventListener("visibilitychange", () => {
        if (document.hidden && code) worker.postMessage({ type: "flush_saves" });
    });
    if (!code) openDialog();

}

/** Show the player-code dialog. Resolves with the saved code (also stored), or null when
 *  the player closed it. */
export function askPlayerCode(current: string, beforeStart = false): Promise<string | null> {
    return new Promise((resolve) => {
        const shade = document.createElement("div");
        shade.style.cssText = "position:fixed;inset:0;z-index:9001;background:#000a;display:flex;" +
            "align-items:center;justify-content:center;padding:16px;font:15px/1.5 system-ui,sans-serif;color:#eee";
        shade.innerHTML = `
          <form style="background:#1b1f27;border-radius:12px;padding:22px;width:min(460px,100%);box-sizing:border-box">
            <h2 style="margin:0 0 6px;font-size:19px">Kod gracza</h2>
            <p style="margin:0 0 14px;color:#aab">Twoje zapisy gry są trzymane na serwerze pod tym kodem.
              Na innym komputerze wpisz ten sam kod, a gra wczyta Twój zapis. Zachowaj go — kto zna kod,
              ma dostęp do Twoich zapisów.</p>
            <input name="code" type="text" autocomplete="off" spellcheck="false"
              placeholder="np. K7QF2-M9XPA-…" style="width:100%;box-sizing:border-box;padding:10px;font:16px monospace;
              border-radius:8px;border:1px solid #445;background:#0e1116;color:#fff">
            <p data-err style="margin:6px 0 0;color:#e88;min-height:1.5em;font-size:13px"></p>
            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
              <button type="submit" style="padding:9px 14px;border-radius:8px;border:0;background:#f2b705;color:#111;font-weight:600;cursor:pointer">${beforeStart ? "Zapisz kod i graj" : "Zapisz kod"}</button>
              <button type="button" data-new style="padding:9px 14px;border-radius:8px;border:1px solid #556;background:none;color:#eee;cursor:pointer">Nowy kod</button>
              <button type="button" data-copy style="padding:9px 14px;border-radius:8px;border:1px solid #556;background:none;color:#eee;cursor:pointer">Kopiuj</button>
              <button type="button" data-close style="padding:9px 14px;border-radius:8px;border:1px solid #556;background:none;color:#eee;cursor:pointer;margin-left:auto">${beforeStart ? "Graj bez zapisu" : "Zamknij"}</button>
            </div>
            <p style="margin:12px 0 0;color:#889;font-size:13px">${beforeStart
                ? "Masz już kod z innego komputera? Wklej go powyżej zamiast nowego."
                : "Kod działa od następnego uruchomienia gry. Jeśli gra już działa, uruchom ją ponownie, aby wczytać zapis — do tego czasu nic nie zostanie wysłane na serwer."}</p>
          </form>`;
        const form = shade.querySelector("form")!;
        const input = form.querySelector<HTMLInputElement>('input[name="code"]')!;
        const err = form.querySelector<HTMLElement>("[data-err]")!;
        input.value = current || generatePlayerCode();
        const finish = (value: string | null) => { shade.remove(); resolve(value); };
        form.querySelector<HTMLButtonElement>("[data-new]")!.onclick = () => { input.value = generatePlayerCode(); err.textContent = ""; };
        form.querySelector<HTMLButtonElement>("[data-copy]")!.onclick = () => { void navigator.clipboard?.writeText(input.value); };
        form.querySelector<HTMLButtonElement>("[data-close]")!.onclick = () => finish(null);
        form.onsubmit = (e) => {
            e.preventDefault();
            const next = normalize(input.value);
            if (!/^[A-Z0-9-]{16,128}$/.test(next)) {
                err.textContent = "Kod musi mieć co najmniej 16 znaków (litery, cyfry, myślniki).";
                return;
            }
            writeCode(next);
            finish(next);
        };
        document.body.appendChild(shade);
        input.focus();
        input.select();
    });
}

/** Before a game starts: when the site keeps saves and this browser has no code yet, ask
 *  for one, so the very first boot already pulls the player's save. */
export async function ensurePlayerCodeBeforeStart(): Promise<void> {
    if (readCode() || !(await serverHasSaves())) return;
    await askPlayerCode("", true);
}
