import { useState } from "preact/hooks";
import { brand } from "../brand.ts";
import { BrandMark, CloseIcon, GitHubIcon, MenuIcon, PlayIcon } from "./Icons.tsx";

const NAV_ITEMS = [
  { href: "#features", label: "Features" },
  { href: "#editor", label: "Editor" },
  { href: "#showcase", label: "Showcase" },
  { href: "#architecture", label: "Architecture" },
  { href: "/docs", label: "Docs" },
];

export function Navbar({
  activeView,
  onNavigate,
  onGetStarted,
}: {
  activeView: "home" | "docs";
  onNavigate: (path: string) => void;
  onGetStarted: () => void;
}) {
  const [open, setOpen] = useState(false);

  const handleLink = (e: MouseEvent, href: string) => {
    e.preventDefault();
    setOpen(false);
    onNavigate(href);
  };

  return (
    <header class="navbar">
      <div class="container navbar-inner">
        <a
          href="/"
          class="brand-link"
          aria-label={`${brand.name} Home`}
          onClick={(e) => handleLink(e, "/")}
        >
          <BrandMark size={26} />
          <span>{brand.name}</span>
          <span class="brand-tag">WEBGPU</span>
        </a>

        <nav class="nav-links" aria-label="Primary navigation">
          {NAV_ITEMS.map((item) => (
            <a
              key={item.href}
              href={item.href}
              class={item.href === "/docs" && activeView === "docs" ? "active" : undefined}
              onClick={(e) => handleLink(e, item.href)}
            >
              {item.label}
            </a>
          ))}
        </nav>

        <div class="nav-actions">
          <a class="btn" href={brand.githubUrl} target="_blank" rel="noreferrer">
            <GitHubIcon size={14} />
            <span>GitHub</span>
          </a>
          <a class="btn btn-play" href={brand.editorUrl}>
            <PlayIcon size={12} />
            <span>Open Editor</span>
          </a>
          <button type="button" class="btn btn-primary" onClick={onGetStarted}>
            Get Started
          </button>
        </div>

        <button
          type="button"
          class="mobile-menu-btn"
          aria-label="Toggle menu"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? <CloseIcon /> : <MenuIcon />}
        </button>
      </div>

      <div class={`mobile-drawer${open ? " open" : ""}`}>
        {NAV_ITEMS.map((item) => (
          <a key={item.href} href={item.href} onClick={(e) => handleLink(e, item.href)}>
            {item.label}
          </a>
        ))}
        <div style="display: flex; gap: 8px; padding-top: 8px;">
          <a class="btn" style="flex: 1;" href={brand.githubUrl} target="_blank" rel="noreferrer">
            <GitHubIcon size={14} /> GitHub
          </a>
          <button
            type="button"
            class="btn btn-primary"
            style="flex: 1;"
            onClick={() => {
              setOpen(false);
              onGetStarted();
            }}
          >
            Get Started
          </button>
        </div>
      </div>
    </header>
  );
}
