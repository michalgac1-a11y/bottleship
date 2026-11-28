/**
 * Start page of a one-game site (deployment.json `singleGame`). The player hands over their
 * own .wgb once; it is kept in the browser's bundle cache and later visits launch it
 * straight away. Nothing else from the library is offered.
 */
import { useEffect, useRef, useState } from "react";
import type { SingleGameConfig } from "../deployment-config";
import { addBundleFile, findAddedGameByGameId, readBundleGameId } from "../wgb-library";
import { ensurePlayerCodeBeforeStart } from "../app/cloud-saves";

/** Launch URL for a cached bundle. `solo` keeps the developer toolbar closed. */
export function singleGameLaunchUrl(key: string): string {
  return `?game=dev&solo=1&load=${encodeURIComponent(`/apps/byo/${key}`)}`;
}

/** Ask for the player code first (server saves), so the first boot already pulls the save. */
async function launch(key: string): Promise<void> {
  await ensurePlayerCodeBeforeStart();
  window.location.assign(singleGameLaunchUrl(key));
}

interface Props {
  config: SingleGameConfig;
  blockedMessage: string | null;
}

export default function SingleGameScreen({ config, blockedMessage }: Props) {
  const [state, setState] = useState<"checking" | "pick" | "copying">("checking");
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    document.title = config.title;
    if (blockedMessage) { setState("pick"); return; }
    let cancelled = false;
    findAddedGameByGameId(config.gameId).then((key) => {
      if (cancelled) return;
      if (key) void launch(key);
      else setState("pick");
    });
    return () => { cancelled = true; };
  }, [config, blockedMessage]);

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    setError("");
    if (await readBundleGameId(file) !== config.gameId) {
      setError(`To nie jest plik gry „${config.title}”. Wybierz właściwy plik .wgb.`);
      return;
    }
    setState("copying");
    try {
      const key = await addBundleFile(file);
      await launch(key);
    } catch (e) {
      setState("pick");
      setError(`Nie udało się zapisać pliku w przeglądarce: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", padding: 16,
      boxSizing: "border-box", background: "#0b0d12", color: "#e7e9ee", font: "16px/1.5 system-ui, sans-serif" }}>
      <div style={{ width: "min(520px, 100%)", background: "#161a23", borderRadius: 12, padding: 28, boxSizing: "border-box" }}>
        <h1 style={{ margin: "0 0 4px", fontSize: 24 }}>{config.title}</h1>
        <p style={{ margin: "0 0 20px", color: "#9aa1ad", fontSize: 14 }}>w przeglądarce</p>
        {blockedMessage ? (
          <p style={{ color: "#f0a0a0" }}>{blockedMessage}</p>
        ) : state === "checking" ? (
          <p>Uruchamiam…</p>
        ) : state === "copying" ? (
          <p>Kopiuję plik gry do pamięci przeglądarki…</p>
        ) : (
          <>
            <p style={{ margin: "0 0 16px" }}>
              Wskaż plik gry {config.fileHint ? <b>{config.fileHint}</b> : ".wgb"}. Zostanie skopiowany tylko do
              tej przeglądarki i przy kolejnych wizytach gra uruchomi się od razu.
            </p>
            <button type="button" onClick={() => input.current?.click()}
              style={{ font: "inherit", fontWeight: 600, border: 0, borderRadius: 8, padding: "10px 16px",
                background: "#f2b705", color: "#111", cursor: "pointer" }}>
              Wybierz plik gry
            </button>
            <input ref={input} type="file" accept=".wgb" hidden
              onChange={(e) => { void onFile(e.target.files?.[0]); e.target.value = ""; }} />
            {error && <p style={{ margin: "12px 0 0", color: "#f0a0a0", fontSize: 14 }}>{error}</p>}
            <p style={{ margin: "16px 0 0", color: "#9aa1ad", fontSize: 13 }}>
              Potrzebujesz Chrome lub Edge na komputerze. Zapisy gry są trzymane na serwerze pod Twoim kodem gracza.
            </p>
          </>
        )}
      </div>
    </div>
  );
}
