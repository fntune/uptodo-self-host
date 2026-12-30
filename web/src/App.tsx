import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import { CloudItem, Fields, Kind, related, snippet, title } from "@uptodo/protocol";
import type { FormEvent } from "react";
import type { Repository, SearchResult } from "@uptodo/protocol";
import type { IconName } from "./Icon";
import { Document } from "./Document";
import { exportItems, importItems, LocalRepository, RemoteRepository, VersionConflict } from "./storage";
import { Icon } from "./Icon";
import { Access, AssistantSettings, ProcessingSettings, SignInFields } from "./Connections";
import { Automation } from "./Automation";

type Surface = "Library" | "Inbox" | "Today" | "Starred" | "Archive";
type Mode = "local" | "cloud" | "custom";
type Values = z.infer<typeof Fields>;
function changedFields(before: Values, after: Values): Values {
  return Fields.parse(Object.fromEntries(Fields.keyof().options
    .filter(key => after[key] !== undefined && JSON.stringify(before[key]) !== JSON.stringify(after[key]))
    .map(key => [key, after[key]])));
}
const routes: { name: Surface; icon: IconName }[] = [{ name: "Library", icon: "grid" }, { name: "Inbox", icon: "inbox" }, { name: "Today", icon: "calendar" }, { name: "Starred", icon: "star" }, { name: "Archive", icon: "archive" }];
function errorText(error: unknown): string { return error instanceof Error ? error.message : "Something went wrong. Please try again."; }
function day(value?: number): string { return value ? new Date(value * 1000).toISOString().slice(0, 10) : ""; }
function dateValue(value: string): number { return value ? Date.parse(`${value}T12:00:00`) / 1000 : 0; }
const hosted = "https://api.uptodo.ai";
const managed = ["api.uptodo.ai", "app.uptodo.ai", "uptodo.ai"].includes(location.hostname);

