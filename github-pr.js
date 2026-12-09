// Posting review comments on the GitHub pull request of a reviewed branch.
//
// Uses VS Code's built-in GitHub sign-in (no token to set up). Works with github.com and with GitHub
// Enterprise Server (host other than github.com: API at https://<host>/api/v3, sign-in through the
// "github-enterprise" provider, whose URL is set in VS Code's github-enterprise.uri setting).

const vscode = require("vscode");

/** { host, owner, repo } from a GitHub remote URL, or null when the remote isn't on GitHub. */
function parseRemote(url) {
  const u = String(url || "").trim();
  const m =
    /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(u) ||
    /^(?:[^@]+@)?([^:/]+):([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(u);
  if (!m) return null;
  const host = m[1].toLowerCase().replace(/^ssh\./, "");
  if (!/github/.test(host)) return null;
  return { host, owner: m[2], repo: m[3] };
}

const isDotCom = (host) => host === "github.com";
const apiBase = (host) => (isDotCom(host) ? "https://api.github.com" : `https://${host}/api/v3`);
const webBase = (host) => `https://${host}`;

/**
 * A GitHub sign-in session; asks the user to sign in when needed. Returns null when they decline.
 * With { silent: true } it never asks: null when the user isn't signed in already.
 */
async function session(host, { silent = false } = {}) {
  const provider = isDotCom(host) ? "github" : "github-enterprise";
  try {
    return await vscode.authentication.getSession(provider, ["repo"], silent ? { silent: true } : { createIfNone: true });
  } catch {
    return null;
  }
}

class GitHubError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function api(gh, token, method, path, body) {
  const res = await fetch(`${apiBase(gh.host)}${path}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "claude-review-deploy",
      ...(body ? { "Content-Type": "application/json" } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const msg = (data && data.message) || res.statusText;
    const detail = data && Array.isArray(data.errors) ? data.errors.map((e) => e.message || e.code || "").filter(Boolean).join("; ") : "";
    throw new GitHubError(res.status, `GitHub ${res.status}: ${msg}${detail ? ` (${detail})` : ""}`);
  }
  return data;
}

/** Pull requests from branch head into branch base (open first; then closed/merged ones). */
async function findPullRequests(gh, token, head, base) {
  const q = (state) => `/repos/${gh.owner}/${gh.repo}/pulls?state=${state}&per_page=20&head=${encodeURIComponent(`${gh.owner}:${head}`)}${base ? `&base=${encodeURIComponent(base)}` : ""}`;
  const open = await api(gh, token, "GET", q("open"));
  if (open.length) return open;
  return api(gh, token, "GET", q("all"));
}

/** The open pull requests from branch head into branch base, newest first. */
async function listOpenPullRequests(gh, token, head, base) {
  return (await api(gh, token, "GET", `/repos/${gh.owner}/${gh.repo}/pulls?state=open&sort=updated&direction=desc&per_page=30&head=${encodeURIComponent(`${gh.owner}:${head}`)}${base ? `&base=${encodeURIComponent(base)}` : ""}`)) || [];
}

async function getPullRequest(gh, token, number) {
  return api(gh, token, "GET", `/repos/${gh.owner}/${gh.repo}/pulls/${number}`);
}

/** A comment in the pull request's conversation. Returns its URL. */
async function postComment(gh, token, number, body) {
  return (await postCommentFull(gh, token, number, body)).url;
}

/** Same as postComment, also returning the comment's id (to update it later). */
async function postCommentFull(gh, token, number, body) {
  const out = await api(gh, token, "POST", `/repos/${gh.owner}/${gh.repo}/issues/${number}/comments`, { body: safeMarkdown(body) });
  return { url: out.html_url, id: out.id };
}

/** Replaces the text of a conversation comment posted earlier. Returns its URL. */
async function updateComment(gh, token, commentId, body) {
  const out = await api(gh, token, "PATCH", `/repos/${gh.owner}/${gh.repo}/issues/comments/${commentId}`, { body: safeMarkdown(body) });
  return out.html_url;
}

/**
 * Stops GitHub from turning Salesforce annotations and decorators (@AuraEnabled, @wire, @api,
 * @isTest…) into @mentions that notify GitHub users: a zero-width space goes after the "@", outside
 * code blocks and inline code (where GitHub doesn't link mentions). The text looks the same.
 */
function safeMarkdown(text) {
  return String(text || "")
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) => (i % 2 ? part : part.replace(/(^|[^\w`/])@(?=[A-Za-z_])/g, "$1@​")))
    .join("");
}

/**
 * A comment on a line of the pull request's diff ("Files changed"). Fails (422) when the line isn't
 * part of the diff or the commit isn't in the pull request. Returns its URL.
 */
async function postLineComment(gh, token, number, { body, commitId, path, line }) {
  const out = await api(gh, token, "POST", `/repos/${gh.owner}/${gh.repo}/pulls/${number}/comments`, {
    body: safeMarkdown(body), commit_id: commitId, path, line, side: "RIGHT"
  });
  return out.html_url;
}

/** "123", "#123" or a pull request URL -> 123. */
function parsePrNumber(text) {
  const m = /(?:\/pull\/|#|^)\s*(\d+)\s*\/?$/.exec(String(text || "").trim());
  return m ? Number(m[1]) : 0;
}

module.exports = {
  parseRemote, webBase, session, GitHubError, findPullRequests, listOpenPullRequests, getPullRequest,
  postComment, postCommentFull, updateComment, postLineComment, parsePrNumber, safeMarkdown
};
