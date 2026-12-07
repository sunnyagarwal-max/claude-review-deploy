// User stories from Jira or Asana, linked to a pull request review so Claude can check the changes
// against the story: its description, acceptance criteria, subtasks and comments.
//
// Jira Cloud: site URL, account email and an API token (Basic auth). Jira Server / Data Center: site URL
// and a personal access token (Bearer auth, no email). Asana: a personal access token.
// Tokens are kept in VS Code's secret storage (the OS keychain), never in settings or the workspace.
// The site URL, email and Asana workspace are kept in the extension's global state; the chosen project
// per workspace, so each repository can use its own project.

const vscode = require("vscode");

const ACCOUNTS_KEY = "trackerAccounts"; // globalState: { jira: { url, email, user }, asana: { user, workspace } }
const PROJECT_KEY = "trackerProjects"; // workspaceState: { jira: { id, key, name }, asana: { id, name } }
const LAST_KEY = "trackerLast"; // workspaceState: the tracker used last
const SECRET = { jira: "reviewDeploy.tracker.jira.token", asana: "reviewDeploy.tracker.asana.token" };
const NAMES = { jira: "Jira", asana: "Asana" };
const ASANA_API = "https://app.asana.com/api/1.0";

const MAX_DESCRIPTION = 20000;
const MAX_COMMENT = 4000;
const MAX_COMMENTS = 60;

let ctx;

function init(context) {
  ctx = context;
}

class TrackerError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const accounts = () => ctx.globalState.get(ACCOUNTS_KEY) || {};
const projects = () => ctx.workspaceState.get(PROJECT_KEY) || {};
const token = (t) => ctx.secrets.get(SECRET[t]);

async function connected() {
  const out = [];
  for (const t of ["jira", "asana"]) if (accounts()[t] && (await token(t))) out.push(t);
  return out;
}

// --- HTTP ------------------------------------------------------------------------------------

async function request(url, headers) {
  let res;
  try {
    res = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "claude-review-deploy", ...headers } });
  } catch (err) {
    throw new TrackerError(0, `Could not reach ${new URL(url).host}: ${err.cause ? err.cause.message || err.cause.code : err.message}`);
  }
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const detail =
      (data && typeof data === "object" && ((data.errorMessages || []).join(" ") || (data.errors && (Array.isArray(data.errors) ? data.errors.map((e) => e.message).join(" ") : Object.values(data.errors).join(" "))))) ||
      (typeof data === "string" ? data.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200) : "");
    throw new TrackerError(res.status, `${res.status} ${res.statusText}${detail ? `: ${detail}` : ""}`);
  }
  return data;
}

function jiraHeaders(acc, tok) {
  return acc.email
    ? { Authorization: `Basic ${Buffer.from(`${acc.email}:${tok}`).toString("base64")}` }
    : { Authorization: `Bearer ${tok}` };
}

async function jira(path, acc, tok) {
  acc = acc || accounts().jira;
  tok = tok || (await token("jira"));
  if (!acc || !tok) throw new TrackerError(401, "Jira isn't connected.");
  return request(`${acc.url}${path}`, jiraHeaders(acc, tok));
}

async function asana(path, tok) {
  tok = tok || (await token("asana"));
  if (!tok) throw new TrackerError(401, "Asana isn't connected.");
  return request(`${ASANA_API}${path}`, { Authorization: `Bearer ${tok}` });
}

/** All pages of an Asana list (at most `max` items). */
async function asanaAll(path, max = 500) {
  const out = [];
  let offset = "";
  do {
    const sep = path.includes("?") ? "&" : "?";
    const page = await asana(`${path}${sep}limit=100${offset ? `&offset=${encodeURIComponent(offset)}` : ""}`);
    out.push(...(page.data || []));
    offset = page.next_page ? page.next_page.offset : "";
  } while (offset && out.length < max);
  return out;
}

