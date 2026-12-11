import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Define RAF before preact/hooks is imported so useEffect flushes on the next tick instead of the 100ms Node fallback.
vi.hoisted(() => {
  Object.assign(globalThis, {
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  });
});

import { render } from "preact";
import { CenterPanel } from "./CenterPanel.tsx";
import { CommandPaletteHost, closeCommandPalette, openCommandPalette, paletteMode } from "./CommandPalette.tsx";
import { DeployButton, closeDeployDialog, openDeployDialog } from "./DeployDialog.tsx";
import { ProjectSettingsHost, openProjectSettings } from "./ProjectSettings.tsx";
import { settingsModel } from "../state/settings.ts";
import { DialogHost, Modal, askConfirm, askText, cancelActiveDialog } from "./dialog.tsx";
import { MenuList, PopupHost, closePopup, popupKey, showPopup } from "./popup.tsx";

const MOCK_PLAN = {
  steps: [
    "Run typecheck and test suite",
    "Build the web client and server archive",
    "Upload the server archive to game.example.com",
    "Send 60s restart countdown and switch to the new release",
    "Promote the client to production and verify https://vast.example.com",
  ],
  host: "vast@game.example.com",
  site: "https://vast.example.com",
  target: "workers" as const,
  project: "vast-client",
  destination: "Worker vast-client",
  hasAccount: true,
  customDomain: "vast.example.com",
  setup: [],
  manual: [],
  hasToken: true,
  hostKeys: 1,
  countdown: 60,
  latestBuild: "2026.12.08-1",
};

/** Flush microtasks, Preact signal updates, and RAF-scheduled effects. */
async function flush(): Promise<void> {
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
}

let domWindow: Window;
let mountEl: HTMLDivElement;

beforeAll(() => {
  domWindow = new Window({ url: "http://127.0.0.1:5180/" });
  Object.assign(globalThis, {
    window: domWindow,
    document: domWindow.document,
    Node: domWindow.Node,
    Element: domWindow.Element,
    HTMLElement: domWindow.HTMLElement,
    HTMLInputElement: domWindow.HTMLInputElement,
    HTMLTextAreaElement: domWindow.HTMLTextAreaElement,
    HTMLSelectElement: domWindow.HTMLSelectElement,
    HTMLButtonElement: domWindow.HTMLButtonElement,
    HTMLDivElement: domWindow.HTMLDivElement,
    Event: domWindow.Event,
    MouseEvent: domWindow.MouseEvent,
    KeyboardEvent: domWindow.KeyboardEvent,
  });
});

afterAll(async () => {
  await domWindow.happyDOM.close();
});

