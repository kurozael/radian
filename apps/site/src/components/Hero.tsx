import type { RefObject } from "preact";
import { useState } from "preact/hooks";
import { brand } from "../brand.ts";
import { ArrowRightIcon, CheckIcon, CopyIcon, GitHubIcon, PlayIcon } from "./Icons.tsx";
import { OpticsCanvas } from "./OpticsCanvas.tsx";

const HERO_SPECS = [
  { val: "Forward+", lbl: "16x9x24 Clusters" },
  { val: "Reverse-Z", lbl: "HDR rgba16float" },
  { val: "WebRTC", lbl: "WASM AOI Netcode" },
  { val: "MIT", lbl: "Zero Royalties" },
];

export function Hero({ cliRef, onOpenDocs }: { cliRef: RefObject<HTMLDivElement | null>; onOpenDocs: () => void }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(brand.cliCommand).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <section id="top" class="hero">
      <div class="container hero-grid">
        <div>
          <div class="hero-badges">
            <span class="pill pill-mit">MIT Open Source</span>
            <span class="pill pill-live">
              <span class="pill-dot" />
              Native WebGPU + TypeScript
            </span>
          </div>

          <h1 class="hero-title">
            Build 3D worlds
            <span class="hero-title-accent">straight on WebGPU.</span>
          </h1>

          <p class="hero-lead">
            <strong>{brand.name}</strong> is an open-source TypeScript &amp; WebGPU game engine with a zero-install
            browser editor, Forward+ clustered HDR rendering, authoritative WebRTC multiplayer, and one-click publishing
            to Web, Steam, and Linux.
          </p>

          <div ref={cliRef} class="cli-box" role="region" aria-label="Quickstart command">
            <div class="cli-text">
              <span class="cli-prompt">$</span>
              <span>{brand.cliCommand}</span>
            </div>
            <button
              type="button"
              class={`cli-copy${copied ? " copied" : ""}`}
              onClick={handleCopy}
              aria-label="Copy CLI quickstart command"
            >
              {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
              <span>{copied ? "Copied" : "Copy"}</span>
            </button>
          </div>

          <div class="hero-cta-row">
            <a
              class="btn btn-primary btn-lg"
              href="/docs"
              onClick={(e) => {
                e.preventDefault();
                onOpenDocs();
              }}
            >
              Read Docs <ArrowRightIcon />
            </a>
            <a class="btn btn-play btn-lg" href={brand.editorUrl}>
              <PlayIcon size={12} /> Launch Web Editor
            </a>
            <a class="btn btn-lg" href={brand.githubUrl} target="_blank" rel="noreferrer">
              <GitHubIcon size={14} /> Source
            </a>
          </div>

          <div class="spec-strip" aria-label="Key architecture metrics">
            {HERO_SPECS.map((s) => (
              <div key={s.val} class="spec-cell">
                <div class="spec-val tabular">{s.val}</div>
                <div class="spec-lbl">{s.lbl}</div>
              </div>
            ))}
          </div>
        </div>

        <OpticsCanvas />
      </div>
    </section>
  );
}