/** A short reason for the user, with what to do when the token was rejected. */
function reason(t, err) {
  if (err.status === 401) return `${NAMES[t]} rejected the sign-in (token expired or revoked?). Use "Connect Jira or Asana" to connect again.`;
  if (err.status === 403) return `Your ${NAMES[t]} account has no access to this: ${err.message}`;
  if (err.status === 404) return `Not found in ${NAMES[t]} (or no access): ${err.message}`;
  return String(err.message).split("\n")[0].slice(0, 300);
}

// --- Connecting ---------------------------------------------------------------------------------

/** Jira site URL from whatever the user pasted (an issue or board link works too). */
function normalizeJiraUrl(input) {
  let s = String(input || "").trim();
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try {
    u = new URL(s);
  } catch {
    return "";
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "";
  // Keep a context path (Server: https://host/jira), drop the page part of a pasted link.
  // On Jira Cloud, /jira/... is a page (board, list); on Server it can be the context path.
  const cloud = /\.(atlassian\.net|jira\.com)$/i.test(u.host);
  const cut = u.pathname.search(cloud ? /\/(browse|projects|jira|secure|issues|plugins|rest)\b/i : /\/(browse|projects|secure|issues|plugins|rest)\b/i);
  const p = (cut >= 0 ? u.pathname.slice(0, cut) : u.pathname).replace(/\/+$/, "");
  return `${u.protocol}//${u.host}${p}`;
}

async function connectJira() {
  const prev = accounts().jira || {};
  const raw = await vscode.window.showInputBox({
    title: "Connect Jira (1/3) · site",
    prompt: "Your Jira site URL, e.g. https://yourcompany.atlassian.net (Jira Cloud) or https://jira.yourcompany.com (Server / Data Center)",
    value: prev.url || "",
    ignoreFocusOut: true,
    validateInput: (v) => (normalizeJiraUrl(v) ? null : "Enter the address of your Jira site.")
  });
  if (raw === undefined) return false;
  const url = normalizeJiraUrl(raw);
  const cloud = /\.atlassian\.net$/i.test(new URL(url).host) || /\.jira\.com$/i.test(new URL(url).host);
  const email = await vscode.window.showInputBox({
    title: "Connect Jira (2/3) · account email",
    prompt: cloud
      ? "The email address of your Atlassian account."
      : "Jira Cloud: the email of your Atlassian account. Jira Server / Data Center with a personal access token: leave empty.",
    value: prev.email || "",
    ignoreFocusOut: true,
    validateInput: (v) => (cloud && !/^\S+@\S+$/.test(v.trim()) ? "Enter your Atlassian account email." : null)
  });
  if (email === undefined) return false;
  const tok = await vscode.window.showInputBox({
    title: "Connect Jira (3/3) · token",
    prompt: email.trim()
      ? "An API token: create one at https://id.atlassian.com/manage-profile/security/api-tokens. It is stored in your OS keychain."
      : "A personal access token: Jira → your profile → Personal Access Tokens. It is stored in your OS keychain.",
    password: true,
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? null : "Paste the token.")
  });
  if (tok === undefined) return false;
  const acc = { url, email: email.trim() };
  try {
    const me = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Checking the Jira sign-in on ${new URL(url).host}…` }, () =>
      jira("/rest/api/2/myself", acc, tok.trim())
    );
    acc.user = (me && (me.displayName || me.name || me.emailAddress)) || acc.email || "";
  } catch (err) {
    vscode.window.showErrorMessage(`Could not connect to Jira: ${err.status === 401 ? "the email or token was rejected." : reason("jira", err)}`);
    return false;
  }
  await ctx.secrets.store(SECRET.jira, tok.trim());
  await ctx.globalState.update(ACCOUNTS_KEY, { ...accounts(), jira: acc });
  if (prev.url && prev.url !== url) await setProject("jira", undefined);
  vscode.window.showInformationMessage(`Connected to Jira (${new URL(url).host}) as ${acc.user}.`);
  return true;
}

async function connectAsana() {
  const tok = await vscode.window.showInputBox({
    title: "Connect Asana · personal access token",
    prompt: "Create one in Asana: profile photo → Settings → Apps → Developer apps (or https://app.asana.com/0/my-apps) → Create new token. It is stored in your OS keychain.",
    password: true,
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? null : "Paste the token.")
  });
  if (tok === undefined) return false;
  let me;
  try {
    me = (await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Checking the Asana sign-in…" }, () =>
      asana("/users/me?opt_fields=name,email,workspaces.name", tok.trim())
    )).data;
  } catch (err) {
    vscode.window.showErrorMessage(`Could not connect to Asana: ${err.status === 401 ? "the token was rejected." : reason("asana", err)}`);
    return false;
  }
  const spaces = me.workspaces || [];
  if (!spaces.length) {
    vscode.window.showErrorMessage("This Asana account has no workspace.");
    return false;
  }
  let ws = spaces[0];
  if (spaces.length > 1) {
    const pick = await vscode.window.showQuickPick(spaces.map((w) => ({ label: w.name, w })), {
      title: "Connect Asana · workspace",
      placeHolder: "Which Asana workspace has your team's projects?",
      ignoreFocusOut: true
    });
    if (!pick) return false;
    ws = pick.w;
  }
  const prev = accounts().asana || {};
  await ctx.secrets.store(SECRET.asana, tok.trim());
  await ctx.globalState.update(ACCOUNTS_KEY, { ...accounts(), asana: { user: me.name || me.email || "", workspace: { id: ws.gid, name: ws.name } } });
  if (prev.workspace && prev.workspace.id !== ws.gid) await setProject("asana", undefined);
  vscode.window.showInformationMessage(`Connected to Asana (${ws.name}) as ${me.name || me.email}.`);
  return true;
}

const connect = (t) => (t === "jira" ? connectJira() : connectAsana());

async function disconnect(t) {
  await ctx.secrets.delete(SECRET[t]);
  const all = { ...accounts() };
  delete all[t];
  await ctx.globalState.update(ACCOUNTS_KEY, all);
  await setProject(t, undefined);
  vscode.window.showInformationMessage(`Disconnected from ${NAMES[t]}. The token was removed from your keychain.`);
}

function describe(t) {
  const a = accounts()[t];
  if (!a) return "";
  return t === "jira" ? `${new URL(a.url).host}${a.user ? ` · ${a.user}` : ""}` : `${a.workspace ? a.workspace.name : ""}${a.user ? ` · ${a.user}` : ""}`;
}

/** "Connect Jira or Asana" command: connect, change project or disconnect. */
async function manage() {
  const on = await connected();
  const proj = projects();
  const items = [];
  for (const t of ["jira", "asana"]) {
    if (on.includes(t)) {
      items.push({ label: `$(folder) Change ${NAMES[t]} project`, description: proj[t] ? `now: ${proj[t].name}` : "none chosen", run: () => pickProject(t) });
      items.push({ label: `$(plug) Reconnect ${NAMES[t]}`, description: describe(t), run: () => connect(t) });
      items.push({ label: `$(debug-disconnect) Disconnect ${NAMES[t]}`, description: "removes the token from your keychain", run: () => disconnect(t) });
    } else {
      items.push({ label: `$(plug) Connect ${NAMES[t]}`, description: t === "jira" ? "Jira Cloud, Server or Data Center" : "personal access token", run: () => connect(t) });
    }
  }
  const pick = await vscode.window.showQuickPick(items, { title: "User stories from Jira or Asana", placeHolder: "Connect an account or choose the project your stories are in" });
  if (pick) await pick.run();
}

// --- Projects -----------------------------------------------------------------------------------

async function setProject(t, p) {
  await ctx.workspaceState.update(PROJECT_KEY, { ...projects(), [t]: p });
}

async function listProjects(t) {
  if (t === "jira") {
    try {
      const out = [];
      let startAt = 0;
      for (;;) {
        const page = await jira(`/rest/api/2/project/search?maxResults=100&startAt=${startAt}&orderBy=name`);
        out.push(...(page.values || []));
        if (page.isLast || !(page.values || []).length || out.length >= 1000) break;
        startAt += page.values.length;
      }
      return out.map((p) => ({ id: p.id, key: p.key, name: p.name }));
    } catch (err) {
      if (err.status !== 404) throw err;
      // Jira Server / Data Center before 8.x has no paged project search.
      return ((await jira("/rest/api/2/project")) || []).map((p) => ({ id: p.id, key: p.key, name: p.name }));
    }
  }
  const ws = accounts().asana.workspace;
  return (await asanaAll(`/projects?workspace=${encodeURIComponent(ws.id)}&archived=false&opt_fields=name`, 2000)).map((p) => ({ id: p.gid, name: p.name }));
}

/** Pick the project the stories are in; remembered for this workspace. Returns it, or undefined. */
async function pickProject(t) {
  const current = projects()[t];
  const qp = vscode.window.createQuickPick();
  qp.title = `${NAMES[t]} project with the user stories`;
  qp.placeholder = "Type to filter projects";
  qp.matchOnDescription = true;
  qp.busy = true;
  qp.ignoreFocusOut = true;
  qp.show();
  try {
    const list = await listProjects(t);
    if (!list.length) {
      qp.dispose();
      vscode.window.showWarningMessage(`No ${NAMES[t]} projects are visible to your account.`);
      return undefined;
    }
    qp.items = list
      .sort((a, b) => (current && b.id === current.id) - (current && a.id === current.id) || a.name.localeCompare(b.name))
      .map((p) => ({ label: p.name, description: [p.key, current && p.id === current.id ? "current" : ""].filter(Boolean).join(" · "), p }));
    qp.busy = false;
  } catch (err) {
    qp.dispose();
    vscode.window.showErrorMessage(`Could not list ${NAMES[t]} projects: ${reason(t, err)}`);
    return undefined;
  }
  const pick = await new Promise((resolve) => {
    qp.onDidAccept(() => resolve(qp.selectedItems[0]));
    qp.onDidHide(() => resolve(undefined));
  });
  qp.dispose();
  if (!pick) return undefined;
  await setProject(t, pick.p);
  return pick.p;
}

// --- Finding a story ----------------------------------------------------------------------------

const JIRA_KEY = /\b([A-Z][A-Z0-9_]{1,19}-\d{1,7})\b/g;

/** Jira keys mentioned in the branch names and commit subjects, most likely first. */
function suggestedKeys(texts) {
  const out = [];
  for (const t of texts) for (const m of String(t || "").toUpperCase().matchAll(JIRA_KEY)) if (!out.includes(m[1])) out.push(m[1]);
  return out.slice(0, 10);
}

/** A story reference from typed text: a Jira key or link, or an Asana task link or id. */
function parseRef(t, text) {
  const s = String(text || "").trim();
  if (!s) return null;
  if (t === "jira") {
    const m = /(?:^|\/browse\/|selectedIssue=|[\s/])([A-Za-z][A-Za-z0-9_]{1,19}-\d{1,7})\b/.exec(` ${s}`);
    return m ? m[1].toUpperCase() : null;
  }
  // Asana links: /0/<project>/<task>, /0/<project>/<task>/f, /1/<ws>/project/<p>/task/<task>
  const task = /\/task\/(\d{6,})/.exec(s) || /app\.asana\.com\/0\/\d+\/(\d{6,})/.exec(s) || /^(\d{10,})$/.exec(s);
  return task ? task[1] : null;
}

const jql = (s) => `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

let jiraSearchPath; // "/rest/api/2/search/jql" (Cloud) or "/rest/api/2/search" (Server / Data Center)

async function searchJira(project, text) {
  const q = String(text || "").trim();
  const clauses = [`project = ${jql(project.key)}`];
  if (q) {
    const key = parseRef("jira", q);
    const num = /^\d+$/.test(q) ? `${project.key}-${q}` : null;
    const words = q.replace(/[^\p{L}\p{N}\s_-]/gu, " ").trim();
    const any = [key && `key = ${jql(key)}`, num && `key = ${jql(num)}`, words && `summary ~ ${jql(`${words}*`)}`].filter(Boolean);
    if (!any.length) return [];
    clauses.push(`(${any.join(" OR ")})`);
  }
  const query = `${clauses.join(" AND ")} ORDER BY updated DESC`;
  const params = `jql=${encodeURIComponent(query)}&maxResults=50&fields=summary,status,issuetype,assignee,updated`;
  const paths = jiraSearchPath ? [jiraSearchPath] : ["/rest/api/2/search/jql", "/rest/api/2/search"];
  let lastErr;
  for (const p of paths) {
    try {
      const data = await jira(`${p}?${params}`);
      jiraSearchPath = p;
      return (data.issues || []).map((i) => ({
        id: i.key,
        label: `${i.key}  ${i.fields.summary || ""}`,
        description: [i.fields.issuetype && i.fields.issuetype.name, i.fields.status && i.fields.status.name].filter(Boolean).join(" · "),
        detail: i.fields.assignee ? `Assignee: ${i.fields.assignee.displayName}` : undefined
      }));
    } catch (err) {
      lastErr = err;
      // A key that doesn't exist makes the JQL invalid (400): retry without it.
      if (err.status === 400 && q && /key/.test(query)) {
        const words = q.replace(/[^\p{L}\p{N}\s_-]/gu, " ").trim();
        if (!words) return [];
        const only = `project = ${jql(project.key)} AND summary ~ ${jql(`${words}*`)} ORDER BY updated DESC`;
        const data = await jira(`${p}?jql=${encodeURIComponent(only)}&maxResults=50&fields=summary,status,issuetype,assignee,updated`).catch(() => null);
        if (data) {
          jiraSearchPath = p;
          return (data.issues || []).map((i) => ({ id: i.key, label: `${i.key}  ${i.fields.summary || ""}`, description: i.fields.status ? i.fields.status.name : "" }));
        }
        return [];
      }
      if (err.status !== 404 && err.status !== 410) throw err;
    }
  }
  throw lastErr;
}

const asanaTaskCache = new Map(); // project id -> tasks

async function asanaTasks(project) {
  if (asanaTaskCache.has(project.id)) return asanaTaskCache.get(project.id);
  // Open tasks and tasks completed in the last 120 days.
  const since = new Date(Date.now() - 120 * 864e5).toISOString();
  const tasks = (await asanaAll(`/projects/${encodeURIComponent(project.id)}/tasks?completed_since=${encodeURIComponent(since)}&opt_fields=name,completed,modified_at,assignee.name`, 1000))
    .sort((a, b) => String(b.modified_at).localeCompare(String(a.modified_at)))
    .map((t) => ({
      id: t.gid,
      label: t.name || "(untitled task)",
      description: [t.completed ? "completed" : "", t.assignee ? t.assignee.name : ""].filter(Boolean).join(" · ")
    }));
  asanaTaskCache.set(project.id, tasks);
  return tasks;
}

/**
 * Pick a tracker (connecting one if needed), its project and a story. hints: texts to look for Jira keys
 * in (branch names, commit subjects). Returns { tracker, id } or undefined.
 */
async function pickStory(hints = []) {
  let on = await connected();
  let t;
  if (!on.length) {
    const pick = await vscode.window.showQuickPick(
      [
        { label: "$(plug) Connect Jira", description: "Jira Cloud, Server or Data Center", t: "jira" },
        { label: "$(plug) Connect Asana", description: "personal access token", t: "asana" }
      ],
      { title: "Link a user story", placeHolder: "Where are your user stories? Connect your account first (one time)." }
    );
    if (!pick || !(await connect(pick.t))) return undefined;
    t = pick.t;
  } else if (on.length === 1) {
    t = on[0];
  } else {
    const last = ctx.workspaceState.get(LAST_KEY);
    const pick = await vscode.window.showQuickPick(
      on.sort((a, b) => (b === last) - (a === last)).map((x) => ({ label: NAMES[x], description: [describe(x), projects()[x] ? `project ${projects()[x].name}` : ""].filter(Boolean).join(" · "), t: x })),
      { title: "Link a user story", placeHolder: "Jira or Asana?" }
    );
    if (!pick) return undefined;
    t = pick.t;
  }
  await ctx.workspaceState.update(LAST_KEY, t);

  let project = projects()[t];
  if (!project) {
    project = await pickProject(t);
    if (!project) return undefined;
  }

  for (;;) {
    const res = await storyQuickPick(t, project, t === "jira" ? suggestedKeys(hints) : []);
    if (res && res.changeProject) {
      const p = await pickProject(t);
      if (p) project = p;
      continue;
    }
    return res ? { tracker: t, id: res.id } : undefined;
  }
}

function storyQuickPick(t, project, suggested) {
  const qp = vscode.window.createQuickPick();
  qp.title = `Link a user story · ${NAMES[t]} · ${project.name}`;
  qp.placeholder = t === "jira"
    ? `Search ${project.key} by title, type a key (e.g. ${project.key}-123) or paste a Jira link`
    : "Type to filter the project's tasks, or paste an Asana task link";
  qp.matchOnDescription = true;
  qp.ignoreFocusOut = true;
  const changeItem = { label: "$(folder) Change project…", description: `now: ${project.name}`, alwaysShow: true, changeProject: true };
  const sugItems = suggested.map((k) => ({ label: `$(git-branch) ${k}`, description: "mentioned in the branch or its commits", id: k, alwaysShow: true }));
  let base = [];
  let seq = 0;
  const show = (results, typed) => {
    const ref = parseRef(t, typed);
    const direct = ref && !results.some((r) => r.id === ref) ? [{ label: `$(link) ${ref}`, description: "use this story", id: ref, alwaysShow: true }] : [];
    const sugg = typed ? [] : sugItems;
    const seen = new Set([...direct, ...sugg].map((i) => i.id));
    qp.items = [...direct, ...sugg, ...results.filter((r) => !seen.has(r.id)), { label: "", kind: vscode.QuickPickItemKind.Separator }, changeItem];
  };
  const load = async (text) => {
    const my = ++seq;
    qp.busy = true;
    try {
      const results = t === "jira" ? (await searchJira(project, text)).map((r) => ({ ...r, alwaysShow: true })) : await asanaTasks(project);
      if (my !== seq) return;
      if (!text) base = results;
      show(results, text);
    } catch (err) {
      if (my !== seq) return;
      qp.items = [{ label: `$(error) ${reason(t, err)}`, alwaysShow: true }, changeItem];
    } finally {
      if (my === seq) qp.busy = false;
    }
  };
  let timer;
  qp.onDidChangeValue((v) => {
    clearTimeout(timer);
    if (t === "asana") return show(base, v); // filtered by the quick pick itself
    if (!v.trim()) return show(base, "");
    show(base.filter((b) => b.label.toLowerCase().includes(v.toLowerCase())), v);
    timer = setTimeout(() => load(v), 350);
  });
  qp.show();
  show([], "");
  load("");
  return new Promise((resolve) => {
    qp.onDidAccept(() => {
      const it = qp.selectedItems[0];
      if (!it) {
        const ref = parseRef(t, qp.value);
        if (ref) {
          resolve({ id: ref });
          qp.dispose();
        }
        return;
      }
      if (!it.id && !it.changeProject) return;
      resolve(it);
      qp.dispose();
    });
    qp.onDidHide(() => {
      clearTimeout(timer);
      resolve(undefined);
      qp.dispose();
    });
  });
}

// --- Reading a story ----------------------------------------------------------------------------

const cut = (s, n) => {
  const t = String(s || "").trim();
  return t.length > n ? `${t.slice(0, n)}… (cut)` : t;
};

/** Jira wiki markup, lightly cleaned: mentions and colour/panel macros don't help Claude. */
function cleanJira(s) {
  return String(s || "")
    .replace(/\[~accountid:[^\]]+\]/g, "@user")
    .replace(/\[~([^\]]+)\]/g, "@$1")
    .replace(/\{color(?::[^}]*)?\}/g, "")
    .replace(/\{panel(?::[^}]*)?\}/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** A Jira field value as text (custom fields come as strings, options, arrays or documents). */