beforeEach(() => {
  mountEl = document.createElement("div");
  mountEl.id = "test-root";
  document.body.appendChild(mountEl);

  vi.stubGlobal(
    "EventSource",
    class MockEventSource {
      onmessage: ((e: MessageEvent) => void) | null = null;
      close(): void {}
    },
  );

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/deploy/plan")) {
        return new Response(JSON.stringify(MOCK_PLAN), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/deploy/jobs")) {
        return new Response(JSON.stringify({ jobs: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/settings")) {
        return new Response(
          JSON.stringify({
            secretsFile: ".vast/secrets.json",
            groups: {},
            localPaths: {},
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }),
  );
});

afterEach(() => {
  closeDeployDialog();
  closeCommandPalette();
  closePopup();
  cancelActiveDialog();
  settingsModel.close();
  render(null, mountEl);
  mountEl.remove();
  // Clean up any leftover portal nodes if any remained.
  for (const child of Array.from(document.body.children)) {
    if (child.id !== "test-root")
      child.remove();
  }
  vi.unstubAllGlobals();
});

describe("Playmode stacking isolation & top-level modal portals", () => {
  it("isolates CenterPanel view-area, Viewport, and game-ui into explicit stacking contexts", async () => {
    render(<CenterPanel />, mountEl);
    await flush();

    const viewArea = mountEl.querySelector<HTMLElement>(".view-area");
    const viewport = mountEl.querySelector<HTMLElement>(".viewport");
    const gameUi = mountEl.querySelector<HTMLElement>(".game-ui");

    expect(viewArea).not.toBeNull();
    expect(viewport).not.toBeNull();
    expect(gameUi).not.toBeNull();

    // Stacking isolation traps high game UI z-indices (e.g. 5000 / 21000) inside the viewport.
    expect(viewArea!.style.isolation).toBe("isolate");
    expect(viewArea!.style.position).toBe("relative");
    expect(viewArea!.style.zIndex).toContain("--z-viewport");
    expect(viewArea!.style.contain).toContain("layout");

    expect(viewport!.style.isolation).toBe("isolate");
    expect(viewport!.style.zIndex).toContain("--z-viewport");

    expect(gameUi!.style.isolation).toBe("isolate");
    expect(gameUi!.style.zIndex).toBe("1");
    expect(gameUi!.style.contain).toContain("layout");
    expect(gameUi!.style.contain).toContain("paint");
  });

  it("portals DeployDialog directly into document.body outside a z-index-trapped topbar", async () => {
    render(
      <div class="topbar" style={{ position: "relative", zIndex: 10 }}>
        <DeployButton />
      </div>,
      mountEl,
    );
    await flush();

    openDeployDialog("deploy", "plan");
    await flush();

    const topbar = mountEl.querySelector(".topbar")!;
    const backdrop = document.body.querySelector<HTMLElement>(".dc-backdrop");

    expect(backdrop).not.toBeNull();
    // Critical root fix: DeployDialog must NOT live inside .topbar's stacking context!
    expect(topbar.contains(backdrop)).toBe(false);
    expect(backdrop!.parentElement).toBe(document.body);
    expect(backdrop!.style.zIndex).toContain("--z-modal");
  });

  it("enforces high-contrast danger hover rules and canonical --z-modal tokens in dialog CSS", () => {
    const deployCss = readFileSync(resolve(process.cwd(), "apps/editor/src/ui/deploy-console.css"), "utf8");
    const settingsCss = readFileSync(resolve(process.cwd(), "apps/editor/src/ui/project-settings.css"), "utf8");

    expect(deployCss).toContain("var(--z-modal");
    expect(deployCss).not.toMatch(/\.dc-backdrop\s*\{[^}]*z-index:\s*90\s*;/);
    expect(deployCss).toContain(".dc-window .btn.danger:hover:not(:disabled)");
    expect(deployCss).toContain("--danger-ink, #ffffff");

    expect(settingsCss).toContain("var(--z-modal");
    expect(settingsCss).not.toMatch(/\.ps-backdrop\s*\{[^}]*z-index:\s*80\s*;/);
    expect(settingsCss).toContain(".ps-window .btn.danger:hover:not(:disabled)");
    expect(settingsCss).toContain("--danger-ink, #ffffff");
  });
});

describe("DeployDialog open, tab switch, and keyboard dismissal", () => {
  it("opens Full Deploy plan, switches tabs, and closes on Escape and backdrop click", async () => {
    render(<DeployButton />, mountEl);
    await flush();

    openDeployDialog("deploy", "plan");
    await flush();

    const dialogEl = document.body.querySelector<HTMLElement>(".dc-window");
    expect(dialogEl).not.toBeNull();
    expect(dialogEl!.getAttribute("aria-modal")).toBe("true");

    const dangerAction = dialogEl!.querySelector<HTMLButtonElement>(".dc-footer .btn.danger");
    expect(dangerAction).not.toBeNull();
    expect(dangerAction!.textContent).toContain("Deploy And Restart Server");

    // Switch to Web Client (Cloudflare) tab
    const tabs = Array.from(dialogEl!.querySelectorAll<HTMLButtonElement>(".dc-tab"));
    const cfTab = tabs.find((t) => t.textContent?.includes("Web Client"));
    expect(cfTab).toBeDefined();
    cfTab!.click();
    await flush();

    const primaryAction = dialogEl!.querySelector<HTMLButtonElement>(".dc-footer .btn.primary");
    expect(primaryAction).not.toBeNull();
    expect(primaryAction!.textContent).toContain("Upload To Cloudflare");

    // Escape closes the dialog
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
    expect(document.body.querySelector(".dc-window")).toBeNull();

    // Re-open and close via backdrop mousedown
    openDeployDialog("deploy", "plan");
    await flush();
    const backdrop = document.body.querySelector<HTMLElement>(".dc-backdrop");
    expect(backdrop).not.toBeNull();
    backdrop!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flush();
    expect(document.body.querySelector(".dc-window")).toBeNull();
  });
});

describe("CommandPaletteHost portal, filtering, and keyboard navigation", () => {
  it("portals to document.body, filters commands, navigates with arrows, and closes on Escape", async () => {
    render(<CommandPaletteHost />, mountEl);
    await flush();

    openCommandPalette("commands");
    await flush();

    const backdrop = document.body.querySelector<HTMLElement>(".palette-backdrop");
    expect(backdrop).not.toBeNull();
    expect(backdrop!.parentElement).toBe(document.body);
    expect(backdrop!.style.zIndex).toContain("--z-modal");

    const input = document.body.querySelector<HTMLInputElement>(".palette-input");
    expect(input).not.toBeNull();

    // Filter to "Deploy"
    input!.value = ">deploy";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();

    const rows = Array.from(document.body.querySelectorAll<HTMLButtonElement>(".palette-row"));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].textContent).toContain("Deploy Build");

    // Clear filter and navigate with ArrowDown / End / Home
    input!.value = ">";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();

    const allRowsBefore = Array.from(document.body.querySelectorAll<HTMLButtonElement>(".palette-row"));
    expect(allRowsBefore.length).toBeGreaterThan(2);
    expect(allRowsBefore[0].classList.contains("active")).toBe(true);

    input!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await flush();
    const afterDown = Array.from(document.body.querySelectorAll<HTMLButtonElement>(".palette-row"));
    expect(afterDown[1].classList.contains("active")).toBe(true);

    input!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    await flush();
    const afterEnd = Array.from(document.body.querySelectorAll<HTMLButtonElement>(".palette-row"));
    expect(afterEnd[afterEnd.length - 1].classList.contains("active")).toBe(true);

    // Escape closes the command palette
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
    expect(paletteMode.value).toBeNull();
    expect(document.body.querySelector(".palette-backdrop")).toBeNull();
  });
});

describe("DialogHost, Modal, and PopupHost portal stacking", () => {
  it("portals askConfirm and askText above modals and resolves on confirm/cancel/Escape", async () => {
    render(<DialogHost />, mountEl);
    await flush();

    const confirmPromise = askConfirm({
      title: "Delete Object?",
      message: "This action cannot be undone.",
      confirmLabel: "Delete",
      danger: true,
    });
    await flush();

    const backdrop = document.body.querySelector<HTMLElement>(".dialog-backdrop");
    expect(backdrop).not.toBeNull();
    expect(backdrop!.parentElement).toBe(document.body);
    expect(backdrop!.style.zIndex).toContain("--z-modal");

    const dangerBtn = backdrop!.querySelector<HTMLButtonElement>(".btn.danger");
    expect(dangerBtn).not.toBeNull();
    expect(dangerBtn!.textContent).toBe("Delete");
    dangerBtn!.click();
    expect(await confirmPromise).toBe(true);

    const textPromise = askText({
      title: "New Scene",
      value: "sector-01",
      confirmLabel: "Create",
    });
    await flush();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(await textPromise).toBeNull();
  });

  it("renders reusable Modal through EditorPortal and closes on Escape", async () => {
    const onClose = vi.fn();
    render(
      <Modal title="Export Summary" subtitle="Preview" icon="tune" onClose={onClose}>
        <div>Body content</div>
      </Modal>,
      mountEl,
    );
    await flush();

    const backdrop = document.body.querySelector<HTMLElement>(".modal-backdrop");
    expect(backdrop).not.toBeNull();
    expect(backdrop!.parentElement).toBe(document.body);
    expect(backdrop!.style.zIndex).toContain("--z-modal");

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("portals PopupHost directly into document.body at --z-popup and closes on Escape", async () => {
    const onAction = vi.fn();
    render(<PopupHost />, mountEl);
    await flush();

    showPopup(120, 80, <MenuList items={[{ label: "Inspect", icon: "search", action: onAction }]} />, { key: "test-menu" });
    await flush();

    const popupEl = document.body.querySelector<HTMLElement>(".popup");
    expect(popupEl).not.toBeNull();
    expect(popupEl!.parentElement).toBe(document.body);
    expect(popupEl!.style.zIndex).toContain("--z-popup");

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
    expect(popupKey.value).toBeNull();
    expect(document.body.querySelector(".popup")).toBeNull();
  });

  it("portals ProjectSettingsHost directly into document.body at --z-modal and closes on Escape", async () => {
    render(<ProjectSettingsHost />, mountEl);
    await flush();

    openProjectSettings();
    await flush();

    const backdrop = document.body.querySelector<HTMLElement>(".ps-backdrop");
    expect(backdrop).not.toBeNull();
    expect(backdrop!.parentElement).toBe(document.body);
    expect(backdrop!.style.zIndex).toContain("--z-modal");

    const winEl = backdrop!.querySelector<HTMLElement>(".ps-window");
    expect(winEl).not.toBeNull();
    expect(winEl!.getAttribute("aria-modal")).toBe("true");

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
    expect(settingsModel.open.value).toBe(false);
    expect(document.body.querySelector(".ps-backdrop")).toBeNull();
  });
});