function linkedItem() {
  return location.hash.match(/^#item\/([a-zA-Z0-9_-]{1,128})$/)?.[1];
}

export function App() {
  const [repository, setRepository] = useState<Repository>();
  const [items, setItems] = useState<CloudItem[]>([]), [results, setResults] = useState<SearchResult[]>();
  const [surface, setSurface] = useState<Surface>("Library"), [selected, setSelected] = useState(linkedItem);
  const pendingItem = useRef(selected);
  const [query, setQuery] = useState(""), [project, setProject] = useState<string>();
  const [searchMode, setSearchMode] = useState<"loading" | "hybrid" | "keyword">();
  const [settings, setSettings] = useState<boolean | { setupKey: string }>(() => {
    const setupKey = location.hash.match(/^#setup\/([a-zA-Z0-9_-]{43})$/)?.[1];
    if (setupKey) return { setupKey };
    return !localStorage.getItem("uptodo-started") || ["cloud", "custom"].includes(localStorage.getItem("uptodo-mode") ?? "");
  });
  const [capture, setCapture] = useState(false);
  const [message, setMessage] = useState(""), [loading, setLoading] = useState(true), [mode, setMode] = useState<Mode>("local");
  const flush = useRef<() => Promise<boolean>>(async () => true);
  const refreshVersion = useRef(0);
  const searchVersion = useRef(0);
  const semanticRequest = useRef<AbortController | null>(null);
  useEffect(() => {
    let cancelled = false; let opened: Repository | undefined;
    void LocalRepository.open().then(async repo => {
      opened = repo;
      const records = await repo.list();
      if (cancelled || refreshVersion.current > 0) { await repo.close(); return; }
      if (pendingItem.current && !records.some(item => item.id === pendingItem.current)) setSettings(true);
      setRepository(repo);
      setItems(records);
      setLoading(false);
    }).catch(error => { if (!cancelled) { setMessage(errorText(error)); setLoading(false); } });
    return () => { cancelled = true; if (opened) void opened.close(); };
  }, []);
  useEffect(() => {
    setSearchMode(undefined);
    if (!repository || !query.trim()) { setResults(undefined); return; }
    const version = ++searchVersion.current;
    const timer = setTimeout(() => { void repository.search(query).then(items => { if (version === searchVersion.current) setResults(items); }).catch(error => { if (version === searchVersion.current) setMessage(errorText(error)); }); }, 180);
    return () => { searchVersion.current++; clearTimeout(timer); semanticRequest.current?.abort(); };
  }, [repository, query, items]);
  async function findByMeaning() {
    if (!(repository instanceof RemoteRepository) || !query.trim()) return;
    const version = ++searchVersion.current;
    semanticRequest.current?.abort();
    const controller = new AbortController();
    semanticRequest.current = controller;
    setSearchMode("loading");
    try {
      const result = await repository.semanticSearch(query, controller.signal);
      if (version !== searchVersion.current) return;
      setResults(result.results);
      setSearchMode(result.hybrid ? "hybrid" : "keyword");
    } catch (error) {
      if (version === searchVersion.current) { setSearchMode(undefined); setMessage(errorText(error)); }
    }
  }
  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); document.getElementById("search")?.focus(); }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "n") { event.preventDefault(); setCapture(true); }
    };
    window.addEventListener("keydown", listener); return () => window.removeEventListener("keydown", listener);
  }, []);
  async function navigate(action: () => void) { if (await flush.current()) action(); }
  async function refresh() {
    if (!repository || !await flush.current()) return;
    const version = ++refreshVersion.current; setLoading(true); setMessage("");
    try { const next = await repository.list(); if (refreshVersion.current === version) setItems(next); }
    catch (error) { setMessage(errorText(error)); } finally { setLoading(false); }
  }
  async function switchRepository(next: Repository, nextMode: Mode) {
    if (!await flush.current()) { await next.close(); throw new Error("Save your draft before switching workspaces."); }
    const records = await next.list();
    const target = pendingItem.current === selected ? selected : undefined;
    pendingItem.current = undefined;
    const found = target && records.some(item => item.id === target);
    const notices: string[] = [];
    if (target && !found) notices.push("The linked item is unavailable in this workspace.");
    try { await repository?.close(); }
    catch { notices.push("The old server could not revoke this session. Its credential expires within eight hours."); }
    refreshVersion.current++;
    setRepository(next);
    setLoading(false);
    setItems(records);
    setMode(nextMode);
    setSelected(found ? target : undefined);
    setQuery("");
    setProject(undefined);
    setResults(undefined);
    setSettings(false);
    setMessage(notices.join(" "));
    localStorage.setItem("uptodo-started", "true");
    localStorage.setItem("uptodo-mode", nextMode);
  }
  function saved(item: CloudItem) { setItems(prior => [item, ...prior.filter(value => value.id !== item.id)].filter(value => !value.deleted)); }
  async function openWiki(value: string) {
    const item = items.find(item => title(item).toLocaleLowerCase() === value.toLocaleLowerCase());
    await navigate(() => { if (item) setSelected(item.id); else { setQuery(value); setSelected(undefined); } });
  }
  async function openAutomationItem(id: string) {
    const version = refreshVersion.current;
    try {
      const item = await repository?.get(id);
      if (version !== refreshVersion.current) return;
      if (!item || item.deleted) throw new Error("This capture is no longer available on the server.");
      await navigate(() => {
        if (version !== refreshVersion.current) return;
        saved(item); setSettings(false); setSelected(id); setProject(undefined); setSurface("Library"); setQuery("");
      });
    } catch (error) {
      if (version === refreshVersion.current) { setSettings(false); setMessage(errorText(error)); }
    }
  }
  // Remove any setup key from browser history before the form appears.
  useLayoutEffect(() => {
    history.replaceState(null, "", `${location.pathname}${location.search}${selected ? `#item/${selected}` : ""}`);
  }, [selected]);
  const current = items.find(item => item.id === selected);
  const matches: SearchResult[] = results ?? items;
  const filtered = matches.filter(item => {
    if (project && item.fields.project !== project && item.id !== project) return false;
    if (surface === "Archive") return item.fields.archived;
    if (item.fields.archived) return false;
    if (surface === "Inbox") return item.fields.inbox;
    if (surface === "Today") return item.kind === "task" && item.fields.status !== "done" && item.fields.status !== "later";
    if (surface === "Starred") return item.fields.starred;
    return !["relation", "card"].includes(item.kind);
  });
  if (!results) filtered.sort((a, b) => surface === "Today" ? (b.fields.priority ?? 0) - (a.fields.priority ?? 0) || (a.fields.due || Infinity) - (b.fields.due || Infinity) : b.version - a.version);
  return <div className={`workspace ${current ? "has-selection" : ""}`}>
    <aside className="sidebar">
      <a className="brand" href={location.hostname === "app.uptodo.ai" ? "https://uptodo.ai" : "/"}><span className="brand-mark"><Icon name="mark" /></span> uptodo<span className="beta">PREVIEW</span></a>
      <button className="capture-button" onClick={() => setCapture(true)}><Icon name="plus" /> Quick capture <kbd>⇧⌘N</kbd></button>
      <nav aria-label="Workspace">
        {routes.map(route => <button key={route.name} className={surface === route.name && !project ? "active" : ""} onClick={() => { void navigate(() => { setSurface(route.name); setProject(undefined); setSelected(undefined); }); }}><Icon name={route.icon} /> {route.name}<span className="count">{route.name === "Inbox" ? items.filter(item => item.fields.inbox && !item.fields.archived).length || "" : ""}</span></button>)}
      </nav>
      <div className="section-label">Spaces <button aria-label="New space" onClick={() => setCapture(true)}><Icon name="plus" /></button></div>
      <div className="spaces">{items.filter(item => item.kind === "project" && !item.fields.archived).map(item => <button className={project === item.id ? "active" : ""} key={item.id} onClick={() => { void navigate(() => { setProject(item.id); setSurface("Library"); setSelected(undefined); }); }}><Icon name="folder" />{title(item)}</button>)}{!items.some(item => item.kind === "project") && <p className="sidebar-hint">Group project notes and tasks in a space.</p>}</div>
      <div className="sidebar-bottom"><button onClick={() => { void navigate(() => setSettings(true)); }}><span className="status-dot" />{mode === "local" ? "On this browser" : mode === "cloud" ? "UpTodo Cloud" : "Your server"}<Icon name="settings" /></button><p>Data &amp; connections</p></div>
    </aside>
    <main className="collection-pane">
      <header className="collection-header"><div><span className="eyebrow">YOUR WORKSPACE</span><h1>{project ? title(items.find(item => item.id === project)!) : surface}</h1></div><button aria-label="Refresh library" title="Refresh" disabled={loading} onClick={() => { void refresh(); }}><Icon name="refresh" /></button></header>
      <label className="search"><Icon name="search" /><input id="search" aria-label="Search library" placeholder="Search notes, links, tasks…" maxLength={1000} value={query} onChange={event => setQuery(event.target.value)} /><kbd>⌘K</kbd></label>
      {repository?.capabilities.semanticSearch && query.trim() && <div className="collection-meta"><button type="button" disabled={searchMode === "loading"} onClick={() => { void findByMeaning(); }}>{searchMode === "loading" ? "Searching…" : "Search by meaning"}</button><span role="status">{searchMode === "hybrid" ? "Keyword and semantic results" : searchMode === "keyword" ? "Keyword results" : ""}</span></div>}
      <div className="collection-meta"><span>{query ? `Results for “${query}”` : surface === "Today" ? "Next & scheduled" : "All captures"}</span><span>{filtered.length}</span></div>
      {message && <div className="notice" role="alert">{message}<button onClick={() => { void refresh(); }}>Retry</button></div>}
      <div className="item-list" aria-label="Captures">
        {loading && !items.length ? <p className="empty-small">Opening your workspace…</p> : filtered.map(item => <button className={`item-card ${selected === item.id ? "selected" : ""}`} key={item.id} onClick={() => { void navigate(() => setSelected(item.id)); }}>
          <div className="item-kind"><Icon name={item.kind === "task" ? "check" : item.kind === "resource" ? "link" : item.kind === "project" ? "folder" : "note"} /><span>{item.kind === "resource" ? "Link" : item.kind === "project" ? "Space" : item.kind}</span>{item.fields.starred && <Icon name="star" />}</div>
          <strong>{title(item)}</strong><p>{item.snippet || snippet(item) || "No content"}</p>
          <div className="tags">{(item.fields.tags ?? []).slice(0, 3).map(tag => <span key={tag}>{tag}</span>)}{item.fields.due ? <span className="due">{new Date(item.fields.due * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</span> : null}</div>
        </button>)}
        {!loading && !filtered.length && <div className="empty-small"><Icon name={query ? "search" : "inbox"} /><h2>{query ? "No matching captures" : surface === "Today" ? "No upcoming tasks" : "No captures"}</h2><p>{query ? "Try a title, phrase or tag." : surface === "Today" ? "Create a task and set its status or schedule." : "Add a note, link, or task to this workspace."}</p>{!query && <button className="primary" onClick={() => setCapture(true)}>Create a capture</button>}</div>}
      </div>
      <footer className="list-footer"><Icon name={mode === "local" ? "device" : "cloud"} /><span>{mode === "local" ? "Saved in this browser" : "Selected server workspace"}</span></footer>
    </main>
    {current && repository ? <Detail key={`${mode}:${current.id}`} item={current} items={items} repository={repository} onSaved={saved} onPrivate={item => { saved(item); setSelected(undefined); setResults(undefined); setMessage("Cloud access stopped. Open UpTodo on a connected device to finish making this item private."); }} onWiki={value => { void openWiki(value); }} onOpen={id => { void navigate(() => setSelected(id)); }} onBack={() => { void navigate(() => setSelected(undefined)); }} flush={flush} /> : <section className="resting"><Icon name="note" /><h2>Select a capture</h2><p>Open an item from the list, or create a note, link, or task.</p><button onClick={() => setCapture(true)}><Icon name="plus" /> Create capture</button><kbd>⇧⌘N</kbd></section>}
    {settings && <Settings setupKey={typeof settings === "object" ? settings.setupKey : undefined} mode={mode} repository={repository} items={items} onClose={() => { setSettings(false); localStorage.setItem("uptodo-started", "true"); }} onSwitch={switchRepository} onRefresh={refresh} onOpenAutomationItem={id => { void openAutomationItem(id); }} />}
    {capture && repository && <Capture repository={repository} onClose={() => setCapture(false)} onSaved={item => { saved(item); setCapture(false); void navigate(() => setSelected(item.id)); }} />}
  </div>;
}

interface DetailProps { item: CloudItem; items: CloudItem[]; repository: Repository; onSaved(item: CloudItem): void; onPrivate(item: CloudItem): void; onWiki(title: string): void; onOpen(id: string): void; onBack(): void; flush: React.RefObject<() => Promise<boolean>> }
export function Detail({ item, items, repository, onSaved, onPrivate, onWiki, onOpen, onBack, flush }: DetailProps) {
  const [fields, setFields] = useState<Values>(item.fields), [status, setStatus] = useState("Saved"), [error, setError] = useState("");
  const [inspector, setInspector] = useState(matchMedia("(min-width: 1201px)").matches), [conflict, setConflict] = useState<CloudItem>();
  const [makingPrivate, setMakingPrivate] = useState(false);
  const privacyInFlight = useRef(false);
  const base = useRef(item), draft = useRef(fields), persisted = useRef(fields), queue = useRef(Promise.resolve(true));
  const handlers = useRef({ onSaved }); handlers.current = { onSaved };
  function change(patch: Values) {
    if (privacyInFlight.current || base.current.deleted) return;
    const next = { ...draft.current, ...patch }; draft.current = next; setFields(next); setStatus("Unsaved");
  }
  function draftCopy(fields: Values): Values {
    const title = Fields.shape.title.safeParse(`${fields.title || "Untitled"} (draft copy)`);
    return title.success ? { ...fields, title: title.data } : fields;
  }
  async function keepRevokedDraft(): Promise<boolean> {
    const snapshot = draft.current;
    try {
      const local = await LocalRepository.open();
      try {
        await local.put(crypto.randomUUID(), { kind: item.kind, fields: draftCopy(snapshot), expectedVersion: 0, deleted: false });
      } finally { await local.close(); }
      persisted.current = snapshot;
      setStatus("Saved on this browser");
      setError("This capture is no longer shared. Find your draft copy in On this browser.");
      return true;
    } catch (error) {
      setStatus("Not saved");
      setError(`Could not save the draft on this browser. ${errorText(error)}`);
      return false;
    }
  }
  async function save(): Promise<boolean> {
    queue.current = queue.current.then(async () => {
      const snapshot = draft.current; if (snapshot === persisted.current) return true;
      setStatus("Saving…");
      if (base.current.deleted) return keepRevokedDraft();
      try {
        const patch = changedFields(persisted.current, snapshot);
        if (!Object.keys(patch).length) { persisted.current = snapshot; setStatus("Saved"); return true; }
        const updated = await repository.put(item.id, { kind: item.kind, fields: patch, expectedVersion: base.current.version, deleted: false });
        const outstanding = changedFields(snapshot, draft.current);
        const pending = Object.keys(outstanding).length > 0;
        base.current = updated;
        persisted.current = updated.fields;
        draft.current = pending ? { ...updated.fields, ...outstanding } : updated.fields;
        setFields(draft.current);
        handlers.current.onSaved(updated); setStatus(pending ? "Unsaved" : "Saved"); setError(""); setConflict(undefined); return true;
      } catch (error) {
        if (error instanceof VersionConflict) {
          setConflict(error.current);
          if (error.current?.deleted && repository instanceof RemoteRepository) {
            base.current = error.current;
            return keepRevokedDraft();
          }
        }
        setError(errorText(error)); setStatus("Not saved"); return false;
      }
    });
    return queue.current;
  }
  const saveRef = useRef(save); saveRef.current = save;
  useEffect(() => { flush.current = async () => !privacyInFlight.current && await saveRef.current(); return () => { flush.current = async () => true; }; }, [flush]);
  useEffect(() => {
    if (makingPrivate) return;
    const timer = setTimeout(() => { if (!privacyInFlight.current) void saveRef.current(); }, 650);
    return () => clearTimeout(timer);
  }, [fields, makingPrivate]);
  useEffect(() => {
    if (item.version === base.current.version || draft.current !== persisted.current) return;
    base.current = item; draft.current = item.fields; persisted.current = item.fields; setFields(item.fields);
  }, [item]);
  useEffect(() => { const warning = (event: BeforeUnloadEvent) => { if (draft.current !== persisted.current) event.preventDefault(); }; window.addEventListener("beforeunload", warning); return () => window.removeEventListener("beforeunload", warning); }, []);
  async function copyDraft() {
    const sharedLink = repository.capabilities.sharedCommands && item.kind === "resource";
    const fields = draftCopy(draft.current);
    try { const copy = await repository.put(crypto.randomUUID(), { kind: sharedLink ? "note" : item.kind, fields: sharedLink ? { ...fields, url: undefined, sourceId: item.id } : fields, expectedVersion: 0, deleted: false }); onSaved(copy); if (conflict) loadLatest(); onOpen(copy.id); }
    catch (error) { setError(errorText(error)); }
  }
  function loadLatest() { if (!conflict) return; base.current = conflict; draft.current = conflict.fields; persisted.current = conflict.fields; setFields(conflict.fields); onSaved(conflict); setConflict(undefined); setError(""); setStatus("Saved"); }
  async function linkedTask() { if (!await save()) return; try { const task = await repository.put(crypto.randomUUID(), { kind: "task", fields: { title: `Follow up: ${fields.title || "Untitled"}`, sourceId: item.id, project: fields.project, status: "next", inbox: true }, expectedVersion: 0, deleted: false }); onSaved(task); onOpen(task.id); } catch (error) { setError(errorText(error)); } }
  const shared = repository instanceof RemoteRepository && repository.capabilities.sharedCommands;
  const editingLocked = makingPrivate || conflict?.deleted === true;
  async function makePrivate() {
    if (!(repository instanceof RemoteRepository) || privacyInFlight.current || conflict) return;
    privacyInFlight.current = true;
    setMakingPrivate(true);
    try {
      if (await save() && !base.current.deleted) onPrivate(await repository.makePrivate(base.current));
    } catch (error) {
      setError(errorText(error));
      if (error instanceof VersionConflict) setConflict(error.current);
    } finally {
      privacyInFlight.current = false;
      setMakingPrivate(false);
    }
  }
  return <section className={`detail-pane ${inspector ? "with-inspector" : ""}`}>
    <header className="detail-toolbar"><button aria-label="Back to captures" disabled={makingPrivate} onClick={onBack}><Icon name="back" /></button><span className="document-breadcrumb">{fields.title || "Untitled"}</span><span className="save-status" role="status">{status}</span><button aria-label={fields.starred ? "Unstar capture" : "Star capture"} disabled={makingPrivate} onClick={() => change({ starred: !fields.starred })}><Icon name="star" /></button><button aria-label="Toggle details" aria-pressed={inspector} onClick={() => setInspector(!inspector)}><Icon name="panel" /></button></header>
    {error && <div className="notice editor-error" role="alert" inert={makingPrivate}><p>{error}</p>{(!conflict?.deleted || status === "Not saved") && <button onClick={() => { void save(); }}>Retry save</button>}{conflict && !conflict.deleted && <button onClick={loadLatest}>Load latest</button>}{!conflict?.deleted && <button onClick={() => { void copyDraft(); }}>Save draft as copy</button>}</div>}
    <div className="document-pane"><div className="document-title"><span className="eyebrow">{item.kind === "resource" ? "SAVED LINK" : item.kind === "project" ? "SPACE" : item.kind.toUpperCase()}</span><input aria-label="Capture title" value={fields.title ?? ""} placeholder="Untitled" disabled={editingLocked} onChange={event => change({ title: event.target.value })} />{fields.url && <a href={fields.url} target="_blank" rel="noreferrer">{fields.url.replace(/^https?:\/\//, "").slice(0, 72)} <Icon name="external" /></a>}</div><Document body={fields.body ?? ""} readOnly={editingLocked} onChange={body => change({ body })} onWiki={onWiki} /></div>
    {inspector && <aside className="inspector" inert={editingLocked}><h2>Details</h2><dl><div><dt>Type</dt><dd className="pill">{item.kind}</dd></div><div><dt>Stored</dt><dd>{repository.capabilities.location === "device" ? "This browser" : "Your server workspace"}</dd></div></dl>
      <label>Source URL<input type="url" placeholder="Add a source URL" value={fields.url ?? ""} readOnly={!!shared && item.kind === "resource"} onChange={event => change({ url: event.target.value })} /></label>
      <label>Space<select value={fields.project ?? ""} onChange={event => change({ project: event.target.value })}><option value="">No space</option>{items.filter(value => value.kind === "project").map(value => <option key={value.id} value={value.id}>{title(value)}</option>)}</select></label>
      <label>Tags<input placeholder="design, ideas, reading" value={(fields.tags ?? []).join(", ")} onChange={event => change({ tags: event.target.value.split(",").map(tag => tag.trim()) })} /></label>
      <label>Category<input placeholder="Add a category" value={fields.category ?? ""} onChange={event => change({ category: event.target.value })} /></label>
      {item.kind === "task" && <><label>Next step<select value={fields.status ?? "next"} onChange={event => change({ status: Fields.shape.status.parse(event.target.value) })}><option value="next">Next</option><option value="scheduled">Scheduled</option><option value="later">Later</option><option value="done">Done</option></select></label><label>Priority<select value={fields.priority ?? 0} onChange={event => change({ priority: Number(event.target.value) })}><option value="0">None</option><option value="1">Low</option><option value="2">Medium</option><option value="3">High</option></select></label><label>Due date<input type="date" value={day(fields.due)} onChange={event => change({ due: dateValue(event.target.value) })} /></label><label>Estimate (minutes)<input type="number" min="0" max="10080" value={fields.estimate ?? 25} onChange={event => change({ estimate: Number(event.target.value) })} /></label><label>Scheduled start<input type="datetime-local" value={fields.scheduledStart ? new Date(fields.scheduledStart * 1000 - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ""} onChange={event => change({ scheduledStart: event.target.value ? new Date(event.target.value).getTime() / 1000 : 0, scheduledEnd: event.target.value ? new Date(event.target.value).getTime() / 1000 + (fields.estimate ?? 25) * 60 : 0, status: event.target.value ? "scheduled" : "next" })} /></label></>}
      <div className="inspector-section"><h3>Connections</h3>{related(items, { ...item, fields }).map(value => <button className="connection" key={value.id} onClick={() => onOpen(value.id)}><Icon name="link" />{title(value)}</button>)}<p>Link notes with [[a note title]].</p><button className="text-button" onClick={() => { void linkedTask(); }}><Icon name="plus" /> Create linked task</button></div>
      <div className="inspector-actions"><button onClick={() => change({ inbox: !fields.inbox })}>{fields.inbox ? "Move out of Inbox" : "Move to Inbox"}</button><button onClick={() => change({ archived: !fields.archived })}>{fields.archived ? "Restore to Library" : "Archive capture"}</button>{shared && <button disabled={makingPrivate || !!conflict} onClick={() => { void makePrivate(); }}>Make Private</button>}</div>
    </aside>}
  </section>;
}

function Capture({ repository, onSaved, onClose }: { repository: Repository; onSaved(item: CloudItem): void; onClose(): void }) {
  const [kind, setKind] = useState<z.infer<typeof Kind>>("note"), [name, setName] = useState(""), [body, setBody] = useState(""), [url, setURL] = useState("");
  const [error, setError] = useState(""), [working, setWorking] = useState(false);
  const pending = useRef<{ input: string; id: string } | undefined>(undefined);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (working) return;
    setWorking(true);
    const input = JSON.stringify([kind, name, body, url]);
    if (pending.current?.input !== input) pending.current = { input, id: crypto.randomUUID() };
    const requestId = pending.current.id;
    try {
      const item = kind === "resource"
        ? await repository.captureLink({ requestId, url: url.trim(), title: name.trim(), userNote: body })
        : await repository.put(requestId, { kind, fields: { title: name.trim() || "Untitled", body, inbox: true, ...(kind === "task" ? { status: "next" } : {}) }, expectedVersion: 0, deleted: false });
      onSaved(item);
    } catch (error) { setError(errorText(error)); }
    finally { setWorking(false); }
  }
  return <div className="scrim"><section className="modal capture-modal" role="dialog" aria-modal="true" aria-labelledby="capture-heading"><button className="close" aria-label="Close capture" onClick={onClose}><Icon name="close" /></button><span className="eyebrow">NEW ITEM</span><h2 id="capture-heading">Create capture</h2><form onSubmit={event => { void submit(event); }}><div className="segmented" aria-label="Capture type">{(["note", "resource", "task", "project"] as const).map(value => <button key={value} type="button" aria-pressed={kind === value} onClick={() => setKind(value)}>{value === "resource" ? "Link" : value === "project" ? "Space" : value}</button>)}</div><label>Title<input autoFocus placeholder="Enter a title" value={name} maxLength={1000} onChange={event => setName(event.target.value)} /></label>{kind === "resource" && <label>Link<input type="url" placeholder="https://…" required value={url} onChange={event => setURL(event.target.value)} /></label>}<label>Notes<textarea placeholder="Add notes…" value={body} onChange={event => setBody(event.target.value)} /></label>{error && <p role="alert" className="notice">{error}</p>}<footer><span>{repository.capabilities.location === "device" ? "Saved only in this browser" : "Saved to the connected server"}</span><button className="primary" disabled={working || (!name.trim() && !body.trim() && !url.trim())}>{working ? "Saving…" : "Save capture"}</button></footer></form></section></div>;
}

function Settings({ setupKey, mode, repository, items, onClose, onSwitch, onRefresh, onOpenAutomationItem }: { setupKey?: string; mode: Mode; repository?: Repository; items: CloudItem[]; onClose(): void; onSwitch(repository: Repository, mode: Mode): Promise<void>; onRefresh(): Promise<void>; onOpenAutomationItem(id: string): void }) {
  const [prefill, setPrefill] = useState(!!setupKey);
  const [choice, setChoice] = useState<Mode>(() => {
    if (setupKey) return "custom";
    const stored = z.enum(["local", "cloud", "custom"]).catch(mode).parse(localStorage.getItem("uptodo-mode") ?? mode);
    const target = linkedItem();
    if (stored === "local" && target && !items.some(item => item.id === target)) return managed ? "cloud" : "custom";
    return stored;
  });
  const [origin, setOrigin] = useState(() => {
    if (setupKey) return location.origin;
    const saved = localStorage.getItem("uptodo-server");
    return saved && saved !== hosted ? saved : managed ? "" : location.origin;
  });
  const [workspace, setWorkspace] = useState(setupKey ? "" : localStorage.getItem("uptodo-workspace") ?? "");
  const [message, setMessage] = useState(""), [busy, setBusy] = useState(false), [pendingImport, setPendingImport] = useState<{ content: string; count: number }>();
  const dialog = useRef<HTMLElement>(null);
  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      if (choice === "local") {
        if (mode === "local") { localStorage.setItem("uptodo-mode", "local"); onClose(); return; }
        await onSwitch(await LocalRepository.open(), choice);
        return;
      }
      const data = new FormData(event.currentTarget);
      const action = Access.parse(data.get("action"));
      const password = z.string().min(1).parse(data.get("password"));
      const account = action === "owner" ? undefined : {
        action, username: z.string().parse(data.get("username")),
        registrationKey: z.string().nullable().parse(data.get("registrationKey")) || undefined,
      };
      const server = choice === "cloud" ? hosted : origin;
      if (setupKey && account?.registrationKey === setupKey && (choice !== "custom" || server !== location.origin)) {
        throw new Error("Use this registration key only on the server that created it.");
      }
      const next = await RemoteRepository.connect(server, workspace, password, account);
      await onSwitch(next, choice);
      localStorage.setItem("uptodo-server", server);
      localStorage.setItem("uptodo-workspace", workspace);
    } catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  }
  function download() { const blob = new Blob([exportItems(items)], { type: "application/json" }); const url = URL.createObjectURL(blob); const link = document.createElement("a"); link.href = url; link.download = `uptodo-${new Date().toISOString().slice(0, 10)}.json`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
  async function inspectImport(file: File) { try { if (file.size > 100 * 1024 * 1024) throw new Error("Choose an export smaller than 100 MB."); const content = await file.text(); const preview = z.object({ format: z.literal("uptodo-items"), version: z.literal(1), items: z.array(CloudItem) }).parse(JSON.parse(content)); setPendingImport({ content, count: preview.items.filter(item => !item.deleted).length }); setMessage(""); } catch (error) { setMessage(errorText(error)); } }
  async function applyImport() { if (!pendingImport || !repository) return; setBusy(true); try { const count = await importItems(repository, pendingImport.content); setMessage(`Imported ${count} captures.`); setPendingImport(undefined); await onRefresh(); } catch (error) { setMessage(errorText(error)); } finally { setBusy(false); } }
  useEffect(() => { const prior = document.activeElement; dialog.current?.focus(); return () => { if (prior instanceof HTMLElement) prior.focus(); }; }, []);
  return <div className="scrim"><section ref={dialog} tabIndex={-1} className="modal settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-heading"><button className="close" aria-label="Close data settings" onClick={onClose}><Icon name="close" /></button><span className="eyebrow">WORKSPACE SETTINGS</span><h2 id="settings-heading">Data &amp; connections</h2><p className="modal-intro">Choose local storage, UpTodo Cloud, or your own server.</p><form onSubmit={event => { void connect(event); }}><div className="mode-options">{([{ id: "local", name: "Fully local", note: "Keep your library in this browser. No account needed.", icon: "device" }, { id: "cloud", name: "UpTodo Cloud", note: "Your selected workspace, available across devices and MCP.", icon: "cloud" }, { id: "custom", name: "Your own server", note: "Connect a server and database you control.", icon: "server" }] as const).map(option => <label className={choice === option.id ? "chosen" : ""} key={option.id}><input type="radio" name="mode" value={option.id} checked={choice === option.id} onChange={() => { setPrefill(false); setChoice(option.id); }} /><Icon name={option.icon} /><span><strong>{option.name}</strong><small>{option.note}</small></span><span className="radio-dot" /></label>)}</div>{choice !== "local" && <SignInFields key={choice} custom={choice === "custom"} server={choice === "cloud" ? hosted : origin}
      setupKey={prefill ? setupKey : undefined} changeServer={value => { setPrefill(false); setOrigin(value); }} workspace={workspace} changeWorkspace={setWorkspace} />}{choice === "local" && <p className="data-note">Local web data stays in this browser profile. Export a backup before clearing browser storage. The native apps keep their own local workspace on disk.</p>}<button className="primary wide" disabled={busy}>{busy ? "Connecting…" : choice === "local" ? "Use local library" : "Connect workspace"}</button></form><div className="transfer"><h3>Export & import</h3><p>Export notes, links, tasks and connections in an open JSON format.</p><div className="transfer-actions"><button onClick={download} disabled={!repository || busy}>Export library <Icon name="external" /></button><label className="file-button">Import export<input type="file" accept="application/json,.json" disabled={!repository || busy} onChange={event => { const file = event.target.files?.[0]; if (file) void inspectImport(file); event.target.value = ""; }} /></label></div>{pendingImport && <div className="notice"><p>Import {pendingImport.count} captures into <strong>{mode === "local" ? "this browser" : repository instanceof RemoteRepository ? repository.origin : "your server"}</strong>?{mode !== "local" ? " The server and its authorized MCP clients will be able to read this content." : ""}</p><button disabled={busy} onClick={() => { void applyImport(); }}>Import {pendingImport.count} captures</button><button onClick={() => setPendingImport(undefined)}>Cancel</button></div>}</div>{repository instanceof RemoteRepository && repository.capabilities.sharedCommands ? <Automation repository={repository} onOpen={onOpenAutomationItem} /> : null}{repository?.capabilities.remoteMCP && repository instanceof RemoteRepository && <div key={`${repository.origin}/${repository.workspace}`}><ProcessingSettings repository={repository} /><AssistantSettings repository={repository} items={items} /></div>}
    <nav className="help-links" aria-label="Help"><a href="/privacy" target="_blank" rel="noreferrer">Privacy policy</a><a href="/support" target="_blank" rel="noreferrer">Contact support</a></nav>
    {message && <p className="notice" role="status">{message}</p>}</section></div>;
}
