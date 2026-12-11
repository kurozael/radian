import { editor } from "../state/editor.ts";
import { exportCurrentProjectZip, IS_WEB_SANDBOX, sandboxFolderName, sandboxSource, supportsDirectDiskAccess, webProjectOpen } from "../state/sandbox-api.ts";
import { promptNewLocalProject } from "./actions.tsx";
import { fullscreen, toggleFullscreen } from "./layout.ts";
import { CLIENT_URL, MenuBar, currentPublishTarget, infoModal, publishProject, publishTargetItems } from "./menus.tsx";
import { closePopup, popupKey, showMenuAt } from "./popup.tsx";
import { openProjectSettings } from "./ProjectSettings.tsx";
import { DeployButton } from "./DeployDialog.tsx";
import { openCommandPalette } from "./CommandPalette.tsx";

/** Advance the active play session by a single frame (pausing first if currently running). */
function stepFrame(): void {
  const session = editor.playing.value;
  if (!session)
    return;

  if (!editor.paused.value)
    editor.paused.value = true;

  session.scene.tick(1 / 60);
  session.revision.value++;
}

/** Play, or Live state badge + Pause, Step, Eject and Stop while playing, centred in the top bar. */
function PlayControls() {
  const playing = editor.playing.value;
  const paused = editor.paused.value;
  const ejected = editor.ejected.value;
  const doc = editor.active.value;

  if (!playing) {
    return (
      <div class="play-group" role="group" aria-label="Play controls">
        <button class="play-button" title="Play the open scene in the viewport (F5)" disabled={!doc} onClick={() => editor.togglePlay()}>
          <span class="icon fill">play_arrow</span>
          <span class="play-label">Play</span>
        </button>
      </div>
    );
  }

  const stateClass = paused ? "paused" : ejected ? "ejected" : "live";
  const stateLabel = paused ? "Paused" : ejected ? "Ejected" : "Live";

  return (
    <div class={`play-group active${paused ? " paused" : ""}`} role="group" aria-label="Play controls">
      <span class={`play-state-badge ${stateClass}`} title={`Play session is ${stateLabel.toLowerCase()}`}>
        <span class="live-dot" />
        {stateLabel}
      </span>
      <button
        class={`play-button pause${paused ? " active" : ""}`}
        title={paused ? "Resume play session" : "Pause play session"}
        onClick={() => (editor.paused.value = !paused)}
      >
        <span class="icon fill">{paused ? "play_arrow" : "pause"}</span>
      </button>
      <button class="play-button step" title="Step one frame (pauses if running)" onClick={stepFrame}>
        <span class="icon">skip_next</span>
      </button>
      <button
        class={`play-button eject${ejected ? " active" : ""}`}
        title={ejected ? "Return to game camera (F8)" : "Eject to editor camera (F8)"}
        onClick={() => editor.toggleEject()}
      >
        <span class="icon">eject</span>
      </button>
      <button class="play-button stop" title="Stop and return to the edit scene (F5)" onClick={() => editor.togglePlay()}>
        <span class="icon fill">stop</span>
        <span class="play-label">Stop</span>
      </button>
    </div>
  );
}

/** Publish progress; click for the full log. */
function BuildStatus() {
  const build = editor.build.value;
  if (!build)
    return null;

  return (
    <button class={`status-chip ${build.status}`} title={`${build.target}\n${build.log.slice(-8).map((l) => l.text).join("\n")}\n\nClick for the full log`} onClick={() => (infoModal.value = "publish-log")}>
      <span class={`icon${build.status === "running" ? " spin" : ""}`}>{build.status === "running" ? "progress_activity" : build.status === "succeeded" ? "check_circle" : "error"}</span>
      {build.status === "running" ? `Publishing ${build.version}` : build.status === "succeeded" ? `Published ${build.version}` : "Publish Failed"}
    </button>
  );
}

/** The local dedicated server toggle, plus Open Client while it runs. */
function ServerControls() {
  const running = editor.server.value?.running ?? false;
  return (
    <>
      <button
        class={`status-chip server${running ? " running" : ""}`}
        title={running ? "Stop the local dedicated server (port 7777)" : "Start a local dedicated server for this project (port 7777)"}
        onClick={() => void editor.toggleServer()}
      >
        <span class="dot" />
        <span class="icon">dns</span>
        {running ? "Server Live" : "Server"}
      </button>
      {running && (
        <button class="icon-button" title="Open the game client in a new tab (needs npm run dev:client)" onClick={() => window.open(CLIENT_URL, "_blank")}>
          <span class="icon">open_in_new</span>
        </button>
      )}
    </>
  );
}

