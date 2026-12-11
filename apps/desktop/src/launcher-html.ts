/** Options for rendering the built-in desktop launcher HTML document. */
export interface LauncherHtmlOptions {
  /** Game title displayed in the launcher header. */
  readonly title: string;
  /** Desktop shell version string. */
  readonly version: string;
  /** Initial VSync setting (false = uncapped FPS). */
  readonly vsync: boolean;
}

/** Escape untrusted text before inserting into HTML markup. */
function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Render the self-contained HTML page served at `vast-app://launcher/` while the desktop shell checks for and downloads
 * incremental updates. Talks strictly to `window.vastLauncher` exposed by `launcher-preload.cjs`.
 */
export function renderLauncherHtml(options: LauncherHtmlOptions): string {
  const title = escapeHtml(options.title);
  const version = escapeHtml(options.version);
  const vsyncChecked = options.vsync ? "checked" : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<title>${title} Launcher</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #070a10;
    --panel: #0e1420;
    --border: rgba(126, 178, 255, 0.22);
    --text: #eaf1ff;
    --muted: #8fa2c2;
    --accent: #4aa3ff;
    --accent-glow: rgba(74, 163, 255, 0.35);
    --danger: #f1666d;
  }
  * { box-sizing: border-box; user-select: none; }
  html, body {
    margin: 0;
    height: 100%;
    background: radial-gradient(circle at 50% 18%, #12213a 0%, var(--bg) 68%);
    color: var(--text);
    font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
    overflow: hidden;
  }
  .frame {
    height: 100%;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    padding: 28px 32px 24px;
    border: 1px solid var(--border);
  }
  .top {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
  }
  .title {
    margin: 0;
    font-size: 26px;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    font-weight: 600;
  }
  .ver {
    font-size: 12px;
    color: var(--muted);
    letter-spacing: 0.04em;
  }
  .center {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .status {
    font-size: 15px;
    font-weight: 500;
  }
  .status.error { color: var(--danger); }
  .detail {
    font-size: 12px;
    color: var(--muted);
    min-height: 16px;
  }
  .bar-track {
    width: 100%;
    height: 8px;
    border-radius: 4px;
    background: rgba(255, 255, 255, 0.08);
    overflow: hidden;
  }
  .bar-fill {
    height: 100%;
    width: 0%;
    background: linear-gradient(90deg, #357be8, var(--accent));
    box-shadow: 0 0 12px var(--accent-glow);
    transition: width 120ms ease-out;
  }
  .bar-fill.indeterminate {
    width: 35%;
    animation: slide 1.1s ease-in-out infinite;
  }
  @keyframes slide {
    0% { transform: translateX(-100%); }
    100% { transform: translateX(300%); }
  }
  .footer {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding-top: 14px;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
  }
  .toggle {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    color: var(--muted);
    cursor: pointer;
  }
  .toggle input { accent-color: var(--accent); cursor: pointer; }
  .actions {
    display: flex;
    gap: 8px;
  }
  button {
    appearance: none;
    border: 1px solid var(--border);
    background: rgba(255, 255, 255, 0.06);
    color: var(--text);
    padding: 7px 14px;
    border-radius: 4px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
  }
  button:hover { background: rgba(255, 255, 255, 0.12); }
  button.primary {
    border-color: var(--accent);
    background: rgba(74, 163, 255, 0.22);
  }
  button.primary:hover { background: rgba(74, 163, 255, 0.34); }
  button[hidden] { display: none; }
</style>
</head>
<body>
  <div class="frame">
    <div class="top">
      <h1 class="title">${title}</h1>
      <span class="ver" id="buildLabel">Desktop v${version}</span>
    </div>
    <div class="center">
      <div class="status" id="status">Checking for updates...</div>
      <div class="bar-track"><div class="bar-fill indeterminate" id="bar"></div></div>
      <div class="detail" id="detail">Connecting to update server</div>
    </div>
    <div class="footer">
      <label class="toggle" title="Off runs uncapped for lowest latency. Applies on launch.">
        <input type="checkbox" id="vsync" ${vsyncChecked}>
        <span>VSync (Cap FPS)</span>
      </label>
      <div class="actions">
        <button id="retry" class="primary" hidden>Retry</button>
        <button id="offline" hidden>Play Offline</button>
        <button id="quit">Quit</button>
      </div>
    </div>
  </div>
<script>
  const api = window.vastLauncher;
  const statusEl = document.getElementById("status");
  const detailEl = document.getElementById("detail");
  const barEl = document.getElementById("bar");
  const buildEl = document.getElementById("buildLabel");
  const retryBtn = document.getElementById("retry");
  const offlineBtn = document.getElementById("offline");
  const quitBtn = document.getElementById("quit");
  const vsyncInput = document.getElementById("vsync");

  function formatMb(bytes) {
    return (bytes / 1048576).toFixed(1) + " MB";
  }

  api.onProgress((p) => {
    statusEl.textContent = p.message || "";
    statusEl.classList.toggle("error", p.phase === "error");
    if (p.build)
      buildEl.textContent = "Build " + p.build;

    if (p.phase === "downloading" && p.totalBytes > 0) {
      const pct = Math.max(0, Math.min(100, Math.round((p.downloadedBytes / p.totalBytes) * 100)));
      barEl.classList.remove("indeterminate");
      barEl.style.width = pct + "%";
      detailEl.textContent = formatMb(p.downloadedBytes) + " / " + formatMb(p.totalBytes) + " (" + p.completedFiles + " / " + p.totalFiles + " files)";
    } else if (p.phase === "ready" || p.phase === "offline") {
      barEl.classList.remove("indeterminate");
      barEl.style.width = "100%";
      detailEl.textContent = "Starting game...";
    } else if (p.phase === "error") {
      barEl.classList.remove("indeterminate");
      barEl.style.width = "0%";
      detailEl.textContent = "Check your internet connection and try again.";
    } else {
      barEl.classList.add("indeterminate");
      barEl.style.width = "";
      detailEl.textContent = p.phase === "cleaning" ? "Removing old build files..." : "Verifying local files...";
    }

    retryBtn.hidden = p.phase !== "error";
    offlineBtn.hidden = p.phase !== "error" || !p.canLaunchOffline;
  });

  vsyncInput.addEventListener("change", () => {
    api.setVsync(vsyncInput.checked);
  });
  retryBtn.addEventListener("click", () => {
    retryBtn.hidden = true;
    offlineBtn.hidden = true;
    api.retry();
  });
  offlineBtn.addEventListener("click", () => {
    api.launchOffline();
  });
  quitBtn.addEventListener("click", () => {
    api.quit();
  });

  api.start();
</script>
</body>
</html>`;
}