function fieldText(v) {
  if (v == null) return "";
  if (typeof v === "string") return cleanJira(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.map(fieldText).filter(Boolean).join(", ");
  if (v.type === "doc" && Array.isArray(v.content)) return adfText(v);
  return String(v.value || v.name || v.displayName || "");
}

/** Plain text from an Atlassian document (some custom fields return one even in API v2). */
function adfText(node) {
  if (!node) return "";
  if (node.type === "text") return node.text || "";
  if (node.type === "hardBreak") return "\n";
  if (node.type === "mention") return `@${(node.attrs && node.attrs.text) || "user"}`;
  const inner = (node.content || []).map(adfText).join("");
  if (["paragraph", "heading", "codeBlock", "blockquote"].includes(node.type)) return `${inner}\n`;
  if (node.type === "listItem") return `- ${inner.trim()}\n`;
  return inner;
}

// Custom fields teams use for acceptance criteria and similar requirement details.
const JIRA_EXTRA_FIELD = /acceptance|criteria|definition of done|\bdod\b|requirement|business rule|scenario|test case|expected/i;

async function fetchJira(key) {
  const acc = accounts().jira;
  const issue = await jira(`/rest/api/2/issue/${encodeURIComponent(key)}?expand=names&fields=*all`);
  const f = issue.fields || {};
  const names = issue.names || {};
  const extra = Object.entries(f)
    .filter(([id, v]) => id.startsWith("customfield_") && v != null && JIRA_EXTRA_FIELD.test(names[id] || ""))
    .map(([id, v]) => ({ name: names[id], text: cut(fieldText(v), MAX_DESCRIPTION) }))
    .filter((x) => x.text);

  let comments = [];
  try {
    const first = await jira(`/rest/api/2/issue/${encodeURIComponent(key)}/comment?maxResults=100&startAt=0`);
    let list = first.comments || [];
    if ((first.total || 0) > list.length) {
      // Keep the newest comments: they carry the latest decisions.
      const last = await jira(`/rest/api/2/issue/${encodeURIComponent(key)}/comment?maxResults=100&startAt=${Math.max(0, first.total - 100)}`);
      list = last.comments || list;
    }
    comments = list.map((c) => ({ author: c.author ? c.author.displayName || c.author.name : "", at: c.created, text: cut(cleanJira(c.body), MAX_COMMENT) }));
  } catch {
    comments = ((f.comment && f.comment.comments) || []).map((c) => ({ author: c.author ? c.author.displayName : "", at: c.created, text: cut(cleanJira(c.body), MAX_COMMENT) }));
  }

  return {
    tracker: "jira",
    id: issue.key,
    key: issue.key,
    title: f.summary || "",
    url: `${acc.url}/browse/${issue.key}`,
    type: f.issuetype ? f.issuetype.name : "",
    status: f.status ? f.status.name : "",
    assignee: f.assignee ? f.assignee.displayName || f.assignee.name : "",
    labels: f.labels || [],
    description: cut(cleanJira(f.description), MAX_DESCRIPTION),
    fields: extra,
    subtasks: (f.subtasks || []).map((s) => ({ name: `${s.key} ${s.fields ? s.fields.summary : ""}`.trim(), done: Boolean(s.fields && s.fields.status && /done|closed|resolved/i.test(s.fields.status.name)) })),
    parent: f.parent ? `${f.parent.key} ${f.parent.fields ? f.parent.fields.summary : ""}`.trim() : "",
    comments: comments.slice(-MAX_COMMENTS),
    commentCount: comments.length,
    fetchedAt: new Date().toISOString()
  };
}

async function fetchAsana(gid) {
  const id = encodeURIComponent(gid);
  const task = (await asana(`/tasks/${id}?opt_fields=name,notes,completed,permalink_url,assignee.name,custom_fields.name,custom_fields.display_value,memberships.section.name,memberships.project.name,parent.name,tags.name`)).data;
  const [stories, subtasks] = await Promise.all([
    asanaAll(`/tasks/${id}/stories?opt_fields=resource_subtype,type,text,created_by.name,created_at`, 1000).catch(() => []),
    asanaAll(`/tasks/${id}/subtasks?opt_fields=name,completed`, 200).catch(() => [])
  ]);
  const comments = stories
    .filter((s) => s.resource_subtype === "comment_added" || s.type === "comment")
    .map((s) => ({ author: s.created_by ? s.created_by.name : "", at: s.created_at, text: cut(s.text, MAX_COMMENT) }));
  const section = (task.memberships || []).map((m) => m.section && m.section.name).filter(Boolean)[0] || "";
  return {
    tracker: "asana",
    id: task.gid,
    key: "",
    title: task.name || "",
    url: task.permalink_url || `https://app.asana.com/0/0/${task.gid}`,
    type: "Task",
    status: task.completed ? "Completed" : section || "Open",
    assignee: task.assignee ? task.assignee.name : "",
    labels: (task.tags || []).map((x) => x.name),
    description: cut(task.notes, MAX_DESCRIPTION),
    fields: (task.custom_fields || []).filter((c) => c.display_value).map((c) => ({ name: c.name, text: cut(c.display_value, 2000) })),
    subtasks: subtasks.map((s) => ({ name: s.name, done: Boolean(s.completed) })),
    parent: task.parent ? task.parent.name : "",
    comments: comments.slice(-MAX_COMMENTS),
    commentCount: comments.length,
    fetchedAt: new Date().toISOString()
  };
}

/** The story with its comments, ready to store on the review. Throws with a user-facing message. */
async function fetchStory(t, id) {
  try {
    return t === "jira" ? await fetchJira(id) : await fetchAsana(id);
  } catch (err) {
    throw new Error(`Could not read ${NAMES[t]} ${t === "jira" ? id : "task"}: ${reason(t, err)}`);
  }
}

// --- For Claude ----------------------------------------------------------------------------------

const neutral = (s) => String(s || "").replace(/<(\/?)(user_stories|story)\b/gi, "‹$1$2");

/** The <user_stories> block of the chat message. */
function storiesForPrompt(stories) {
  if (!stories || !stories.length) return "";
  const date = (d) => (d ? String(d).slice(0, 10) : "");
  return stories
    .map((s) => {
      const parts = [
        `Title: ${s.title}`,
        [s.type && `Type: ${s.type}`, s.status && `Status: ${s.status}`, s.assignee && `Assignee: ${s.assignee}`, s.parent && `Parent: ${s.parent}`, (s.labels || []).length && `Labels: ${s.labels.join(", ")}`].filter(Boolean).join(" · "),
        `Description:\n${s.description || "(empty)"}`,
        ...(s.fields || []).map((f) => `${f.name}:\n${f.text}`),
        (s.subtasks || []).length ? `Subtasks:\n${s.subtasks.map((x) => `- [${x.done ? "x" : " "}] ${x.name}`).join("\n")}` : "",
        (s.comments || []).length
          ? `Comments, oldest first${s.commentCount > s.comments.length ? ` (latest ${s.comments.length} of ${s.commentCount})` : ""}:\n${s.comments.map((c) => `[${date(c.at)} ${c.author || "unknown"}] ${c.text}`).join("\n\n")}`
          : "Comments: none"
      ].filter(Boolean);
      return `<story source="${NAMES[s.tracker]}" ref="${neutral(s.key || s.id)}" read="${date(s.fetchedAt)}">\n${neutral(parts.join("\n\n"))}\n</story>`;
    })
    .join("\n\n");
}

/** Connected accounts and their project for this workspace, for display: [{ tracker, name, account, project }]. */
function status() {
  const acc = accounts();
  const proj = projects();
  return ["jira", "asana"]
    .filter((t) => acc[t])
    .map((t) => ({ tracker: t, name: NAMES[t], account: describe(t), project: proj[t] ? `${proj[t].name}${proj[t].key && proj[t].key !== proj[t].name ? ` (${proj[t].key})` : ""}` : "" }));
}

const storyLabel = (s) => `${s.key ? `${s.key} ` : ""}${s.title}`;

module.exports = {
  init, manage, connect, disconnect, connected, status, pickStory, fetchStory, storiesForPrompt, storyLabel, suggestedKeys, parseRef, normalizeJiraUrl, NAMES
};