/** Publish, with the dedicated server's target platform picked from the attached dropdown. */
function PublishButton() {
  const running = editor.build.value?.status === "running";
  const target = currentPublishTarget();
  const open = popupKey.value === "publish-target";

  return (
    <div class="split-button">
      <button class="btn primary" title={`Build the client and the ${target?.label ?? "Linux x64"} dedicated server into builds/`} disabled={running} onClick={publishProject}>
        <span class="icon">rocket_launch</span>
        Publish
      </button>
      <button
        class={`btn primary split-toggle${open ? " open" : ""}`}
        title="Server platform to publish for"
        disabled={running || !target}
        onMouseDown={(e) => {
          e.preventDefault();
          if (open) closePopup();
          else showMenuAt(e.currentTarget, publishTargetItems(), "publish-target", "right");
        }}
      >
        <span class="target">{target?.id ?? "linux-x64"}</span>
        <span class="icon">expand_more</span>
      </button>
    </div>
  );
}

/** Controls shown in the right side of the top bar when hosted in the browser (local disk or browser-persisted projects). */
function LocalWebProjectControls() {
  const open = webProjectOpen.value;
  const folder = sandboxFolderName.value;
  const project = editor.project.value;
  const isBrowserStorage = sandboxSource.value === "browser-storage";

  return (
    <>
      {open && (
        <>
          <span
            class="project-pill"
            title={
              isBrowserStorage
                ? `Editing browser-persisted project '${folder}' (use Export .zip to save to disk)`
                : `Editing local folder '${folder}' directly on disk`
            }
          >
            {project?.title || folder}
          </span>
          <button class="icon-button" title="Project Settings" onClick={() => openProjectSettings()}>
            <span class="icon">tune</span>
          </button>
          {isBrowserStorage && (
            <button
              class="btn"
              title="Download this entire project folder as a .zip archive to disk"
              onClick={() => void exportCurrentProjectZip()}
            >
              <span class="icon">download</span>
              Export .zip
            </button>
          )}
          <span class="divider" />
        </>
      )}
      <button
        class="btn"
        title={supportsDirectDiskAccess() ? "Create a new Radian project folder on your local disk" : "Create a new Radian project in browser storage"}
        onClick={() => void promptNewLocalProject()}
      >
        <span class="icon">create_new_folder</span>
        New Project
      </button>
      <button
        class="btn primary"
        title="Open a local Radian project folder from your disk"
        onClick={() => void editor.openLocalFolder()}
      >
        <span class="icon">folder_open</span>
        {open ? "Switch Project" : "Open Project"}
      </button>
      <span class="divider" />
      <a class="btn ghost" href="/" title="Back to radianengine.com" style="text-decoration: none;">
        <span class="icon">home</span>
        Radian
      </a>
    </>
  );
}

/** Top bar: the menu bar, play controls in the centre, and server, build status, fullscreen and Publish on the right. */
export function Toolbar() {
  const project = editor.project.value;
  const playing = editor.playing.value;
  const paused = editor.paused.value;

  return (
    <div class={`topbar${playing ? " playing" : ""}${playing && paused ? " paused" : ""}`}>
      <div class="topbar-left">
        <span class="brand-badge" title={project ? `${project.title}\n${project.org}.${project.ident}\n${project.file}` : undefined}>
          <span class="brand icon fill">deployed_code</span>
        </span>
        <MenuBar />
        <button class="command-trigger" title="Quick Open and Command Palette (Ctrl+K)" onClick={() => openCommandPalette("all")}>
          <span class="icon">search</span>
          <span class="label">Search or command...</span>
          <kbd>Ctrl+K</kbd>
        </button>
      </div>
      <div class="topbar-center">
        <PlayControls />
      </div>
      <div class="topbar-right">
        {IS_WEB_SANDBOX ? (
          <>
            <LocalWebProjectControls />
            <button class="icon-button" title={fullscreen.value ? "Exit Fullscreen (F11)" : "Enter Fullscreen (F11)"} onClick={toggleFullscreen}>
              <span class="icon">{fullscreen.value ? "fullscreen_exit" : "fullscreen"}</span>
            </button>
          </>
        ) : (
          <>
            <ServerControls />
            <BuildStatus />
            {project?.title && (
              <>
                <span class="divider" />
                <span class="project-pill" title={`${project.org}.${project.ident}`}>
                  {project.title}
                </span>
              </>
            )}
            <button class="icon-button" title="Project Settings" onClick={() => openProjectSettings()}>
              <span class="icon">tune</span>
            </button>
            <button class="icon-button" title={fullscreen.value ? "Exit Fullscreen (F11)" : "Enter Fullscreen (F11)"} onClick={toggleFullscreen}>
              <span class="icon">{fullscreen.value ? "fullscreen_exit" : "fullscreen"}</span>
            </button>
            <span class="divider" />
            <DeployButton />
            <PublishButton />
          </>
        )}
      </div>
    </div>
  );
}
