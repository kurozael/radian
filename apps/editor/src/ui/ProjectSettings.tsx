import { signal } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import { Resource, type PropertyOptions, type SettingsFieldSchema, type SettingsGroupSchema, type SettingsIssue, type SettingsTargetSchema } from "@radianengine/engine";
import { editor } from "../state/editor.ts";
import { IS_WEB_SANDBOX, supportsLocalFolderPicker } from "../state/sandbox-api.ts";
import { settingsModel as model, type EnvKeyDiff, type ExportPreview } from "../state/settings.ts";
import { EditorPortal, askConfirm, askText } from "./dialog.tsx";
import { ValueEditor, type Binding } from "./PropertyEditors.tsx";
import "./project-settings.css";

/** A short message in the window's footer. */
const notice = signal<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);

/** Timer that clears {@link notice}. */
let noticeTimer: ReturnType<typeof setTimeout> | null = null;

/** Show a footer message for a few seconds. */
function say(tone: "ok" | "warn" | "error", text: string): void {
  notice.value = { tone, text };
  if (noticeTimer)
    clearTimeout(noticeTimer);

  noticeTimer = setTimeout(() => (notice.value = null), 6000);
}

/** The key-diff confirmation shown before an export replaces a file. */
interface DiffPrompt {
  /** Dialog title. */
  title: string;
  /** The file that would be replaced. */
  path: string;
  /** Changes by variable name. */
  diff: EnvKeyDiff;
  /** Extra warning, e.g. live keys in a development file. */
  warning?: string;
  /** Settles with the user's answer. */
  resolve: (ok: boolean) => void;
}

/** The open diff confirmation. */
const diffPrompt = signal<DiffPrompt | null>(null);

/** Ask before replacing a file, listing which variables change (names only). */
function confirmDiff(prompt: Omit<DiffPrompt, "resolve">): Promise<boolean> {
  return new Promise((resolve) => (diffPrompt.value = { ...prompt, resolve }));
}

/** Open the Project Settings window. */
export function openProjectSettings(selected?: string): void {
  model.show(selected);
}

/** Whether {@link ProjectSettingsModel.init} ran. */
let initialised = false;

/** Mount once at the app root: sends the settings schema to the backend and shows the window when open. */
export function ProjectSettingsHost() {
  useEffect(() => {
    if (!initialised) {
      initialised = true;
      model.init();
    }
  }, []);

  return model.open.value ? <ProjectSettingsWindow /> : null;
}

/** Close, asking first when edits are unsaved. */
async function requestClose(): Promise<void> {
  const dirty = model.dirtyCount.value;
  if (dirty > 0) {
    const discard = await askConfirm({ title: "Discard Unsaved Settings?", message: `${dirty} unsaved change${dirty === 1 ? "" : "s"} will be lost.`, icon: "warning", confirmLabel: "Discard", danger: true });
    if (!discard)
      return;

    model.revert();
  }

  model.close();
}

/** Save staged edits and report the outcome. */
async function saveAll(): Promise<void> {
  if (await model.save())
    say("ok", "Settings saved");
}

/** Issue icon by level. */
const ISSUE_ICON: Record<SettingsIssue["level"], string> = { error: "error", warning: "warning", info: "info" };

/** The worst issue level of a group, for the list's marker. */
function worstLevel(issues: SettingsIssue[]): SettingsIssue["level"] | null {
  return issues.some((i) => i.level === "error") ? "error" : issues.some((i) => i.level === "warning") ? "warning" : null;
}

/** The first badge shown by a group's fields (Stripe's Test or Live, say). */
function groupBadge(group: SettingsGroupSchema): { label: string; tone: string } | null {
  for (const field of group.fields) {
    if (!field.badges.length)
      continue;

    if (field.secret) {
      const state = model.secret(group.type, field.name);
      if (state.badge)
        return { label: state.badge, tone: state.badgeTone ?? "info" };
    } else {
      const value = model.value(group.type, field.name);
      const badge = typeof value === "string" ? field.badges.find((b) => new RegExp(b.pattern.source, b.pattern.flags).test(value)) : undefined;
      if (badge)
        return { label: badge.label, tone: badge.tone };
    }
  }

  return null;
}

/** Whether a field matches the search text. */
function fieldMatches(group: SettingsGroupSchema, field: SettingsFieldSchema, query: string): boolean {
  const haystack = [field.title, field.name, field.key, field.description ?? "", field.group ?? "", group.title, ...Object.values(field.env).flat()].join(" ").toLowerCase();
  return query.split(/\s+/).every((word) => haystack.includes(word));
}

