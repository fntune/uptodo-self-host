import { useEffect, useState } from "react";
import { z } from "zod";
import { title, type CloudItem } from "@uptodo/protocol";
import type { AssistantConnection, Processing, RemoteRepository } from "./storage";

export const Access = z.enum(["login", "signup", "enroll", "owner"]);

export function SignInFields({ custom, server, changeServer, workspace, changeWorkspace, setupKey }: {
  custom: boolean;
  server: string;
  changeServer(value: string): void;
  workspace: string;
  changeWorkspace(value: string): void;
  setupKey?: string;
}) {
  const [action, setAction] = useState<z.infer<typeof Access>>(setupKey ? "signup" : "login");
  const creating = action === "signup";
  return <div className="connection-fields">
    {custom ? <label>Server address<input type="url" value={server} onChange={event => changeServer(event.target.value)} placeholder="https://your-server.example" required /></label>
      : <p>Server <code>{server}</code></p>}
    {custom && <a href="/hosting" target="_blank" rel="noreferrer">Set up Cloudflare or Vercel</a>}
    <label>Account access<select name="action" value={action} onChange={event => setAction(Access.parse(event.target.value))}>
      <option value="login">Sign in</option>
      <option value="signup">Create account</option>
      <option value="enroll">Add a new workspace to my account</option>
      {custom && <option value="owner">Use server password</option>}
    </select></label>
    {action !== "owner" && <label>Username<input name="username" autoComplete="username" autoCapitalize="none" pattern="[a-zA-Z0-9._\-]{3,64}" title="Use 3 to 64 letters, digits, periods, underscores or hyphens." required /></label>}
    <label>Workspace ID<input value={workspace} onChange={event => changeWorkspace(event.target.value)}
      pattern="[a-zA-Z0-9_\-]{1,128}" required /></label>
    <p>Use the workspace ID from the native app to open the same library.</p>
    {(creating || action === "enroll") && <>
      <button type="button" onClick={() => changeWorkspace(crypto.randomUUID())}>Generate a new workspace ID</button>
      <p>A new ID creates a web-only workspace. To use the Mac or iOS app, create the account there first and copy its workspace ID here.</p>
    </>}
    <label>{action === "owner" ? "Server password" : "Password"}
      <input key={`${server}:${action}`} name="password" type="password" autoComplete={creating ? "new-password" : "current-password"}
        minLength={action === "owner" ? 1 : 15} maxLength={512} required />
    </label>
    {creating && <>
      <p>Use 15 to 512 characters. Save your password. This service cannot reset it by email.</p>
      <label>Registration key (if required)<input name="registrationKey" key={server} type="password" autoComplete="off" maxLength={512}
        defaultValue={custom && server === location.origin ? setupKey : undefined} /></label>
    </>}
    <p>Sessions last up to eight hours. Reloading the page signs you out. Your local captures stay in this browser unless you import them.</p>
    <p>The server and authorized assistants can read shared content.</p>
  </div>;
}

export function AssistantSettings({ repository, items }: { repository: RemoteRepository; items: CloudItem[] }) {
  const [connections, setConnections] = useState<AssistantConnection[]>([]);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState("");
  useEffect(() => {
    let current = true;
    setBusy(true);
    setMessage("");
    repository.connections().then(list => { if (current) setConnections(list); },
      () => { if (current) setMessage("Could not load assistant connections. Check the server version and your session."); })
      .finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [repository, revision]);
  async function revoke(id: string) {
    setBusy(true);
    try {
      await repository.revokeConnection(id);
      setConnections(list => list.filter(connection => connection.id !== id));
      setMessage("Access revoked.");
    } catch {
      setMessage("Could not revoke access. Check your session and try again.");
    } finally { setBusy(false); }
  }
  const projects = items.filter(item => !item.deleted && item.kind === "project");
  return <div className="mcp-setting">
    <h3>Connect your assistant</h3>
    <p>Add this MCP URL to your assistant and approve the requested permissions.</p>
    <code>{repository.origin}/mcp</code>
    <p>Workspace ID <code>{repository.workspace}</code></p>
    {projects.length > 0 && <details><summary>Project IDs</summary>
      {projects.map(project => <p key={project.id}>{title(project)} <code>{project.id}</code></p>)}
    </details>}
    <button type="button" disabled={busy} onClick={() => setRevision(value => value + 1)}>Refresh connections</button>
    {!busy && !connections.length && !message && <p>No assistant has access.</p>}
    {connections.map(connection => <div key={connection.id}>
      <strong>{connection.clientName}</strong>
      <p>{connection.projectId ? <>Project <code>{connection.projectId}</code></> : "All shared items"} · {connection.scopes.join(", ")}</p>
      <p>Approved {connection.createdAt.toLocaleString()} · Expires {connection.expires.toLocaleString()}</p>
      <button type="button" disabled={busy} onClick={() => { void revoke(connection.id); }}>Revoke access</button>
    </div>)}
    {message && <p role="status">{message}</p>}
  </div>;
}

const monthlyCost = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 });

export function ProcessingSettings({ repository }: { repository: RemoteRepository }) {
  const [settings, setSettings] = useState<Processing>();
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState("");
  useEffect(() => {
    let current = true;
    repository.processing().then(result => {
      if (!current) return;
      setSettings(result);
      setEnabled(result?.aiEnabled === true);
    }, () => {
      if (current) setMessage("Could not load external AI settings. Check your session and reopen settings.");
    }).finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [repository]);

  async function save(providers: string[]) {
    setBusy(true);
    setMessage("");
    try {
      const result = await repository.setProcessing(enabled, providers);
      setSettings(result);
      setEnabled(result.aiEnabled);
      setMessage(result.aiEnabled ? "External AI processing is on." : "External AI processing is off.");
    } catch {
      setEnabled(settings?.aiEnabled === true);
      setMessage("Could not confirm the change. Reopen settings to check the current providers and permissions.");
    } finally { setBusy(false); }
  }

  return <section className="transfer processing" aria-label="External AI processing">
    <h3>External AI processing</h3>
    {!settings?.providers.length ? <p>{busy ? "Checking providers…" : "External AI processing is unavailable on this server."}</p> : <>
      <p>This setting applies to all shared items in workspace <code>{repository.workspace}</code> on <code>{repository.origin}</code>.</p>
      <p>For search, the server can send shared evidence and queries to the listed providers. They convert the text to numeric vectors called embeddings. For transcription, the server can send shared audio.</p>
      <p>Monthly maximum {monthlyCost.format(settings.monthlyLimitMicros / 1_000_000)} USD</p>
      <ul aria-label="Providers and models">{settings.providers.map(provider => <li key={provider}><code>{provider}</code></li>)}</ul>
      <label><input type="checkbox" checked={enabled} disabled={busy} onChange={event => {
        setEnabled(event.target.checked);
        setMessage("");
      }} /> Allow external AI processing for this workspace</label>
      <button className="primary" type="button" disabled={busy || settings.aiEnabled === enabled}
        onClick={() => { void save(settings.providers); }}>Save AI settings</button>
    </>}
    {message && <p role="status">{message}</p>}
  </section>;
}