/** The settings window: groups on the left, the selected group's fields (or an export) on the right. */
function ProjectSettingsWindow() {
  const schema = model.schema.value;
  const state = model.state.value;
  const query = model.query.value.trim().toLowerCase();
  const selected = model.selected.value;
  const dirty = model.dirtyCount.value;
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    search.current?.focus();

    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (diffPrompt.value)
        return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        void requestClose();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        e.stopPropagation();
        void saveAll();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        e.stopPropagation();
        search.current?.focus();
        search.current?.select();
      }
    };

    window.addEventListener("keydown", onWindowKeyDown, true);
    return () => window.removeEventListener("keydown", onWindowKeyDown, true);
  }, []);

  const group = selected && !selected.startsWith("export:") ? model.group(selected) : undefined;
  const target = selected?.startsWith("export:") ? model.target(selected.slice(7)) : undefined;

  return (
    <EditorPortal>
      <div
        class="modal-backdrop ps-backdrop"
        style={{ zIndex: "var(--z-modal, 10000)" }}
        onMouseDown={(e) => e.target === e.currentTarget && void requestClose()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <div class="ps-window" role="dialog" aria-modal="true" aria-label="Project Settings">
          <div class="modal-header ps-header">
            <span class="ps-header-badge">
              <span class="icon">tune</span>
            </span>
            <div class="ps-header-title">
              <h2>Project Settings</h2>
              <span class="ps-header-sub">Configuration &amp; Secrets</span>
            </div>
            {dirty > 0 && <span class="ps-dirty-chip">{dirty} Unsaved</span>}
            <span class="spacer" />
            <div class="search-field ps-search">
              <span class="icon">search</span>
              <input ref={search} placeholder="Search settings (Ctrl+F)..." value={model.query.value} onInput={(e) => (model.query.value = (e.currentTarget as HTMLInputElement).value)} />
              {query && (
                <button class="icon-button small" title="Clear Search" aria-label="Clear search" onClick={() => (model.query.value = "")}>
                  <span class="icon">close</span>
                </button>
              )}
            </div>
            <button class="icon-button" title="Close (Esc)" aria-label="Close Project Settings" onClick={() => void requestClose()}>
              <span class="icon">close</span>
            </button>
          </div>
          {!schema || !state ? (
            <div class="ps-loading empty-state">
              {model.error.value ? (
                <>
                  <span class="icon">folder_open</span>
                  <div class="empty-title">{model.error.value}</div>
                  {IS_WEB_SANDBOX && supportsLocalFolderPicker() && (
                    <div class="empty-actions">
                      <button
                        class="btn primary"
                        onClick={async () => {
                          await editor.openLocalFolder();
                          void model.reload().catch(() => {});
                        }}
                      >
                        <span class="icon">folder_open</span>
                        Open Project Folder
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <>
                  <span class="icon spin">progress_activity</span>
                  Loading Project Settings
                </>
              )}
            </div>
          ) : (
            <div class="ps-body">
              <GroupList query={query} />
              <div class="ps-pane">
                {model.changedOnDisk.value && (
                  <div class="ps-banner warn">
                    <span class="icon">sync_problem</span>
                    Settings changed on disk while you have unsaved edits. Saved values are reloaded; your edits stay on top.
                  </div>
                )}
                {query ? <SearchResults query={query} /> : group ? <GroupPane group={group} /> : target ? <ExportPane key={target.id} target={target} /> : <div class="empty-state">Pick a group</div>}
              </div>
            </div>
          )}
          <div class="ps-footer">
            <div class="ps-storage" title={state ? `Public values: committed files in the project.\nSecrets: ${state.secretsFile} (this user only, never committed or published).` : undefined}>
              <span class="icon">lock</span>
              <span class="ps-storage-text">Secrets: {state?.secretsFile ?? "..."}</span>
            </div>
            <span class="spacer" />
            {model.error.value && state && (
              <span class="ps-notice error" title={model.error.value}>
                <span class="icon">error</span>
                <span>{model.error.value}</span>
              </span>
            )}
            {notice.value && (
              <span class={`ps-notice ${notice.value.tone}`}>
                <span class="icon">{notice.value.tone === "ok" ? "check_circle" : notice.value.tone === "warn" ? "warning" : "error"}</span>
                <span>{notice.value.text}</span>
              </span>
            )}
            <div class="ps-footer-actions">
              <button class="btn" disabled={dirty === 0 || model.busy.value} onClick={() => model.revert()}>
                <span class="icon">undo</span>
                Revert
              </button>
              <button class="btn primary" disabled={dirty === 0 || model.busy.value} title="Save (Ctrl+S)" onClick={() => void saveAll()}>
                <span class="icon">save</span>
                Save
              </button>
            </div>
          </div>
        </div>
        <DiffDialog />
      </div>
    </EditorPortal>
  );
}

/** The left column: groups by category, then the export targets. */
function GroupList({ query }: { query: string }) {
  const schema = model.schema.value!;
  const selected = model.selected.value;
  const categories: string[] = [];
  for (const group of schema.groups)
    if (!categories.includes(group.category))
      categories.push(group.category);

  return (
    <div class="ps-nav">
      {categories.map((category) => {
        const groups = schema.groups.filter((g) => g.category === category && (!query || g.fields.some((f) => fieldMatches(g, f, query))));
        if (!groups.length)
          return null;

        return (
          <div key={category} class="ps-nav-section">
            <div class="ps-nav-heading">{category}</div>
            {groups.map((group) => {
              const issues = model.issues(group.type);
              const level = worstLevel(issues);
              const badge = groupBadge(group);
              const staged = model.dirtyGroups().includes(group.type);
              const matches = query ? group.fields.filter((f) => fieldMatches(group, f, query)).length : 0;
              return (
                <button
                  key={group.type}
                  class={`ps-nav-row${selected === group.type && !query ? " selected" : ""}`}
                  title={group.description}
                  onClick={() => {
                    model.query.value = "";
                    model.selected.value = group.type;
                  }}
                >
                  <span class="icon type-icon">{group.icon}</span>
                  <span class="label">{group.title}</span>
                  {staged && <span class="ps-dot accent" title="Unsaved changes" />}
                  {badge && <span class={`ps-badge ${badge.tone}`}>{badge.label}</span>}
                  {query ? <span class="count">{matches}</span> : level && <span class={`icon ps-level ${level}`} title={`${issues.length} note${issues.length === 1 ? "" : "s"}`}>{ISSUE_ICON[level]}</span>}
                </button>
              );
            })}
          </div>
        );
      })}
      {!query && schema.targets.length > 0 && (
        <div class="ps-nav-section">
          <div class="ps-nav-heading">Environment Files</div>
          {schema.targets.map((target) => (
            <button key={target.id} class={`ps-nav-row${selected === `export:${target.id}` ? " selected" : ""}`} title={target.description} onClick={() => (model.selected.value = `export:${target.id}`)}>
              <span class="icon type-icon">{target.secrets ? "vpn_key" : "description"}</span>
              <span class="label">{target.title}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Notes at the top of a group. */
function IssueList({ issues }: { issues: SettingsIssue[] }) {
  if (!issues.length)
    return null;

  return (
    <div class="ps-issues">
      {issues.map((issue, i) => (
        <div key={i} class={`ps-issue ${issue.level}`}>
          <span class="icon">{ISSUE_ICON[issue.level]}</span>
          <span>{issue.message}</span>
        </div>
      ))}
    </div>
  );
}

/** One group: header, notes, connection tests and fields under their sub-headings. */
function GroupPane({ group }: { group: SettingsGroupSchema }) {
  const state = model.state.value!;
  const groupState = state.groups[group.type];
  const issues = model.issues(group.type);
  const badge = groupBadge(group);
  const hasSecrets = group.fields.some((f) => f.secret);
  const sectionsOf = (fields: SettingsFieldSchema[]) => {
    const out: Array<{ title: string | undefined; fields: SettingsFieldSchema[] }> = [];
    for (const field of fields) {
      const last = out[out.length - 1];
      if (last && last.title === field.group)
        last.fields.push(field);
      else
        out.push({ title: field.group, fields: [field] });
    }

    return out;
  };
  const sections = sectionsOf(group.fields.filter((f) => !f.advanced));
  const advanced = sectionsOf(group.fields.filter((f) => f.advanced));
  const advancedIssue = issues.some((x) => group.fields.some((f) => f.advanced && f.name === x.field));
  const renderSections = (list: typeof sections) =>
    list.map((section, i) => (
      <div key={i} class="ps-section">
        {section.title && <div class="prop-group-title">{section.title}</div>}
        {section.fields.map((field) => (
          <FieldRow key={field.name} group={group} field={field} issues={issues.filter((x) => x.field === field.name)} />
        ))}
      </div>
    ));

  return (
    <div class="ps-group">
      <div class="ps-group-header">
        <span class="icon ps-group-icon">{group.icon}</span>
        <div class="ps-group-titles">
          <div class="ps-group-title">
            {group.title}
            {badge && <span class={`ps-badge ${badge.tone}`}>{badge.label}</span>}
          </div>
          {group.description && <div class="ps-group-description">{group.description}</div>}
        </div>
      </div>
      <div class="ps-chips">
        <span class="ps-chip" title="Public values: committed with the project">
          <span class="icon">description</span>
          {groupState?.file ?? group.file}
          {groupState && !groupState.exists && <em>Not Saved Yet</em>}
        </span>
        {hasSecrets && (
          <span class="ps-chip secret" title={`Secrets: ${state.secretsFile}\nThis user only. Never committed, exported only on request, never published.`}>
            <span class="icon">lock</span>
            Secrets Stored Per User
          </span>
        )}
      </div>
      <IssueList issues={issues} />
      {group.tests.length > 0 && <TestBar group={group} />}
      {renderSections(sections)}
      {advanced.length > 0 && (
        <details class="ps-advanced" open={advancedIssue}>
          <summary class="prop-group-title">Advanced (defaults work)</summary>
          {renderSections(advanced)}
        </details>
      )}
    </div>
  );
}

/** A group's Test Connection buttons and their last results. */
function TestBar({ group }: { group: SettingsGroupSchema }) {
  const dirty = model.dirtyGroups().includes(group.type);
  return (
    <div class="ps-tests">
      {group.tests.map((test, index) => {
        const result = model.tests.value[`${group.type}#${index}`];
        return (
          <div key={index} class="ps-test">
            <button class="btn" disabled={result === "running"} title={`${test.description ?? test.url}\nOnly runs when you click it.${dirty ? "\nUses saved values: save your edits first." : ""}`} onClick={() => void model.test(group.type, index)}>
              <span class={`icon${result === "running" ? " spin" : ""}`}>{result === "running" ? "progress_activity" : "network_check"}</span>
              {test.label}
            </button>
            {result && result !== "running" && (
              <span class={`ps-test-result ${result.ok ? "ok" : "error"}`}>
                <span class="icon">{result.ok ? "check_circle" : "error"}</span>
                {result.message}
              </span>
            )}
            {result && result !== "running" && result.checks && (
              <ul class="ps-checks">
                {result.checks.map((check, i) => (
                  <li key={i} class={check.ok === null ? "note" : check.ok ? "ok" : "error"}>
                    <span class="icon">{check.ok === null ? "info" : check.ok ? "check_circle" : "error"}</span>
                    <span>
                      <b>{check.label}</b>: {check.detail}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** One field: label, editor, its environment variables and its own notes. */
function FieldRow({ group, field, issues }: { group: SettingsGroupSchema; field: SettingsFieldSchema; issues: SettingsIssue[] }) {
  const staged = model.isStaged(group.type, field.name);
  const env = Object.entries(field.env).flatMap(([target, names]) => names.map((name) => ({ name, target })));
  const errors = issues.filter((i) => i.level === "error");
  return (
    <div class={`prop ps-prop${staged ? " staged" : ""}${errors.length ? " invalid" : ""}`}>
      <div class="prop-label" title={`${field.title}${field.description ? `\n${field.description}` : ""}\nKey: ${field.key}`}>
        {field.secret && <span class="icon ps-lock">lock</span>}
        {field.title}
      </div>
      <div class="prop-value">
        {field.secret ? <SecretField group={group} field={field} /> : <PublicField group={group} field={field} />}
        {field.description && <div class="ps-hint">{field.description}</div>}
        {errors.map((issue, i) => (
          <div key={i} class="ps-field-error">{issue.message.replace(`${field.title}: `, "")}</div>
        ))}
        {env.length > 0 && (
          <div class="ps-env" title="Exported as these environment variables">
            {env.map(({ name, target }) => (
              <span key={`${target}-${name}`} class="ps-env-var">
                {name}
                <em>{target.replace(":", " ")}</em>
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** Editor options for a public field: the schema's kind, with resources read back as paths. */
function editorOptions(field: SettingsFieldSchema): PropertyOptions {
  return {
    kind: field.kind,
    of: field.of,
    resource: field.resource,
    readOnly: field.readOnly || field.transient,
    textArea: field.textArea,
    placeholder: field.placeholder,
    range: field.range,
  };
}

/** A public value, edited with the inspector's widgets (enums get their declared labels). */
function PublicField({ group, field }: { group: SettingsGroupSchema; field: SettingsFieldSchema }) {
  const value = model.value(group.type, field.name);
  const set = (next: unknown) => model.setValue(group.type, field.name, next instanceof Resource ? next.path : next);
  const binding: Binding = { get: () => value, set, begin: () => {}, end: () => {} };

  if (field.kind === "enum") {
    return (
      <select class="field" value={String(value)} disabled={field.readOnly} onChange={(e) => {
        const raw = (e.currentTarget as HTMLSelectElement).value;
        set(field.choices?.find((c) => String(c.value) === raw)?.value ?? raw);
      }}>
        {field.choices?.map((choice) => (
          <option key={String(choice.value)} value={String(choice.value)}>
            {choice.label}
          </option>
        ))}
      </select>
    );
  }

  if (field.kind === "boolean")
    return <input type="checkbox" class="checkbox" checked={!!value} disabled={field.readOnly} onChange={(e) => set((e.currentTarget as HTMLInputElement).checked)} />;

  const badge = typeof value === "string" && value ? field.badges.find((b) => new RegExp(b.pattern.source, b.pattern.flags).test(value)) : undefined;
  return (
    <div class="ps-public">
      <div class="ps-public-editor">
        <ValueEditor options={editorOptions(field)} value={value} binding={binding} />
      </div>
      {badge && <span class={`ps-badge ${badge.tone}`}>{badge.label}</span>}
    </div>
  );
}

/** A secret: masked unless revealed, with Reveal, Copy, Edit, Generate and Clear. The value only arrives on request. */
function SecretField({ group, field }: { group: SettingsGroupSchema; field: SettingsFieldSchema }) {
  const state = model.secret(group.type, field.name);
  const revealed = model.revealed.value[`${group.type}.${field.name}`];
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [visible, setVisible] = useState(false);
  const multiline = field.generate === "ed25519" || field.generate === "ssh-ed25519" || field.textArea;
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (hideTimer.current)
      clearTimeout(hideTimer.current);
  }, []);

  const fail = (error: unknown) => say("error", error instanceof Error ? error.message : String(error));

  const reveal = async () => {
    if (revealed) {
      model.hide(group.type, field.name);
      return;
    }

    try {
      await model.reveal(group.type, field.name);
      if (hideTimer.current)
        clearTimeout(hideTimer.current);

      hideTimer.current = setTimeout(() => model.hide(group.type, field.name), 30_000);
    } catch (error) {
      fail(error);
    }
  };

  const copy = async () => {
    try {
      await model.copy(group.type, field.name);
      say("ok", `${field.title} copied to the clipboard`);
    } catch (error) {
      fail(error);
    }
  };

  const generate = async () => {
    if (state.set && !state.staged) {
      const ok = await askConfirm({
        title: `Rotate ${field.title}?`,
        message: `${field.rotateWarning ?? "Anything using the current value stops working until it gets the new one."} The new value goes straight into your secret store.`,
        icon: "autorenew",
        confirmLabel: "Rotate",
        danger: true,
      });
      if (!ok)
        return;
    }

    try {
      const result = await model.generate(group.type, field.name);
      const moved = result.publicKeyField ? group.fields.find((f) => f.name === result.publicKeyField)?.title : undefined;
      say("ok", `${field.title} ${result.rotated ? "rotated" : "generated"}${moved ? `; the old public key is now in ${moved}` : ""}. Export the env files to deploy it.`);
    } catch (error) {
      fail(error);
    }
  };

  const draftValid = !draft || !field.pattern || new RegExp(field.pattern.source, field.pattern.flags).test(draft.trim());

  if (editing) {
    const apply = () => {
      model.setSecret(group.type, field.name, draft.trim() || null);
      setEditing(false);
      setDraft("");
    };

    const cancel = () => {
      setEditing(false);
      setDraft("");
    };

    const onKeyDown = (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === "Enter" && (!multiline || e.ctrlKey)) {
        e.preventDefault();
        apply();
      } else if (e.key === "Escape") {
        e.preventDefault();
        cancel();
      }
    };

    return (
      <div class="ps-secret editing">
        <div class="ps-secret-row">
          {multiline ? (
            <textarea class={`field mono ps-secret-input${visible ? "" : " concealed"}`} value={draft} placeholder={`Paste the new ${field.title}`} autocomplete="off" spellcheck={false} onInput={(e) => setDraft((e.currentTarget as HTMLTextAreaElement).value)} onKeyDown={onKeyDown} ref={(el) => el?.focus()} />
          ) : visible ? (
            <input class="field mono" type="text" value={draft} placeholder={`Paste the new ${field.title}`} autocomplete="off" spellcheck={false} onInput={(e) => setDraft((e.currentTarget as HTMLInputElement).value)} onKeyDown={onKeyDown} ref={(el) => el?.focus()} />
          ) : (
            <input class="field mono" type="password" value={draft} placeholder={`Paste the new ${field.title}`} autocomplete="new-password" spellcheck={false} onInput={(e) => setDraft((e.currentTarget as HTMLInputElement).value)} onKeyDown={onKeyDown} ref={(el) => el?.focus()} />
          )}
          <button class="tool-button" title={visible ? "Hide" : "Show"} onClick={() => setVisible(!visible)}>
            <span class="icon">{visible ? "visibility_off" : "visibility"}</span>
          </button>
          <button class="tool-button" title="Apply (Enter); Save writes it to your secret store" onClick={apply}>
            <span class="icon">check</span>
          </button>
          <button class="tool-button" title="Cancel (Esc)" onClick={cancel}>
            <span class="icon">close</span>
          </button>
        </div>
        {!draftValid && <div class="ps-field-error">{field.patternMessage ?? "Unexpected format"}</div>}
      </div>
    );
  }

  return (
    <div class="ps-secret">
      <div class="ps-secret-row">
        {revealed !== undefined ? (
          multiline ? <textarea class="field mono ps-revealed" readOnly value={revealed} /> : <input class="field mono ps-revealed" readOnly value={revealed} onFocus={(e) => (e.currentTarget as HTMLInputElement).select()} />
        ) : (
          <div class={`field mono ps-masked${state.set ? "" : " unset"}`} title={state.set ? "Masked. Reveal or Copy fetches the value from the editor backend." : undefined}>
            {state.set ? state.masked : "Not Set"}
          </div>
        )}
        {state.badge && <span class={`ps-badge ${state.badgeTone ?? "info"}`}>{state.badge}</span>}
        {state.staged && <span class="ps-badge accent" title="Applied here; Save writes it to your secret store">Unsaved</span>}
        <button class="tool-button" title={revealed !== undefined ? "Hide" : "Reveal (hides again after 30 s)"} disabled={!state.set || state.staged} onClick={() => void reveal()}>
          <span class="icon">{revealed !== undefined ? "visibility_off" : "visibility"}</span>
        </button>
        <button class="tool-button" title="Copy" disabled={!state.set || state.staged} onClick={() => void copy()}>
          <span class="icon">content_copy</span>
        </button>
        <button class="tool-button" title={state.set ? "Replace" : "Set"} onClick={() => setEditing(true)}>
          <span class="icon">edit</span>
        </button>
        {field.generate && (
          <button class="tool-button" title={state.set ? "Rotate: generate a new value" : "Generate"} disabled={model.busy.value} onClick={() => void generate()}>
            <span class="icon">autorenew</span>
          </button>
        )}
        {state.staged ? (
          <button class="tool-button" title="Undo This Change" onClick={() => model.unstageSecret(group.type, field.name)}>
            <span class="icon">undo</span>
          </button>
        ) : (
          state.set && (
            <button class="tool-button" title="Clear" onClick={() => model.setSecret(group.type, field.name, null)}>
              <span class="icon">delete</span>
            </button>
          )
        )}
      </div>
      {state.info && <div class="ps-hint">{state.info}</div>}
    </div>
  );
}

/** Every field matching the search, under its group's title. */
function SearchResults({ query }: { query: string }) {
  const schema = model.schema.value!;
  const groups = schema.groups.map((group) => ({ group, fields: group.fields.filter((f) => fieldMatches(group, f, query)) })).filter((g) => g.fields.length > 0);
  if (!groups.length)
    return <div class="empty-state">No settings match "{query}"</div>;

  return (
    <div class="ps-group">
      {groups.map(({ group, fields }) => {
        const issues = model.issues(group.type);
        return (
          <div key={group.type} class="ps-section">
            <button class="ps-search-group" onClick={() => {
              model.query.value = "";
              model.selected.value = group.type;
            }}>
              <span class="icon">{group.icon}</span>
              {group.title}
            </button>
            {fields.map((field) => (
              <FieldRow key={field.name} group={group} field={field} issues={issues.filter((x) => x.field === field.name)} />
            ))}
          </div>
        );
      })}
    </div>
  );
}

/** Live (danger-badged) secrets that a target exports, e.g. "Billing > Secret Key". */
function liveSecretsIn(target: SettingsTargetSchema, profile: string): string[] {
  const schema = model.schema.value!;
  const keys = [target.id, `${target.id}:${profile}`];
  return schema.groups.flatMap((group) =>
    group.fields.filter((f) => f.secret && keys.some((k) => f.env[k]?.length) && model.secret(group.type, f.name).badgeTone === "danger").map((f) => `${group.title} > ${f.title}`),
  );
}

/** One export target: its variables (secrets masked) and Download, Save To and Write To actions. */
function ExportPane({ target }: { target: SettingsTargetSchema }) {
  const state = model.state.value!;
  const [profile, setProfile] = useState("production");
  const [preview, setPreview] = useState<ExportPreview | null>(null);
  const [path, setPath] = useState("");
  const [working, setWorking] = useState(false);
  const local = state.localPaths[target.id];
  const dirty = model.dirtyCount.value > 0;

  useEffect(() => {
    let live = true;
    model.exportPreview(target.id, profile).then((p) => live && setPreview(p)).catch((error) => say("error", error instanceof Error ? error.message : String(error)));
    return () => {
      live = false;
    };
  }, [target.id, profile, state]);

  const run = async (action: () => Promise<void>) => {
    setWorking(true);
    try {
      await action();
    } catch (error) {
      say("error", error instanceof Error ? error.message : String(error));
    } finally {
      setWorking(false);
    }
  };

  const secretWarning = "The file holds secrets in plain text. Keep it out of every repository, chat and build; on servers give it mode 600.";

  const download = () =>
    run(async () => {
      if (target.secrets && !(await askConfirm({ title: `Export ${target.title}?`, message: secretWarning, icon: "key", confirmLabel: "Download" })))
        return;

      await model.download(target.id, profile);
      say("ok", `Downloaded ${target.fileName}`);
    });

  const saveTo = () =>
    run(async () => {
      if (!path.trim())
        throw new Error("Enter the full path of the file to write");

      let result = await model.exportTo(target.id, path.trim(), profile, false);
      if (result.exists) {
        if (!(await confirmDiff({ title: `Replace ${result.path}?`, path: result.path ?? path, diff: result.diff })))
          return;

        result = await model.exportTo(target.id, path.trim(), profile, true);
      }

      say("ok", `Wrote ${result.written}`);
    });

  const writeLocal = () =>
    run(async () => {
      const localProfile = target.local?.profile ?? "production";
      const live = liveSecretsIn(target, localProfile);
      const warning = live.length ? `Live credentials in a local development file: ${live.join(", ")}. Use test keys locally.` : undefined;
      let result = await model.writeLocal(target.id, false);
      if (result.exists) {
        if (!(await confirmDiff({ title: `Replace ${target.local?.label ?? target.fileName}?`, path: result.path ?? "", diff: result.diff, warning })))
          return;

        result = await model.writeLocal(target.id, true);
      } else if (warning && !(await askConfirm({ title: "Live Credentials", message: warning, icon: "warning", confirmLabel: "Write Anyway", danger: true }))) {
        return;
      }

      say("ok", `Wrote ${result.written}`);
    });

  const changeLocal = async () => {
    const next = await askText({ title: `${target.local?.label ?? target.title} Path`, message: "Absolute path of the file on this machine. Stored for you only.", icon: "folder_open", value: local?.path ?? "", confirmLabel: "Use Path" });
    if (next !== null)
      await run(() => model.setLocalPath(target.id, next));
  };

  const profiles = [{ id: "production", title: "Production" }, ...target.profiles];
  const unset = preview?.entries.filter((e) => !e.set && e.source !== "Constant") ?? [];

  return (
    <div class="ps-group">
      <div class="ps-group-header">
        <span class="icon ps-group-icon">{target.secrets ? "vpn_key" : "description"}</span>
        <div class="ps-group-titles">
          <div class="ps-group-title">{target.title}</div>
          {target.description && <div class="ps-group-description">{target.description}</div>}
        </div>
      </div>
      {target.secrets ? (
        <div class="ps-banner warn">
          <span class="icon">key</span>
          {secretWarning} Publishing never includes it.
        </div>
      ) : (
        <div class="ps-banner info">
          <span class="icon">public</span>
          Public values only: publishing passes them to the build. Secret fields can never map here.
        </div>
      )}
      {dirty && (
        <div class="ps-banner info">
          <span class="icon">info</span>
          Exports use saved settings: save or revert your edits first.
        </div>
      )}
      {target.profiles.length > 0 && (
        <div class="prop">
          <div class="prop-label">Profile</div>
          <div class="prop-value">
            <select class="field" value={profile} onChange={(e) => setProfile((e.currentTarget as HTMLSelectElement).value)}>
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}
      {target.secrets && (
        <div class="ps-actions">
          <button class="btn primary" disabled={working || dirty} onClick={() => void download()}>
            <span class="icon">download</span>
            Export {target.title}
          </button>
          <div class="ps-save-to">
            <input class="field mono" placeholder={`Full path, e.g. /path/to/${target.fileName}`} value={path} onInput={(e) => setPath((e.currentTarget as HTMLInputElement).value)} onKeyDown={(e) => e.stopPropagation()} />
            <button class="btn" disabled={working || dirty || !path.trim()} onClick={() => void saveTo()}>
              <span class="icon">save_as</span>
              Save To File
            </button>
          </div>
        </div>
      )}
      {target.local && local && (
        <div class="ps-local">
          <button class="btn" disabled={working || dirty} title={`Writes the ${profiles.find((p) => p.id === target.local!.profile)?.title ?? "default"} profile to ${local.path}; asks before replacing a file`} onClick={() => void writeLocal()}>
            <span class="icon">edit_document</span>
            Write To {target.local.label}
          </button>
          <span class="ps-local-path mono" title={local.path}>
            {local.path}
            {!local.exists && <em> (new file)</em>}
          </span>
          <button class="btn ghost" onClick={() => void changeLocal()}>
            Change
          </button>
        </div>
      )}
      {preview && preview.problems.length > 0 && <IssueList issues={preview.problems.map((message) => ({ level: "error", message }))} />}
      {unset.length > 0 && <IssueList issues={[{ level: "info", message: `Not set, written as comments: ${unset.map((e) => e.name).join(", ")}` }]} />}
      <div class="ps-env-table">
        <div class="ps-env-head">
          <span>Variable</span>
          <span>Value</span>
          <span>From</span>
        </div>
        {preview?.entries.map((entry) => (
          <div key={entry.name} class={`ps-env-row${entry.set ? "" : " unset"}`}>
            <span class="mono">{entry.name}</span>
            <span class="mono value" title={entry.value}>
              {entry.secret ? (entry.set ? <span class="ps-secret-mark"><span class="icon">lock</span>Secret</span> : "Not Set") : entry.set ? entry.value : "Not Set"}
            </span>
            <span class="source">{entry.source}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** The replace-file confirmation: variable names that are added, changed and removed, never their values. */
function DiffDialog() {
  const prompt = diffPrompt.value;
  if (!prompt)
    return null;

  const finish = (ok: boolean) => {
    diffPrompt.value = null;
    prompt.resolve(ok);
  };

  const list = (title: string, names: string[], tone: string) =>
    names.length > 0 && (
      <div class={`ps-diff-list ${tone}`}>
        <div class="ps-diff-title">
          {title} ({names.length})
        </div>
        <div class="ps-diff-names mono">{names.join("  ")}</div>
      </div>
    );

  return (
    <EditorPortal>
      <div
        class="modal-backdrop ps-diff-backdrop"
        style={{ zIndex: "calc(var(--z-modal, 10000) + 50)" }}
        onMouseDown={(e) => e.target === e.currentTarget && finish(false)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") finish(false);
        }}
      >
        <div class="modal dialog ps-diff" role="dialog" aria-modal="true" aria-label={prompt.title}>
          <div class="dialog-title" style={{ paddingRight: "10px" }}>
            <span class="ps-header-badge danger">
              <span class="icon">difference</span>
            </span>
            <span style={{ flex: 1, minWidth: 0 }}>{prompt.title}</span>
            <button class="icon-button small" title="Close (Esc)" aria-label="Close" onClick={() => finish(false)}>
              <span class="icon">close</span>
            </button>
          </div>
          <div class="dialog-message">
            <span class="mono">{prompt.path}</span> already exists. Variable names only; values are never shown.
          </div>
          <div class="dialog-body">
            {prompt.warning && (
              <div class="ps-issue warning">
                <span class="icon">warning</span>
                <span>{prompt.warning}</span>
              </div>
            )}
            {list("Added", prompt.diff.added, "added")}
            {list("Changed", prompt.diff.changed, "changed")}
            {list("Removed", prompt.diff.removed, "removed")}
            {prompt.diff.unchanged.length > 0 && <div class="ps-diff-unchanged">{prompt.diff.unchanged.length} unchanged</div>}
          </div>
          <div class="modal-footer">
            <button class="btn ghost" onClick={() => finish(false)}>
              Cancel
            </button>
            <button class="btn danger" ref={(el) => el?.focus()} onClick={() => finish(true)}>
              Replace File
            </button>
          </div>
        </div>
      </div>
    </EditorPortal>
  );
}
