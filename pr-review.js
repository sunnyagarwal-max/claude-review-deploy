// Claude Review & Deploy — pull request review (reviewer side and developer side).
//
// Reviewer: "Review Pull Request with Claude" compares two branches (e.g. dev -> QA), Claude reviews
// only the changes on the developer's branch, and the reviewer curates the result:
// include/exclude findings, change severities, add notes and their own comments, pick a decision.
// Then "Send to Developer" saves the report (PDF/HTML/Markdown + .json) and opens an email, or
// copies it as Markdown for the pull request.
//
// Developer: "Open PR Review Report" opens the .json report in VS Code, with each item linked to
// its line and a checkbox to track what has been fixed.

const vscode = require("vscode");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { spawn } = require("child_process");
const core = require("./review-core");
const pr = require("./pr-core");
const github = require("./github-pr");
const tracker = require("./tracker");

const PR_SCHEME = "pr-review-git";
const STORE_KEY = "prReviews";
const DONE_KEY = "prReportDone";
const BRANCH_KEY = "prBranches";
const MAX_SAVED = 20;
const REPORT_FORMAT = "claude-review-deploy/pr-review";

const SEV_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };
const DECISIONS = {
  request_changes: ["✋ Changes requested", "bad"],
  approve_with_comments: ["✅ Approved with comments", "warn"],
  approve: ["✅ Approved", "ok"]
};
const FOLLOW_UP = { fixed: "✓ Fixed", not_fixed: "✗ Not fixed", not_in_diff: "? No longer in the changes" };

let H; // helpers from extension.js
let ctx;
const panels = new Map(); // review id -> { panel, state }
const reportPanels = new Map(); // report id -> panel
let lastActive;
let nextCommentId = 1;

/** helpers: { cfg, workspaceRoot, reviewSettings, handleError, writePdfFromHtml, esc, lineDiff, toLines, fenced } */
function register(context, helpers) {
  H = helpers;
  ctx = context;
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(PR_SCHEME, {
      provideTextDocumentContent: async (uri) => {
        const q = parseGitUri(uri);
        return q ? pr.showFile(q.repo, q.ref, q.file) : "";
      }
    }),
    vscode.commands.registerCommand("reviewDeploy.reviewPullRequest", () => startPrReview()),
    vscode.commands.registerCommand("reviewDeploy.showPrReviews", () => showSavedPrReviews()),
    vscode.commands.registerCommand("reviewDeploy.addPrComment", () => addCommentFromEditor()),
    vscode.commands.registerCommand("reviewDeploy.openPrReport", (uri) => openReportForDeveloper(uri)),
    vscode.commands.registerCommand("reviewDeploy.showPrDecisions", () => showDecisions())
  );
  setOpenContext();
  initDecisionStatus(context);
  initBranchStatus(context);
  tracker.init(context);
  context.subscriptions.push(vscode.commands.registerCommand("reviewDeploy.manageTrackers", () => tracker.manage()));
}

const esc = (s) => H.esc(s);
const sevOf = (f) => f.reviewSeverity || f.severity;
const where = (f) => `${f.file}${f.line > 0 ? `:${f.line}` : ""}`;
const short = (sha) => String(sha || "").slice(0, 8);

function setOpenContext() {
  vscode.commands.executeCommand("setContext", "reviewDeploy.prReviewOpen", panels.size > 0);
}

// --- Git documents (for diffs of the PR) ---------------------------------------

function gitUri(repo, ref, file) {
  return vscode.Uri.from({ scheme: PR_SCHEME, path: "/" + file, query: JSON.stringify({ repo, ref: ref || "", file }) });
}

function parseGitUri(uri) {
  try {
    return JSON.parse(uri.query);
  } catch {
    return undefined;
  }
}

/**
 * Show the PR's change to a file at the cited line: a diff (target branch on the left, source branch on the
 * right) for a changed file, the file itself for an added or deleted one (a diff against nothing would mark
 * every line as changed). Only the cited line is highlighted.
 */
async function openDiff(state, file, line, column = vscode.ViewColumn.One) {
  const entry = state.files.find((f) => f.path === file) || { path: file, oldPath: file, status: "modified" };
  const left = gitUri(state.repo, entry.status === "added" ? "" : state.mergeBase, entry.oldPath || file);
  const right = gitUri(state.repo, entry.status === "deleted" ? "" : state.headSha, file);
  const l = Math.max(0, (line || 1) - 1);
  const show = { viewColumn: column, selection: new vscode.Range(l, 0, l, 0), preview: true };
  if (entry.status === "added" || entry.status === "deleted") {
    const target = entry.status === "deleted" ? left : right;
    const doc = await vscode.workspace.openTextDocument(target);
    return revealLine(await vscode.window.showTextDocument(doc, show), l);
  }
  await vscode.commands.executeCommand("vscode.diff", left, right, `${path.basename(file)} (${state.base} ↔ ${state.head})`, show);
  const ed = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === right.toString());
  if (ed) revealLine(ed, l);
}

/**
 * Where to open code from a review panel: never in the panel's own editor group. Opening it there hides the
 * panel, and VS Code then loses the panel's scroll position (the reviewer lands back on the header).
 */
function codeColumnFor(panel) {
  return panel && panel.viewColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Beside : vscode.ViewColumn.One;
}

let lineMark;
let markedEditor;

/**
 * Select and highlight one line and keep it in view. The diff editor scrolls to the file's first change once
 * it has computed the diff, so the line is revealed again after that.
 */
function revealLine(editor, l) {
  if (!editor) return;
  const line = Math.min(Math.max(0, l), Math.max(0, editor.document.lineCount - 1));
  if (!lineMark) {
    lineMark = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: new vscode.ThemeColor("editor.rangeHighlightBackground"),
      borderColor: new vscode.ThemeColor("focusBorder"),
      borderStyle: "solid",
      borderWidth: "1px 0 1px 0",
      overviewRulerColor: new vscode.ThemeColor("focusBorder"),
      overviewRulerLane: vscode.OverviewRulerLane.Full
    });
    ctx.subscriptions.push(lineMark);
  }
  if (markedEditor && markedEditor !== editor) markedEditor.setDecorations(lineMark, []);
  markedEditor = editor;
  const range = editor.document.lineAt(line).range;
  const apply = () => {
    if (editor.document.isClosed) return;
    editor.selection = new vscode.Selection(range.start, range.start);
    editor.setDecorations(lineMark, [range]);
    editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
  };
  apply();
  for (const ms of [150, 400, 900]) setTimeout(() => markedEditor === editor && apply(), ms);
}

// --- Starting a review ----------------------------------------------------------

/** The last source/target branches picked in this workspace: { head, base, pr? }. */
function remembered() {
  return ctx.workspaceState.get(BRANCH_KEY) || {};
}

async function remember(value) {
  await ctx.workspaceState.update(BRANCH_KEY, value);
  updateBranchStatus();
}

/**
 * Picks a branch. `top` items (e.g. "last used source → target") are listed first; picking one
 * returns the item itself instead of a branch name.
 */
async function pickBranch(branches, title, placeHolder, preferred, guess, exclude, top = []) {
  const order = (b) => (b.name === preferred ? 0 : guess.test(b.name) ? 1 : 2);
  const items = branches
    .filter((b) => b.name !== exclude)
    .sort((a, b) => order(a) - order(b))
    .map((b) => ({
      label: `$(${b.remote ? "cloud" : "git-branch"}) ${b.name}`,
      description: [b.name === preferred ? "last used" : guess.test(b.name) ? "suggested" : "", b.when].filter(Boolean).join(" · "),
      detail: b.subject,
      name: b.name
    }));
  const all = top.length ? [...top, { label: "Branches", kind: vscode.QuickPickItemKind.Separator }, ...items] : items;
  // The default branch is typed in the input box (and selected), so Enter takes it; clear the text to see every branch.
  const def = items.find((i) => i.name === preferred && preferred !== exclude);
  const pick = await new Promise((resolve) => {
    const qp = vscode.window.createQuickPick();
    qp.title = title;
    qp.placeholder = placeHolder;
    qp.matchOnDetail = true;
    qp.ignoreFocusOut = true;
    qp.items = all;
    if (def) {
      qp.value = def.name;
      qp.activeItems = [def];
    }
    let done = false;
    qp.onDidAccept(() => {
      const sel = qp.selectedItems[0] || qp.activeItems[0];
      if (!sel) return;
      done = true;
      resolve(sel);
      qp.hide();
    });
    qp.onDidHide(() => {
      if (!done) resolve(undefined);
      qp.dispose();
    });
    qp.show();
  });
  if (!pick) return undefined;
  return pick.pair ? pick : pick.name;
}

// --- Source → target in the status bar ---------------------------------------------

let branchStatusItem;

/** Always-visible status bar item with the last source → target branches (or the configured defaults). */
function initBranchStatus(context) {
  branchStatusItem = vscode.window.createStatusBarItem("reviewDeploy.prBranches", vscode.StatusBarAlignment.Left, 49);
  branchStatusItem.name = "Pull Request Source → Target";
  branchStatusItem.command = "reviewDeploy.reviewPullRequest";
  context.subscriptions.push(
    branchStatusItem,
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("reviewDeploy.prTargetBranch") || e.affectsConfiguration("reviewDeploy.prSourceBranch")) updateBranchStatus();
    })
  );
  updateBranchStatus();
}

function updateBranchStatus() {
  if (!branchStatusItem) return;
  const c = H.cfg();
  const last = remembered();
  const head = last.head || c.get("prSourceBranch") || "";
  const base = last.base || c.get("prTargetBranch") || "";
  const prTag = last.pr && last.pr.number && last.head === head && last.base === base ? ` #${last.pr.number}` : "";
  branchStatusItem.text = head || base
    ? `$(git-pull-request) ${head || "?"} → ${base || "?"}${prTag}`
    : "$(git-pull-request) Review PR";
  const tip = new vscode.MarkdownString();
  if (head || base) {
    tip.appendMarkdown(`**Pull request review** ${last.head || last.base ? "(last selected)" : "(default from settings)"}\n\n`);
    tip.appendMarkdown(`- Source: \`${head || "not picked yet"}\`\n- Target: \`${base || "not picked yet"}\`\n`);
    if (prTag) tip.appendText(`\nGitHub pull request #${last.pr.number}${last.pr.title ? `: ${last.pr.title}` : ""}\n`);
  }
  tip.appendMarkdown("\n\nClick to review a pull request with Claude.");
  branchStatusItem.tooltip = tip;
  branchStatusItem.show();
}

// --- Which GitHub pull request ------------------------------------------------------

/**
 * The GitHub pull request(s) from head into base, looked up when the user is already signed in to
 * GitHub (never asks to sign in here). Only open pull requests are offered; when there's more than one,
 * asks which one this review is for.
 * Returns the pull request ({ host, owner, repo, number, url, title, state }), null (none / unknown)
 * or undefined (cancelled).
 */
async function pickGithubPr(repo, base, head) {
  let gh, token, list;
  try {
    const url = await pr.remoteUrl(repo, await pr.remoteFor(repo, head));
    gh = github.parseRemote(url);
    if (!gh) return null;
    const auth = await github.session(gh.host, { silent: true });
    if (!auth) return null;
    token = auth.accessToken;
    const h = await pr.shortBranch(repo, head);
    const b = await pr.shortBranch(repo, base);
    list = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Looking for GitHub pull requests ${h} → ${b}…` },
      () => github.listOpenPullRequests(gh, token, h, b)
    );
  } catch {
    return null; // GitHub not reachable: the pull request is asked for later, when something is posted on it
  }
  const toPr = (p) => ({ host: gh.host, owner: gh.owner, repo: gh.repo, number: p.number, url: p.html_url, title: p.title, state: p.state });
  if (!list.length) return null;
  if (list.length === 1) return toPr(list[0]);
  const last = remembered().pr;
  const items = list.map((p, i) => ({
    label: `$(git-pull-request) #${p.number} ${p.title}`,
    description: [
      p.user && p.user.login,
      `updated ${new Date(p.updated_at).toLocaleDateString()}`,
      last && last.number === p.number ? "last used" : i === 0 ? "most recently updated" : ""
    ].filter(Boolean).join(" · "),
    pr: toPr(p)
  }));
  items.push({ label: "$(circle-slash) None of these", description: "decide later, when something is posted on GitHub", none: true });
  const pick = await vscode.window.showQuickPick(items, {
    title: `${list.length} open pull requests from ${head} into ${base}. Which one is this review for?`,
    placeHolder: "Comments and the report are posted on the pull request you pick",
    matchOnDescription: true,
    ignoreFocusOut: true
  });
  if (!pick) return undefined;
  return pick.none ? null : pick.pr;
}

/**
 * Review a pull request. opts (for Re-review): { base, head, author, instructions, previous }.
 */
async function startPrReview(opts = {}) {
  const root = H.workspaceRoot();
  if (!root) return vscode.window.showErrorMessage("Open your Salesforce DX project folder first.");
  let repo;
  try {
    repo = await pr.repoRoot(root);
  } catch (err) {
    return vscode.window.showErrorMessage(
      String(err.message) === "GIT_NOT_FOUND"
        ? "Git was not found. Install Git and make sure it is on the PATH."
        : "This project is not a git repository, so there is no pull request to review."
    );
  }
  const c = H.cfg();

  if (c.get("prFetchBeforeReview")) {
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Fetching the latest branches…" },
        () => pr.fetchAll(repo)
      );
    } catch (err) {
      vscode.window.showWarningMessage(`Could not fetch from the remote, so local copies of the branches are used: ${String(err.message).split("\n")[0]}`);
    }
  }

  let { base, head } = opts;
  if (!base || !head) {
    let branches;
    try {
      branches = await pr.listBranches(repo);
    } catch (err) {
      return vscode.window.showErrorMessage(`Could not list branches: ${err.message}`);
    }
    if (branches.length < 2) return vscode.window.showErrorMessage("The repository needs at least two branches to compare.");
    const last = remembered();
    const names = new Set(branches.map((b) => b.name));
    const lastHead = last.head || c.get("prSourceBranch");
    const lastBase = last.base || c.get("prTargetBranch");
    // The last source → target pair (or the configured defaults) is offered first, so it's one click.
    const top = lastHead && lastBase && lastHead !== lastBase && names.has(lastHead) && names.has(lastBase)
      ? [{
          label: `$(history) ${lastHead} → ${lastBase}`,
          description: `${last.head ? "last selected" : "default"} source → target${last.pr && last.head === lastHead && last.base === lastBase ? ` · PR #${last.pr.number}` : ""}`,
          detail: "Review the same source and target branches again",
          pair: true, head: lastHead, base: lastBase
        }]
      : [];
    const first = await pickBranch(
      branches,
      "Pull request 1/2 · SOURCE branch: where the developer pushed the changes to review",
      "Pick the source branch, e.g. dev, origin/dev or feature/opportunity-sync (type to filter)",
      lastHead,
      /(^|\/)(dev|develop|development|feature\/.*)$/i,
      undefined,
      top
    );
    if (!first) return;
    if (first.pair) {
      head = first.head;
      base = first.base;
    } else {
      head = first;
      base = await pickBranch(
        branches,
        `Pull request 2/2 · TARGET branch: where ${head} will be merged`,
        "Pick the target branch, e.g. qa, origin/qa or uat (type to filter). Only changes not yet in it are reviewed.",
        lastBase,
        /(^|\/)(qa|uat|test|staging|release.*)$/i,
        head
      );
      if (!base) return;
    }
    const samePair = last.head === head && last.base === base;
    await remember({ base, head, pr: samePair ? last.pr : undefined });
  }

  // Several pull requests can go from the same source into the same target over time (or at once
  // from forks): ask which one this review is for. A re-review keeps the pull request it had.
  let githubPr = opts.previous && opts.previous.githubPr;
  if (!githubPr) {
    githubPr = await pickGithubPr(repo, base, head);
    if (githubPr === undefined) return;
    if (githubPr) await remember({ ...remembered(), base, head, pr: pick(githubPr, ["number", "url", "title"]) });
  }

  let info;
  try {
    info = await pr.prInfo(repo, base, head);
  } catch (err) {
    return vscode.window.showErrorMessage(`Could not compare ${head} with ${base}: ${err.message}`);
  }

  // One developer works on one branch, so every change in the pull request is reviewed.
  // (opts.author is only set when re-reviewing an older review that was limited to one developer.)
  const author = opts.author || null;

  let instructions = opts.instructions;
  if (instructions === undefined) {
    instructions = await vscode.window.showInputBox({
      title: `Claude PR review · ${head} → ${base}`,
      prompt: "Extra review instructions or the functional requirement for this pull request (optional) — press Enter to skip. You can also ask Claude about the requirement in the panel's chat afterwards.",
      placeHolder: "e.g. Requirement: users can bulk-close Cases from the list; focus on FLS and bulkification",
      ignoreFocusOut: true
    });
    if (instructions === undefined) return;
  }

  const rules = core.loadRules(root, { ...H.reviewSettings(), overrideRulesFile: "" }); // team rules: no personal overrides in PR reviews
  let changes;
  try {
    changes = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Reading the changes in ${head} → ${base}…` },
      () => pr.collectChanges(repo, info, {
        author: author && author.email,
        attribute: info.authors.length > 1,
        contextLines: Math.max(0, Number(c.get("prContextLines")) || 0),
        maxFiles: Number(c.get("maxFiles")) || 60,
        maxBytes: (Number(c.get("prMaxDiffKb")) || 400) * 1024
      })
    );
  } catch (err) {
    return H.handleError(err);
  }
  if (!changes.blocks.length) {
    return vscode.window.showInformationMessage(
      `No reviewable source changes in ${head} → ${base}${author ? ` by ${author.name}` : ""}.` +
        (changes.skipped.length ? ` ${changes.skipped.length} file(s) were skipped (binary or not source).` : "")
    );
  }

  // Re-review (from the panel) continues that review. A new review starts fresh: the same branches
  // (e.g. dev → qa) carry many unrelated pull requests over time, so an earlier review is only
  // linked when it touched the same files and the reviewer says it's the same pull request.
  let previous = opts.previous || null;
  if (!previous) {
    previous = await askLinkEarlier(repo, base, head, author, changes, githubPr);
    if (previous === undefined) return;
  }
  const id = previous ? previous.id : `${repo}|${base}|${head}|${author ? author.email : "*"}|${Date.now()}`;

  let review;
  try {
    review = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Claude is reviewing the changes in ${head} → ${base}${author ? ` by ${author.name}` : ""}…`,
        cancellable: true
      },
      async (progress, token) => {
        progress.report({ message: `${changes.blocks.length} changed file(s)${changes.usage.entries.length ? `, ${changes.usage.entries.length} method(s) checked for use` : ""}` });
        const message = pr.buildPrMessage({
          info, author, blocks: changes.blocks, files: changes.files, rules, instructions, usage: changes.usage.text,
          previous: previous ? reportItems(previous) : [],
          rejected: previous ? previous.findings.filter((f) => f.excluded) : []
        });
        return pr.runPrReview(message, rules, {
          ...H.reviewSettings(),
          onCancel: (fn) => token.onCancellationRequested(fn)
        });
      }
    );
  } catch (err) {
    return H.handleError(err);
  }
  if (!review) return;

  const state = buildState({ root, repo, info, author, changes, review, rules, instructions, previous, id, githubPr });
  if (state.stories.length) await refreshStories(state, { quiet: true });
  saveState(state);
  showPanel(state);
}

/**
 * The latest saved review of the same branches whose files overlap this pull request's changes, if
 * the reviewer says it's the same pull request. Returns the review, null (start fresh) or undefined (cancelled).
 */
async function askLinkEarlier(repo, base, head, author, changes, githubPr) {
  const samePr = (s) =>
    s.githubPr && s.githubPr.number === githubPr.number && s.githubPr.owner === githubPr.owner && s.githubPr.repo === githubPr.repo;
  const latest = (list) => list.sort((a, b) => String(b.s.reviewedAt).localeCompare(String(a.s.reviewedAt)))[0];
  const ofBranches = Object.values(allSaved())
    .filter((s) => s.repo === repo && s.base === base && s.head === head && (s.author ? s.author.email : "") === (author ? author.email : ""));

  // A GitHub pull request was picked: only earlier reviews of that same pull request are offered,
  // never reviews of other pull requests between the same branches.
  if (githubPr) {
    const earlier = latest(ofBranches.filter(samePr).map((s) => ({ s })));
    if (!earlier) return null;
    const s = earlier.s;
    const pick = await vscode.window.showQuickPick(
      [
        {
          label: "$(history) Continue the last review of this pull request",
          description: `round ${(s.round || 1) + 1} · recommended`,
          detail: `Also check whether the ${reportItems(s).length} item(s) from ${new Date(s.reviewedAt).toLocaleString()} (round ${s.round || 1}) were fixed.`
        },
        {
          label: "$(add) New review",
          description: "start over",
          detail: "Review the changes from scratch. The last review stays saved as it is.",
          fresh: true
        }
      ],
      {
        title: `Pull request #${githubPr.number} (${head} → ${base}) was reviewed before. Continue that review or start a new one?`,
        ignoreFocusOut: true
      }
    );
    if (!pick) return undefined;
    return pick.fresh ? null : s;
  }

  const paths = new Set(changes.files.map((f) => f.path));
  const earlier = latest(ofBranches
    .map((s) => ({ s, shared: (s.files || []).filter((f) => paths.has(f.path)).map((f) => f.path) }))
    .filter((x) => x.shared.length));
  if (!earlier) return null;
  const s = earlier.s;
  const names = earlier.shared.map((p) => path.basename(p));
  const pick = await vscode.window.showQuickPick(
    [
      {
        label: "$(add) New review",
        description: "recommended for a different pull request",
        detail: "Review only these changes. The earlier review stays saved as it is.",
        fresh: true
      },
      {
        label: "$(history) Continue the earlier review",
        description: `round ${(s.round || 1) + 1}`,
        detail: `Same pull request, updated: also check whether the ${reportItems(s).length} item(s) from ${new Date(s.reviewedAt).toLocaleString()} were fixed.`
      }
    ],
    {
      title: `${head} → ${base} was reviewed before and touched ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}. Is this the same pull request?`,
      ignoreFocusOut: true
    }
  );
  if (!pick) return undefined;
  return pick.fresh ? null : s;
}

function buildState({ root, repo, info, author, changes, review, rules, instructions, previous, id, githubPr }) {
  const rejectedKeys = new Set(previous ? previous.findings.filter((f) => f.excluded).map(core.findingKey) : []);
  const fileByPath = new Map(changes.files.map((f) => [f.path, f]));
  let n = 1;
  const findings = review.findings.map((f) => {
    const file = fileByPath.get(f.file);
    const changedBy = file && (file.addedBy[f.line] || nearestAuthor(file, f.line));
    // About unchanged code (not on or right next to a line this PR adds): the PR doesn't cause it, so it
    // starts left out of the report. The reviewer can still tick it.
    const unchangedCode = aboutUnchangedCode(file, f.line);
    return {
      ...f,
      id: n++,
      changedBy: changedBy ? authorName(info, changedBy) : author ? `${author.name} <${author.email}>` : "",
      onChangedLine: Boolean(file && file.addedLines.includes(f.line)),
      unchangedCode,
      excluded: rejectedKeys.has(core.findingKey(f)) || unchangedCode,
      note: ""
    };
  });
  const prevItems = previous ? reportItems(previous) : [];
  const followUp = (review.previousFindings || [])
    .filter((p) => prevItems[p.number - 1])
    .map((p) => ({ ...pick(prevItems[p.number - 1], ["severity", "file", "line", "title", "source"]), status: p.status, note: p.note }));
  // Items sent last time that are still not fixed stay in the review with all their details (and go to the
  // developer again), tagged "Not fixed". Claude doesn't repeat them in its new findings.
  const carried = (review.previousFindings || [])
    .filter((p) => p.status === "not_fixed" && prevItems[p.number - 1])
    .map((p) => {
      const it = prevItems[p.number - 1];
      const file = fileByPath.get(it.file);
      return {
        severity: it.severity,
        category: it.source === "reviewer" ? "reviewer" : it.category,
        file: it.file,
        line: it.line,
        title: it.title,
        description: it.description,
        recommendation: it.recommendation || "",
        fixStartLine: it.change ? it.change.startLine : 0,
        originalCode: it.change ? it.change.original : "",
        replacementCode: it.change ? it.change.replacement : "",
        suggestedCode: it.suggestedCode || "",
        ruleText: it.rule || "",
        id: n++,
        changedBy: it.changedBy || "",
        onChangedLine: Boolean(file && file.addedLines.includes(it.line)),
        excluded: false,
        note: it.reviewerNote || "",
        followUp: { status: "not_fixed", note: p.note || "", since: it.followUp ? it.followUp.since : previous.round || 1 }
      };
    });
  const carriedKeys = new Set(carried.map(core.findingKey));
  findings.splice(0, findings.length, ...carried, ...findings.filter((f) => !carriedKeys.has(core.findingKey(f))));
  const reviewedBy = core.currentUser(root);
  return {
    id, root, repo,
    base: info.base, head: info.head, baseSha: info.baseSha, headSha: info.headSha, mergeBase: info.mergeBase,
    author, authors: info.authors,
    // Who the report is for: the branch's developer (the author with the most commits).
    developer: author || info.authors[0] || null,
    commits: info.commits.map((c) => ({ sha: c.sha, name: c.name, email: c.email, date: c.date, subject: c.subject })),
    files: changes.files.map((f) => pick(f, ["path", "oldPath", "status", "additions", "deletions", "reviewed", "reason", "addedLines"])).map((f, i) => ({
      ...f,
      authorsCount: countBy(Object.values(changes.files[i].addedBy || {}))
    })),
    skipped: changes.skipped,
    verdict: review.verdict,
    summary: review.summary,
    findings,
    comments: [],
    followUp,
    // followUp lists only the summary; not-fixed items are full findings (see carried above).
    carriedFollowUp: true,
    decision: review.verdict,
    generalNote: "",
    reviewedBy,
    reviewedAt: new Date().toISOString(),
    model: H.cfg().get("model"),
    effort: H.cfg().get("effort"),
    rulesUsed: core.describeRules(rules),
    instructions: instructions || "",
    sent: [],
    // Methods the PR adds/removes and where they're used (for the panel and the chat).
    usage: (changes.usage.entries || []).map((e) => pick(e, ["file", "name", "kind", "owner", "line", "annotations", "removed", "count", "testOnly"])),
    usageText: changes.usage.text || "",
    chat: [],
    // User stories linked from Jira or Asana (with their comments), kept for the next review round.
    stories: previous ? previous.stories || [] : [],
    // The GitHub pull request picked for this review (comments and the report are posted on it).
    githubPr: githubPr || (previous && previous.githubPr) || undefined,
    round: previous ? (previous.round || 1) + 1 : 1
  };
}

const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
const countBy = (arr) => arr.reduce((m, k) => ((m[k] = (m[k] || 0) + 1), m), {});

/**
 * True when a finding cites a line of a changed file that is more than 2 lines from every line the pull
 * request adds: it's about unchanged context code. Not for file-level findings (line 0) or files with
 * only removed lines (findings about removals cite the nearest line).
 */
function aboutUnchangedCode(file, line) {
  const added = (file && file.addedLines) || [];
  if (!(line > 0) || !added.length) return false;
  return !added.some((n) => Math.abs(n - line) <= 2);
}

function nearestAuthor(file, line) {
  let best;
  for (const l of file.addedLines) if (Math.abs(l - line) <= 3 && (best === undefined || Math.abs(l - line) < Math.abs(best - line))) best = l;
  return best === undefined ? "" : file.addedBy[best] || "";
}

function authorName(info, email) {
  const a = (info.authors || []).find((x) => x.email === email);
  return a ? `${a.name} <${a.email}>` : email;
}

// --- Saved PR reviews -------------------------------------------------------------

function allSaved() {
  return ctx.workspaceState.get(STORE_KEY) || {};
}

function loadSaved(id) {
  return allSaved()[id];
}

const saveTimers = new Map();
function saveState(state) {
  clearTimeout(saveTimers.get(state.id));
  saveTimers.set(
    state.id,
    setTimeout(() => {
      saveTimers.delete(state.id);
      const all = { ...allSaved(), [state.id]: state };
      const keys = Object.keys(all).sort((a, b) => String(all[b].reviewedAt).localeCompare(String(all[a].reviewedAt)));
      for (const k of keys.slice(MAX_SAVED)) delete all[k];
      ctx.workspaceState.update(STORE_KEY, all);
    }, 250)
  );
}

async function showSavedPrReviews() {
  const root = H.workspaceRoot();
  const all = Object.values(allSaved())
    .filter((s) => !root || s.root === root)
    .sort((a, b) => String(b.reviewedAt).localeCompare(String(a.reviewedAt)));
  if (!all.length) {
    const go = await vscode.window.showInformationMessage("No pull request reviews saved yet.", "Review a Pull Request");
    if (go) startPrReview();
    return;
  }
  const choice = await vscode.window.showQuickPick(
    all.map((s) => ({
      label: `$(git-pull-request) ${s.head} → ${s.base}`,
      description: `${s.author ? s.author.name : "all developers"} · round ${s.round || 1}`,
      detail: `${new Date(s.reviewedAt).toLocaleString()} · ${DECISIONS[s.decision][0]} · ${reportItems(s).length} item(s) for the developer` +
        `${(s.sent || []).length ? ` · sent ${new Date(s.sent[s.sent.length - 1].at).toLocaleString()}` : " · not sent yet"}`,
      state: s
    })),
    { title: "Saved pull request reviews (no tokens used)" }
  );
  if (choice) showPanel(choice.state);
}

// --- What goes to the developer ---------------------------------------------------

/** Included Claude findings and the reviewer's own comments, most severe first. */
function reportItems(state) {
  const claude = state.findings
    .filter((f) => !f.excluded)
    .map((f) => ({
      id: `c${f.id}`,
      source: "claude",
      severity: sevOf(f),
      category: f.category,
      file: f.file,
      line: f.line,
      title: f.title,
      description: f.description,
      recommendation: f.recommendation,
      reviewerNote: f.note || "",
      changedBy: f.changedBy || "",
      change: f.fixStartLine > 0 && f.originalCode ? { startLine: f.fixStartLine, original: f.originalCode, replacement: f.replacementCode } : null,
      suggestedCode: f.suggestedCode || "",
      rule: f.ruleText || "",
      ...(f.followUp ? { followUp: f.followUp } : {})
    }));
  const mine = (state.comments || []).map((c) => ({
    id: `r${c.id}`,
    source: "reviewer",
    severity: c.severity,
    category: "reviewer",
    file: c.file,
    line: c.line,
    title: c.title,
    description: c.text,
    recommendation: "",
    reviewerNote: "",
    changedBy: c.changedBy || "",
    change: null,
    suggestedCode: "",
    rule: ""
  }));
  return [...claude, ...mine].sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity]);
}

function counts(items) {
  const out = { critical: 0, high: 0, medium: 0, low: 0 };
  items.forEach((i) => out[i.severity]++);
  return out;
}

/** People the report is for: authors of the items, else the selected developer, else everyone in the PR. */
function recipients(state, items) {
  const emails = new Set();
  const addFrom = (s) => {
    const m = /<([^>]+)>/.exec(s || "") || /^(\S+@\S+)$/.exec(s || "");
    if (m) emails.add(m[1]);
  };
  items.forEach((i) => addFrom(i.changedBy));
  const dev = state.developer || state.author;
  if (!emails.size && dev) emails.add(dev.email);
  if (!emails.size) (state.authors || []).forEach((a) => emails.add(a.email));
  return [...emails].filter((e) => e && !/noreply/i.test(e));
}

/** The report as plain data: what the JSON file holds and what every format is rendered from. */
function buildReport(state) {
  const items = reportItems(state);
  return {
    format: REPORT_FORMAT,
    version: 1,
    id: `${state.id}@${state.reviewedAt}`,
    repository: path.basename(state.repo),
    base: state.base,
    head: state.head,
    baseSha: state.baseSha,
    headSha: state.headSha,
    mergeBase: state.mergeBase,
    round: state.round || 1,
    developer: state.developer || state.author || null,
    authors: state.authors || [],
    reviewer: state.reviewedBy,
    reviewedAt: state.reviewedAt,
    model: state.model,
    effort: state.effort,
    rules: state.rulesUsed,
    instructions: state.instructions || "",
    decision: state.decision,
    generalNote: state.generalNote || "",
    summary: state.summary || "",
    counts: counts(items),
    items,
    excludedCount: state.findings.filter((f) => f.excluded).length,
    stories: (state.stories || []).map((x) => pick(x, ["tracker", "key", "id", "title", "url", "status"])),
    githubPr: state.githubPr ? pick(state.githubPr, ["number", "url", "title", "state"]) : undefined,
    // Chat summaries the reviewer added, with the questions each one covers.
    chatSummaries: (state.chatSummaries || []).filter((x) => String(x.text || "").trim()).map((x) => pick(x, ["title", "text", "questions"])),
    followUp: state.followUp || [],
    carriedFollowUp: Boolean(state.carriedFollowUp),
    files: state.files.map((f) => pick(f, ["path", "oldPath", "status", "additions", "deletions", "reviewed", "reason"])),
    skipped: state.skipped || [],
    commits: state.commits.map((c) => ({ sha: short(c.sha), author: c.name, date: c.date, subject: c.subject }))
  };
}

// --- Reviewer panel ------------------------------------------------------------------

function showPanel(state) {
  const open = panels.get(state.id);
  if (open) {
    if (open.state === state) return open.panel.reveal(undefined, false);
    open.panel.dispose();
  }
  const panel = vscode.window.createWebviewPanel(
    "reviewDeployPr",
    `PR Review: ${state.head} → ${state.base}`,
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true }
  );
  for (const c of state.comments || []) nextCommentId = Math.max(nextCommentId, c.id + 1);
  const render = (view) => (panel.webview.html = renderReviewPanel(panel.webview, state, view));
  panels.set(state.id, { panel, state, render });
  lastActive = state;
  setOpenContext();
  render();
  panel.onDidChangeViewState((e) => {
    if (e.webviewPanel.active) lastActive = state;
    if (e.webviewPanel.visible) panel.webview.postMessage({ type: "shown" });
  });
  panel.onDidDispose(() => {
    stopChat(state);
    chatBlocks.delete(state.id);
    if (panels.get(state.id) && panels.get(state.id).panel === panel) panels.delete(state.id);
    if (lastActive === state) lastActive = [...panels.values()].map((p) => p.state)[0];
    setOpenContext();
  });

  panel.webview.onDidReceiveMessage(async (msg) => {
    const f = msg.id !== undefined ? state.findings.find((x) => x.id === Number(msg.id)) : undefined;
    switch (msg.type) {
      case "open":
        return openDiff(state, msg.file, Number(msg.line), codeColumnFor(panel));
      case "include":
        if (f) f.excluded = !msg.value;
        break;
      case "severity":
        if (f) f.reviewSeverity = msg.value === f.severity ? undefined : msg.value;
        break;
      case "note":
        if (f) f.note = String(msg.value || "");
        saveState(state);
        return; // typing: no re-render
      case "decision":
        if (DECISIONS[msg.value]) state.decision = msg.value;
        break;
      case "generalNote":
        state.generalNote = String(msg.value || "");
        saveState(state);
        return;
      case "addComment": {
        const file = state.files.find((x) => x.path === msg.file);
        const line = Math.max(0, Number(msg.line) || 0);
        if (!String(msg.text || "").trim()) return;
        state.comments.push(newComment(state, file ? file.path : String(msg.file || ""), line, msg.severity, msg.title, msg.text));
        break;
      }
      case "deleteComment":
        state.comments = state.comments.filter((c) => c.id !== Number(msg.id));
        // A deleted chat-summary comment leaves the report; ask again in the chat.
        for (const m of state.chat || []) {
          if (m.posted && m.posted.commentId === Number(msg.id) && m.postSummary === "posted") {
            m.postSummary = "ask";
            m.posted = { ...m.posted, removed: true };
          }
        }
        break;
      case "send":
        return sendToDeveloper(state);
      case "record":
        return recordDecisionFor(state);
      case "postReport":
        // Posting the report sends it to the developer: record the decision, as Send to Developer does.
        await recordDecisionFor(state, { auto: true });
        return postReportToPullRequest(state);
      case "chatSend":
        return sendChat(state, msg.text);
      case "chatStop":
        return stopChat(state);
      case "linkStory":
        return linkStory(state);
      case "unlinkStory":
        state.stories = (state.stories || []).filter((x, i) => i !== Number(msg.idx));
        break;
      case "refreshStory":
        await refreshStories(state, { only: Number(msg.idx) });
        break;
      case "checkAllStories":
        if ((state.stories || []).length < 2 || chatJobs.has(state.id)) return;
        newChat(state);
        return sendChat(state, checkAllStoriesQuestion(state.stories));
      case "checkStory": {
        const st = (state.stories || [])[Number(msg.idx)];
        if (!st || chatJobs.has(state.id)) return;
        newChat(state);
        return sendChat(state, checkStoryQuestion(st));
      }
      case "manageTrackers":
        await tracker.manage();
        break;
      case "chatClear":
        if (!newChat(state)) return;
        break;
      case "chatAddPoint":
        if (!addChatPoint(state, Number(msg.msg), Number(msg.idx))) return;
        break;
      case "chatSummaryAdd":
        return addChatSummary(state);
      case "chatSummaryEdit": {
        const cs = (state.chatSummaries || []).find((x) => x.id === Number(msg.id));
        if (!cs) return;
        if (msg.field === "title") cs.title = String(msg.value || "");
        else cs.text = String(msg.value || "");
        saveState(state);
        return; // typing: no re-render
      }
      case "chatSummaryRemove":
        state.chatSummaries = (state.chatSummaries || []).filter((x) => x.id !== Number(msg.id));
        break;
      case "postToPr": {
        const cm = state.comments.find((x) => x.id === Number(msg.id));
        if (!cm || cm.github) return;
        await postToPullRequest(state, cm);
        return render({ scrollY: msg.scrollY });
      }
      case "openUrl":
        if (/^https:\/\//.test(String(msg.url || ""))) vscode.env.openExternal(vscode.Uri.parse(String(msg.url)));
        return;
      case "chatPostSummary":
        return postChatSummary(state, Number(msg.msg));
      case "chatSkipSummary": {
        const m = (state.chat || []).find((x) => x.id === Number(msg.msg));
        if (!m || m.postSummary !== "ask") return;
        m.postSummary = "skipped";
        saveState(state);
        return postChat(state);
      }
      case "download":
        return saveReport(state);
      case "rereview":
        return startPrReview({
          base: state.base, head: state.head, author: state.author, instructions: state.instructions, previous: state
        });
      case "close":
        return panel.dispose();
      default:
        return;
    }
    saveState(state);
    render({ scrollY: msg.scrollY });
  });
}

function newComment(state, file, line, severity, title, text) {
  const entry = state.files.find((x) => x.path === file);
  const email = entry && entry.authorsCount && Object.keys(entry.authorsCount).sort((a, b) => entry.authorsCount[b] - entry.authorsCount[a])[0];
  const body = String(text || "").trim();
  return {
    id: nextCommentId++,
    file,
    line,
    severity: SEV_ORDER[severity] !== undefined ? severity : "medium",
    title: String(title || "").trim() || body.split(/\r?\n/)[0].slice(0, 90),
    text: body,
    changedBy: email ? authorName(state, email) : state.author ? `${state.author.name} <${state.author.email}>` : "",
    by: state.reviewedBy,
    at: new Date().toISOString()
  };
}

/** Right-click in the editor (or the PR diff): add a reviewer comment on this line to the open PR review. */
async function addCommentFromEditor() {
  const ed = vscode.window.activeTextEditor;
  const open = [...panels.values()].map((p) => p.state);
  if (!open.length) return vscode.window.showInformationMessage("Open a pull request review first (Review & Deploy: Review Pull Request with Claude).");
  if (!ed) return;
  let state = lastActive && panels.has(lastActive.id) ? lastActive : open[0];
  if (open.length > 1) {
    const choice = await vscode.window.showQuickPick(
      open.map((s) => ({ label: `${s.head} → ${s.base}`, description: s.author ? s.author.name : "all developers", s })),
      { title: "Add the comment to which pull request review?" }
    );
    if (!choice) return;
    state = choice.s;
  }
  let file;
  const uri = ed.document.uri;
  if (uri.scheme === PR_SCHEME) file = (parseGitUri(uri) || {}).file;
  else if (uri.scheme === "file") {
    const rel = path.relative(state.repo, uri.fsPath);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) file = rel.split(path.sep).join("/");
  }
  if (!file) return vscode.window.showWarningMessage("This file isn't part of the repository being reviewed.");
  const line = ed.selection.active.line + 1;
  const sev = await vscode.window.showQuickPick(
    ["high", "medium", "low", "critical"].map((s) => ({ label: s, description: s === "medium" ? "should fix before merging" : "" })),
    { title: `Comment on ${file}:${line} — severity` }
  );
  if (!sev) return;
  const selected = ed.document.getText(ed.selection).trim();
  const text = await vscode.window.showInputBox({
    title: `Comment on ${file}:${line}`,
    prompt: "What should the developer change?",
    placeHolder: selected ? `About: ${selected.split(/\r?\n/)[0].slice(0, 60)}` : "e.g. Move this query out of the loop",
    ignoreFocusOut: true
  });
  if (!text || !text.trim()) return;
  state.comments.push(newComment(state, file, line, sev.label, "", text));
  saveState(state);
  if (panels.has(state.id)) panels.get(state.id).render();
  vscode.window.setStatusBarMessage(`$(comment) Comment added to the PR review of ${state.head} → ${state.base}`, 4000);
}

// --- Chat with Claude about the pull request -----------------------------------------------
//
// The reviewer asks questions (e.g. pastes a requirement and asks whether the PR implements it).
// Claude sees only the pull request's changes (the same diff hunks as the review), not the rest of
// the project. Review points Claude suggests can be added to the developer's report as comments.

const chatJobs = new Map(); // review id -> { cancel, status }
const chatBlocks = new Map(); // review id -> diff hunks for the chat (rebuilt from git once per session)
let nextChatId = 1;

function postChat(state) {
  const open = panels.get(state.id);
  if (!open) return;
  const job = chatJobs.get(state.id);
  open.panel.webview.postMessage({ type: "chat", html: chatLogHtml(state), busy: Boolean(job) });
}

async function sendChat(state, text) {
  const question = String(text || "").trim();
  if (!question || chatJobs.has(state.id)) return;
  state.chat = state.chat || [];
  for (const m of state.chat) nextChatId = Math.max(nextChatId, (m.id || 0) + 1);
  const history = state.chat.slice();
  state.chat.push({ id: nextChatId++, role: "user", text: question, by: core.currentUser(state.root), at: new Date().toISOString() });
  const job = { cancel: null, cancelled: false, status: "Reading the pull request changes…" };
  chatJobs.set(state.id, job);
  saveState(state);
  postChat(state);
  const reply = { id: nextChatId++, role: "assistant", at: "" };
  try {
    if (!chatBlocks.has(state.id)) {
      const c = H.cfg();
      chatBlocks.set(state.id, await pr.chatChanges(state.repo, state, {
        contextLines: Math.max(0, Number(c.get("prContextLines")) || 0),
        maxFiles: Number(c.get("maxFiles")) || 60,
        maxBytes: (Number(c.get("prMaxDiffKb")) || 400) * 1024
      }));
    }
    if (job.cancelled) throw new core.CancelledError();
    job.status = "Claude is thinking…";
    postChat(state);
    const settings = H.chatSettings ? H.chatSettings() : H.reviewSettings();
    const out = await pr.runPrChat(pr.buildPrChatMessage(state, chatBlocks.get(state.id), history, question, tracker.storiesForPrompt(state.stories)), {
      ...settings,
      onCancel: (fn) => (job.cancel = fn)
    });
    reply.text = String(out.answer || "").trim() || "(no answer)";
    reply.points = (out.points || []).map((p) => ({ ...p, added: false }));
    reply.functionality = normalizeVerdict(out.functionality);
    // Claude thinks the change breaks the functionality: ask the reviewer whether to post the chat
    // summary as a comment on this change, so the developer sees it.
    if (reply.functionality.status === "breaks") reply.postSummary = "ask";
    reply.model = settings.model;
  } catch (err) {
    reply.error = err instanceof core.CancelledError
      ? "Stopped."
      : String(err.message) === "CLAUDE_NOT_FOUND"
        ? core.claudeNotFoundMessage()
        : `Claude couldn't answer: ${String(err.message).split("\n")[0].slice(0, 400)}`;
  } finally {
    reply.at = new Date().toISOString();
    state.chat.push(reply);
    chatJobs.delete(state.id);
    saveState(state);
    postChat(state);
  }
}

/**
 * Start the chat again: the earlier questions and answers are removed (review points and summaries
 * already added to the report stay there, as comments). Not while Claude is answering.
 */
function newChat(state) {
  if (chatJobs.has(state.id)) return false;
  state.chat = [];
  return true;
}

function stopChat(state) {
  const job = chatJobs.get(state.id);
  if (!job) return;
  job.cancelled = true;
  job.status = "Stopping…";
  if (job.cancel) job.cancel();
  postChat(state);
}

/** A review point Claude suggested in the chat becomes a reviewer comment in the report. */
function addChatPoint(state, msgId, idx) {
  const m = (state.chat || []).find((x) => x.id === msgId);
  const p = m && (m.points || [])[idx];
  if (!p || p.added) return false;
  state.comments.push(newComment(state, p.file || "", Math.max(0, Number(p.line) || 0), p.severity, p.title, `${p.text}\n\n(From the Claude chat)`));
  p.added = true;
  return true;
}

// --- Chat summaries in the report ---------------------------------------------------

const summaryJobs = new Set(); // review ids with a chat summary being written

/** The chat's question/answer pairs: one per answer, with the question just before it. */
function chatExchanges(state) {
  const out = [];
  let question = null;
  for (const m of state.chat || []) {
    if (m.role === "user") question = m;
    else if (!m.error && question) out.push({ id: m.id, question: question.text, answer: m.text || "", status: (m.functionality || {}).status || "not_assessed", at: m.at });
  }
  return out;
}

const VERDICT_TEXT = { works: "✅ Will work", breaks: "❌ Will break", unclear: "❓ Can't tell" };

/**
 * The reviewer picks which questions and answers of the chat go into the report; Claude writes one
 * summary of them, which goes into the developer's report (and the PR comment) as "Chat summary".
 */
async function addChatSummary(state) {
  if (summaryJobs.has(state.id) || chatJobs.has(state.id)) return;
  const list = chatExchanges(state);
  if (!list.length) return vscode.window.showInformationMessage("Ask Claude something in the chat first: the summary is made from its answers.");
  const picks = await vscode.window.showQuickPick(
    list.map((x, i) => ({
      label: `${i + 1}. ${cut(x.question.replace(/\s+/g, " "), 90)}`,
      description: [VERDICT_TEXT[x.status], new Date(x.at).toLocaleTimeString()].filter(Boolean).join(" · "),
      detail: cut(x.answer.replace(/\s+/g, " "), 160),
      picked: true,
      x
    })),
    {
      title: "Chat summary for the report: which questions and answers should it cover?",
      placeHolder: "Untick the ones to leave out, then press Enter",
      canPickMany: true,
      matchOnDetail: true,
      ignoreFocusOut: true
    }
  );
  if (!picks || !picks.length) return;
  const chosen = picks.map((p) => p.x);
  summaryJobs.add(state.id);
  postChat(state);
  let out;
  try {
    const settings = H.chatSettings ? H.chatSettings() : H.reviewSettings();
    out = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Claude is summarising ${chosen.length} chat answer(s) for the report…`, cancellable: true },
      (progress, token) => pr.summarizePrChat(
        state,
        chosen.map((x) => ({ question: x.question, answer: x.answer, verdict: VERDICT_TEXT[x.status] || "" })),
        { ...settings, onCancel: (fn) => token.onCancellationRequested(fn) }
      )
    );
  } catch (err) {
    if (!(err instanceof core.CancelledError)) H.handleError(err);
    return;
  } finally {
    summaryJobs.delete(state.id);
    postChat(state);
  }
  if (!out) return;
  state.chatSummaries = state.chatSummaries || [];
  const id = state.chatSummaries.reduce((n, x) => Math.max(n, x.id || 0), 0) + 1;
  state.chatSummaries.push({
    id,
    title: String(out.title || "").trim() || "Claude chat summary",
    text: String(out.summary || "").trim(),
    questions: chosen.map((x) => ({ text: cut(x.question.replace(/\s+/g, " "), 300), status: x.status })),
    by: core.currentUser(state.root),
    at: new Date().toISOString()
  });
  saveState(state);
  const open = panels.get(state.id);
  if (open) open.render({ anchor: `chat-summary-${id}` });
  vscode.window.showInformationMessage(`Chat summary added to the report (${chosen.length} question(s)). You can edit or remove it in the panel.`);
}

const VERDICTS = ["works", "breaks", "unclear", "not_assessed"];

function normalizeVerdict(v) {
  const status = v && VERDICTS.includes(v.status) ? v.status : "not_assessed";
  return {
    status,
    title: String((v && v.title) || "").trim(),
    summary: String((v && v.summary) || "").trim()
  };
}

/**
 * The reviewer answered "Yes" to "Do you want to post the chat summary as a comment on this change?":
 * the summary becomes a reviewer comment in the developer's report and is posted on the GitHub pull
 * request. When that isn't possible (remote not on GitHub, no sign-in), it's shared on the reviewed
 * commit instead (git note, like decisions), so the developer still sees it before the report is sent.
 */
async function postChatSummary(state, msgId) {
  const m = (state.chat || []).find((x) => x.id === msgId);
  if (!m || m.role !== "assistant" || m.error || m.postSummary === "posting" || m.postSummary === "posted") return;
  const v = m.functionality || normalizeVerdict(null); // answers from before verdicts existed
  const breaks = v.status === "breaks";
  const points = m.points || [];
  const worst = points.map((p) => p.severity).filter((s) => SEV_ORDER[s] !== undefined).sort((a, b) => SEV_ORDER[a] - SEV_ORDER[b])[0];
  const at = points.find((p) => p.file && state.files.some((f) => f.path === p.file));
  const question = [...state.chat].reverse().find((x) => x.role === "user" && x.id < m.id);
  const summary = v.summary || m.text || "";
  const title = v.title || (breaks ? "The changes break the functionality checked in the Claude chat" : question ? cut(question.text.split(/\r?\n/)[0], 80) : "Claude chat summary");
  const text = `${summary}\n\n(Summary of the Claude chat about this change${question ? `; question: “${cut(question.text.replace(/\s+/g, " "), 200)}”` : ""})`;
  // Severity in the report: the chat's worst review point; a broken feature is at least high, other summaries are informational (low).
  const severity = breaks ? (worst && SEV_ORDER[worst] < SEV_ORDER.high ? worst : "high") : worst || "low";

  const comment = newComment(state, at ? at.file : "", at ? Math.max(0, Number(at.line) || 0) : 0, severity, `${breaks ? "⚠️" : "💬"} ${title}`, text);
  comment.fromChat = m.id;
  state.comments.push(comment);
  m.postSummary = "posting";
  m.posted = { commentId: comment.id };
  saveState(state);
  if (panels.has(state.id)) panels.get(state.id).render();

  const gh = await postToPullRequest(state, comment, { quiet: true });
  if (gh.ok) {
    m.postSummary = "posted";
    m.posted = { commentId: comment.id, at: comment.github.at, github: { number: gh.number, url: gh.url } };
    saveState(state);
    if (panels.has(state.id)) panels.get(state.id).render();
    const open = await vscode.window.showInformationMessage(
      `Chat summary posted on pull request #${gh.number}${gh.inline ? ` (on ${comment.file}:${comment.line})` : ""} and added to the developer's report.`,
      "Open on GitHub"
    );
    if (open) vscode.env.openExternal(vscode.Uri.parse(gh.url));
    return;
  }

  // Not posted on GitHub: share it on the reviewed commit instead.
  const result = await shareCommentNote(state, comment);
  m.postSummary = "posted";
  m.posted = { commentId: comment.id, at: new Date().toISOString(), shared: result.shared, remote: result.remote, error: result.error || "", githubError: gh.reason };
  saveState(state);
  if (panels.has(state.id)) panels.get(state.id).render();
  refreshDecisionStatus(false);

  const why = gh.reason ? `Not posted on a GitHub pull request: ${gh.reason}. ` : "";
  const where = `${why}The chat summary was added to the developer's report`;
  if (result.shared) {
    vscode.window.showInformationMessage(`${where} and shared on ${state.head} through ${result.remote}: the developer sees it in the status bar and in "Show Pull Request Decisions".`);
  } else {
    vscode.window.showWarningMessage(`${where}. It reaches the developer with "Send to Developer"${result.error ? ` (sharing failed: ${result.error})` : ""}.`);
  }
}

/** Shares a comment on the reviewed commit as a git note (seen in the status bar and "Show Pull Request Decisions"). */
async function shareCommentNote(state, comment) {
  const share = H.cfg().get("prShareDecisions") !== false;
  const record = {
    type: "pr-comment",
    v: 1,
    base: state.base,
    head: state.head,
    headSha: state.headSha,
    reviewer: core.currentUser(state.root) || state.reviewedBy,
    at: new Date().toISOString(),
    round: state.round || 1,
    severity: comment.severity,
    file: comment.file,
    line: comment.line,
    title: comment.title,
    text: cut(comment.text, 6000)
  };
  try {
    const remote = share ? await pr.remoteFor(state.repo, state.head) : "";
    const r = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Sharing the comment on ${state.head} (${short(state.headSha)})${remote ? ` through ${remote}` : ""}…` },
      () => pr.recordDecision(state.repo, record, { share, remote })
    );
    return { shared: r.shared, remote: r.remote, error: r.error ? String(r.error).split("\n")[0] : !share ? "sharing is turned off (reviewDeploy.prShareDecisions)" : !remote ? "there's no git remote" : "" };
  } catch (err) {
    return { shared: false, remote: "", error: String(err.message).split("\n")[0] };
  }
}

// --- Comments on the GitHub pull request ---------------------------------------------------

const SEV_ICON = { critical: "🔴", high: "🟠", medium: "🟡", low: "⚪" };

/**
 * The GitHub pull request for this review (head branch into base branch), found once and remembered
 * with the review. Returns { gh, token, number, url } or { reason } when there's none.
 */
async function resolvePullRequest(state) {
  const remote = await pr.remoteFor(state.repo, state.head);
  const url = await pr.remoteUrl(state.repo, remote);
  const repoGh = github.parseRemote(url);
  if (!repoGh) return { reason: remote ? `the remote ${remote} (${url}) isn't on GitHub` : "the repository has no git remote" };
  const auth = await github.session(repoGh.host);
  if (!auth) return { reason: `you didn't sign in to GitHub${repoGh.host === "github.com" ? "" : ` (${repoGh.host})`}` };
  const token = auth.accessToken;
  const known = state.githubPr;
  if (known && known.host === repoGh.host && known.owner === repoGh.owner && known.repo === repoGh.repo && known.number) {
    return { gh: repoGh, token, number: known.number, url: known.url };
  }
  const head = await pr.shortBranch(state.repo, state.head);
  const base = await pr.shortBranch(state.repo, state.base);
  let list = [];
  try {
    list = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Finding the GitHub pull request ${head} → ${base}…` },
      () => github.findPullRequests(repoGh, token, head, base)
    );
  } catch (err) {
    return { reason: githubReason(err, repoGh) };
  }
  let found;
  if (list.length === 1) found = list[0];
  else if (list.length > 1) {
    const pick = await vscode.window.showQuickPick(
      list.map((p) => ({ label: `#${p.number} ${p.title}`, description: `${p.state}${p.merged_at ? " (merged)" : ""} · ${p.user && p.user.login}`, p })),
      { title: `Which pull request ${head} → ${base} should get the comment?`, ignoreFocusOut: true }
    );
    if (!pick) return { reason: "no pull request was picked" };
    found = pick.p;
  } else {
    const typed = await vscode.window.showInputBox({
      title: `No pull request from ${head} into ${base} was found on ${repoGh.owner}/${repoGh.repo}`,
      prompt: "Enter the pull request number or URL to post the comment on (Esc to skip)",
      placeHolder: "e.g. 42 or https://github.com/owner/repo/pull/42",
      ignoreFocusOut: true,
      validateInput: (t) => (!t || github.parsePrNumber(t) ? null : "Enter a number such as 42, or the pull request's URL")
    });
    const n = github.parsePrNumber(typed);
    if (!n) return { reason: `there's no pull request from ${head} into ${base} on GitHub` };
    try {
      found = await github.getPullRequest(repoGh, token, n);
    } catch (err) {
      return { reason: githubReason(err, repoGh) };
    }
  }
  state.githubPr = { host: repoGh.host, owner: repoGh.owner, repo: repoGh.repo, number: found.number, url: found.html_url, title: found.title };
  saveState(state);
  return { gh: repoGh, token, number: found.number, url: found.html_url };
}

function githubReason(err, gh) {
  const s = err && err.status;
  if (s === 401) return "GitHub refused the sign-in (sign out of GitHub in VS Code's Accounts menu and try again)";
  if (s === 403 || s === 404) return `your GitHub account can't access ${gh.owner}/${gh.repo}, or your organization requires SSO authorization for VS Code`;
  return String((err && err.message) || err).split("\n")[0];
}

function commentBody(state, comment, withLocation) {
  const loc = comment.file ? `\`${comment.file}${comment.line > 0 ? `:${comment.line}` : ""}\`` : "";
  const reviewer = personName(core.currentUser(state.root) || state.reviewedBy);
  const sev = String(comment.severity || "medium");
  return [
    `**${SEV_ICON[sev] || ""} ${sev[0].toUpperCase()}${sev.slice(1)} · ${comment.title}**`,
    withLocation && loc ? `\n${loc}` : "",
    `\n${comment.text}`,
    `\n<sub>Review comment from ${reviewer} · Claude Review & Deploy</sub>`
  ].filter(Boolean).join("\n");
}

/**
 * Posts a reviewer comment on the GitHub pull request: on its line in "Files changed" when the line is
 * part of the diff, otherwise in the conversation. Returns { ok, number, url, inline } or { ok: false, reason }.
 */
async function postToPullRequest(state, comment, { quiet = false } = {}) {
  const target = await resolvePullRequest(state);
  if (!target.gh) {
    if (!quiet) vscode.window.showWarningMessage(`Could not post on a GitHub pull request: ${target.reason}.`);
    return { ok: false, reason: target.reason };
  }
  const { gh, token, number } = target;
  const entry = state.files.find((f) => f.path === comment.file);
  const onDiff = comment.line > 0 && entry && (entry.addedLines || []).includes(comment.line);
  let url;
  let inline = false;
  try {
    url = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Posting the comment on pull request #${number}…` },
      async () => {
        if (onDiff) {
          try {
            const u = await github.postLineComment(gh, token, number, { body: commentBody(state, comment, false), commitId: state.headSha, path: comment.file, line: comment.line });
            inline = true;
            return u;
          } catch (err) {
            if (err.status !== 422) throw err; // line or commit not in the PR's diff: post it in the conversation
          }
        }
        return github.postComment(gh, token, number, commentBody(state, comment, true));
      }
    );
  } catch (err) {
    const reason = githubReason(err, gh);
    if (!quiet) vscode.window.showErrorMessage(`Could not post the comment on pull request #${number}: ${reason}.`);
    return { ok: false, reason };
  }
  comment.github = { number, url, inline, at: new Date().toISOString() };
  saveState(state);
  if (panels.has(state.id)) panels.get(state.id).render();
  if (!quiet) {
    vscode.window.showInformationMessage(`Comment posted on pull request #${number}${inline ? ` on ${comment.file}:${comment.line}` : ""}.`, "Open on GitHub")
      .then((o) => o && vscode.env.openExternal(vscode.Uri.parse(url)));
  }
  return { ok: true, number, url, inline };
}

const GITHUB_MAX_BODY = 60000; // GitHub's limit is 65,536 characters per comment

/**
 * Posts the review report (decision, counts, every item to change, follow-up, files) as one comment
 * in the pull request's conversation. Posting again in the same review round updates that comment
 * instead of adding another one; a re-review (next round) posts a new one.
 */
async function postReportToPullRequest(state) {
  const target = await resolvePullRequest(state);
  if (!target.gh) {
    vscode.window.showWarningMessage(`Could not post the report on a GitHub pull request: ${target.reason}.`);
    return null;
  }
  const { gh, token, number } = target;
  const report = buildReport(state);
  let md = renderMarkdown(report, { forPr: true });
  if (md.length > GITHUB_MAX_BODY) {
    md = `${md.slice(0, GITHUB_MAX_BODY)}\n\n…\n\n_The report is too long for one GitHub comment. The full report is in the PDF/HTML from "Send to Developer"._`;
  }
  const reviewer = personName(core.currentUser(state.root) || state.reviewedBy);
  const body = `${md}\n\n<sub>Review report from ${reviewer} · round ${state.round || 1} · reviewed commit ${short(state.headSha)} · Claude Review & Deploy</sub>`;

  const prev = state.githubReport;
  const sameComment = prev && prev.number === number && prev.round === (state.round || 1) && prev.id;
  let url;
  let updated = false;
  try {
    url = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `${sameComment ? "Updating" : "Posting"} the review report on pull request #${number}…` },
      async () => {
        if (sameComment) {
          try {
            const u = await github.updateComment(gh, token, prev.id, body);
            updated = true;
            return u;
          } catch (err) {
            if (err.status !== 404) throw err; // the earlier comment was deleted: post a new one
          }
        }
        const out = await github.postCommentFull(gh, token, number, body);
        state.githubReport = { number, id: out.id, url: out.url, round: state.round || 1 };
        return out.url;
      }
    );
  } catch (err) {
    vscode.window.showErrorMessage(`Could not post the report on pull request #${number}: ${githubReason(err, gh)}.`);
    return null;
  }
  state.githubReport = { ...state.githubReport, at: new Date().toISOString() };
  markSent(state, updated ? "GitHub pull request (report updated)" : "GitHub pull request", `#${number}`);
  if (panels.has(state.id)) panels.get(state.id).render();
  const open = await vscode.window.showInformationMessage(
    `Review report ${updated ? "updated" : "posted"} on pull request #${number} (${report.items.length} item(s) to change).`,
    "Open on GitHub"
  );
  if (open) vscode.env.openExternal(vscode.Uri.parse(url));
  return { number, url, updated };
}

const cut = (t, n) => (String(t || "").length > n ? `${String(t).slice(0, n)}…` : String(t || ""));

/** Minimal, safe Markdown for chat answers: everything is escaped first. */
function mdToHtml(md) {
  const parts = String(md || "").split(/```[\w-]*\n?/);
  return parts
    .map((part, i) => {
      if (i % 2 === 1) return `<pre><code>${esc(part.replace(/\n$/, ""))}</code></pre>`;
      const inline = (t) =>
        esc(t)
          .replace(/`([^`]+)`/g, "<code>$1</code>")
          .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
          .replace(/(^|[\s(])\*([^*\s][^*]*)\*(?=[\s).,;:!?]|$)/g, "$1<i>$2</i>");
      const out = [];
      let list = null;
      for (const raw of part.split("\n")) {
        const line = raw.replace(/\s+$/, "");
        const li = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
        const h = /^(#{1,4})\s+(.*)$/.exec(line);
        if (li) {
          if (!list) {
            list = /^\s*\d+\./.test(line) ? "ol" : "ul";
            out.push(`<${list}>`);
          }
          out.push(`<li>${inline(li[1])}</li>`);
          continue;
        }
        if (list) {
          out.push(`</${list}>`);
          list = null;
        }
        if (h) out.push(`<p class="md-h">${inline(h[2])}</p>`);
        else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
      }
      if (list) out.push(`</${list}>`);
      return out.join("");
    })
    .join("");
}

function verdictBadge(m) {
  const st = m.functionality && m.functionality.status;
  const label = { works: "✅ Will work", breaks: "❌ Will break", unclear: "❓ Can't tell" }[st];
  return label ? ` · <span class="verdict ${st}">${label}</span>` : "";
}

/** "Do you want to post the chat summary as a comment on this change?" under an answer that says the change breaks something. */
function postSummaryHtml(s, m) {
  const v = m.functionality || normalizeVerdict(null);
  const preview = `<details class="summary-preview"><summary>Comment the developer will see</summary><div class="md">${mdToHtml(v.summary || m.text)}</div></details>`;
  if (!m.postSummary || (m.postSummary === "ask" && v.status !== "breaks")) {
    // Any answer: the reviewer can post its summary (of the whole chat so far) on the pull request.
    return `<div class="post-summary optional">${preview}
      <button class="small post-yes" data-msg="${m.id}" title="Post Claude's summary of this chat as a comment on the pull request and add it to the developer's report">↗ Post summary on PR</button></div>`;
  }
  if (m.postSummary === "ask") {
    return `<div class="post-summary">
      <p><b>⚠️ Claude thinks these changes will break the functionality${v.title ? `: ${esc(v.title)}` : ""}.</b></p>
      <p>Do you want to post the chat summary as a comment on this change (${s.githubPr ? `pull request #${Number(s.githubPr.number)}` : `the pull request ${esc(s.head)} → ${esc(s.base)}`})? The developer will see it and can update the code.</p>
      ${m.posted && m.posted.removed ? `<p class="hint">You deleted the comment posted earlier from the report.${m.posted.shared ? " The copy shared on the commit stays." : ""}</p>` : ""}
      ${preview}
      <div class="chat-actions"><button class="primary small post-yes" data-msg="${m.id}">Yes, post comment</button><button class="small post-no" data-msg="${m.id}">No</button></div>
    </div>`;
  }
  if (m.postSummary === "posting") return `<div class="post-summary"><span class="spinner"></span> Posting the chat summary as a comment…</div>`;
  if (m.postSummary === "posted") {
    const p = m.posted || {};
    if (p.github) {
      return `<div class="post-summary done">✓ Posted on <a href="#" class="ext" data-url="${esc(p.github.url)}">GitHub pull request #${Number(p.github.number)}</a> and added to the developer's report.</div>`;
    }
    const how = p.shared
      ? `shared to ${esc(p.remote)}: the developer sees it in the status bar and in "Show Pull Request Decisions"`
      : p.error
        ? `<span class="warn-text">not shared (${esc(p.error)})</span>; it reaches the developer with "Send to Developer"`
        : `kept in this repository; it reaches the developer with "Send to Developer"`;
    return `<div class="post-summary done">✓ Added to the developer's report and ${how}.${p.githubError ? `<div class="hint">Not posted on a GitHub pull request: ${esc(p.githubError)}.</div>` : ""}</div>`;
  }
  return `<div class="post-summary skipped hint">Not posted. <button class="small post-yes" data-msg="${m.id}">Post the chat summary anyway</button></div>`;
}

function chatLogHtml(s) {
  const job = chatJobs.get(s.id);
  const msgs = (s.chat || [])
    .map((m) => {
      if (m.role === "user") {
        return `<div class="msg user"><div class="who">${esc(personName(m.by) === "unknown" ? "You" : personName(m.by))} · ${esc(new Date(m.at).toLocaleTimeString())}</div><div class="text">${esc(m.text)}</div></div>`;
      }
      if (m.error) return `<div class="msg claude error"><div class="who">Claude</div>${esc(m.error)}</div>`;
      const points = (m.points || [])
        .map((p, i) => `<div class="point"><span class="sev ${esc(p.severity)}">${esc(p.severity)}</span> <b>${esc(p.title)}</b>
          ${p.file ? `<a href="#" class="loc" data-file="${esc(p.file)}" data-line="${Number(p.line) || 0}">${esc(p.file)}${p.line > 0 ? `:${p.line}` : ""}</a>` : ""}
          <div class="point-text">${esc(p.text)}</div>
          ${p.added ? `<span class="hint">✓ Added to the report</span>` : `<button class="small add-point" data-msg="${m.id}" data-idx="${i}">＋ Add to report</button>`}</div>`)
        .join("");
      return `<div class="msg claude${m.functionality && m.functionality.status === "breaks" ? " breaks" : ""}"><div class="who">Claude${m.model ? ` · ${esc(m.model)}` : ""} · ${esc(new Date(m.at).toLocaleTimeString())}${verdictBadge(m)}</div><div class="md">${mdToHtml(m.text)}</div>
        ${points ? `<div class="points"><b>Suggested review points</b>${points}</div>` : ""}${postSummaryHtml(s, m)}</div>`;
    })
    .join("");
  const busy = job ? `<div class="msg claude busy"><span class="spinner"></span> ${esc(job.status)}</div>` : "";
  const n = chatExchanges(s).length;
  const writing = summaryJobs.has(s.id);
  const addSummary = n && !job
    ? `<div class="chat-summary-add">${writing
        ? `<span class="spinner"></span> Claude is writing the chat summary for the report…`
        : `<button class="small add-chat-summary" title="Pick which questions and answers to include; Claude summarises them into the developer's report">📝 Add chat summary to report</button> <span class="hint">choose which of the ${n} answer(s) to include</span>`}</div>`
    : "";
  return msgs || busy ? msgs + busy + addSummary : `<p class="hint">No questions yet.</p>`;
}

const CHAT_STARTERS = [
  ["✔ Check against a requirement", "Requirement:\n<paste the user story / acceptance criteria here>\n\nDo the changes in this pull request implement the requirement completely and correctly? Go through each acceptance criterion and tell me what is missing."],
  ["🔍 Unused methods", "Which methods or functions added in this pull request are not used anywhere? For example Apex methods the LWC/Aura components never call, or handlers the template never binds."],
  ["⚡ Functional impact", "What is the functional impact of the lines this pull request adds or removes (not the unchanged code around them)? What behaviour changes for users, which existing features or callers could be affected, and what could break because of these changes?"],
  ["🧪 What to test in QA", "What should be tested in QA for this pull request? Give me test scenarios, including negative and bulk cases."]
];

// --- User stories (Jira / Asana) ---------------------------------------------------------

/** Pick a story from Jira or Asana and link it, with its comments, to this review. */
async function linkStory(state) {
  const hints = [state.head, ...(state.commits || []).map((c) => c.subject)];
  const ref = await tracker.pickStory(hints);
  if (!ref) {
    // An account or project may have been set up before the reviewer cancelled: show it.
    const open = panels.get(state.id);
    if (open) open.render({ anchor: "stories" });
    return;
  }
  let story;
  try {
    story = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Reading the story and its comments from ${tracker.NAMES[ref.tracker]}…` },
      () => tracker.fetchStory(ref.tracker, ref.id)
    );
  } catch (err) {
    return vscode.window.showErrorMessage(err.message);
  }
  const list = (state.stories || []).filter((x) => !(x.tracker === story.tracker && x.id === story.id));
  state.stories = [...list, story];
  saveState(state);
  const open = panels.get(state.id);
  if (open) open.render({ anchor: "stories" });
  const all = state.stories.length;
  const go = await vscode.window.showInformationMessage(
    `Linked ${tracker.storyLabel(story)} (${story.commentCount} comment(s)). Check the pull request against ${all > 1 ? `it, or against all ${all} linked stories` : "it"} now?`,
    "Check This Story",
    ...(all > 1 ? [`Check All ${all} Stories`] : [])
  );
  if (!go || !newChat(state)) return;
  sendChat(state, go === "Check This Story" ? checkStoryQuestion(story) : checkAllStoriesQuestion(state.stories));
}

/** Read linked stories again (new comments, changed description). Keeps the old copy when it fails. */
async function refreshStories(state, { only, quiet = false } = {}) {
  const list = state.stories || [];
  const failed = [];
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Reading the linked user stories…" }, () =>
    Promise.all(list.map(async (x, i) => {
      if (only !== undefined && i !== only) return;
      try {
        list[i] = await tracker.fetchStory(x.tracker, x.id);
      } catch (err) {
        failed.push(err.message);
      }
    }))
  );
  state.stories = list;
  if (failed.length) {
    const msg = `${failed[0]}${failed.length > 1 ? ` (and ${failed.length - 1} more)` : ""}. The copy read earlier is used.`;
    quiet ? vscode.window.showWarningMessage(msg) : vscode.window.showErrorMessage(msg);
  }
}

function checkAllStoriesQuestion(stories) {
  return `Check the changes in this pull request against ALL ${stories.length} linked user stories (in <user_stories>): ${stories.map((x) => tracker.storyLabel(x)).join("; ")}. Include what was clarified or changed in each story's comments. For each story, go through its acceptance criteria and requirements and say whether it is implemented completely and correctly. Then give the overall result, conflicts between the stories, and changes that belong to none of them.`;
}

function checkStoryQuestion(st) {
  return `Check the changes in this pull request against the user story ${tracker.storyLabel(st)} (in <user_stories>), including what was clarified or changed in its comments. Go through each acceptance criterion and requirement: is it implemented completely and correctly? Tell me what is missing or wrong.`;
}

function storiesHtml(s) {
  const date = (d) => (d ? new Date(d).toLocaleString() : "");
  const cards = (s.stories || [])
    .map((st, i) => {
      const crit = (st.fields || []).map((f) => `<div class="st-field"><b>${esc(f.name)}</b><div class="st-text">${esc(f.text)}</div></div>`).join("");
      const subs = (st.subtasks || []).length ? `<div class="st-field"><b>Subtasks</b><ul class="st-subs">${st.subtasks.map((x) => `<li>${x.done ? "☑" : "☐"} ${esc(x.name)}</li>`).join("")}</ul></div>` : "";
      const comments = (st.comments || [])
        .map((c) => `<div class="st-comment"><div class="who">${esc(c.author || "unknown")} · ${esc(date(c.at))}</div><div class="st-text">${esc(c.text)}</div></div>`)
        .join("");
      return `<details class="item story">
      <summary><span class="tag">${esc(tracker.NAMES[st.tracker] || st.tracker)}</span><span class="title">${esc(tracker.storyLabel(st))}</span>
        ${st.status ? `<span class="tag">${esc(st.status)}</span>` : ""}<span class="hint">${Number(st.commentCount) || 0} comment(s)</span></summary>
      <div class="body">
        <div class="chat-actions">
          <button class="primary small check-story" data-idx="${i}" title="Ask Claude whether the changes implement this story, including its comments">✔ Check the changes against this story</button>
          <a href="#" class="ext" data-url="${esc(st.url)}">Open in ${esc(tracker.NAMES[st.tracker] || "")} ↗</a>
          <button class="small refresh-story" data-idx="${i}" title="Read the story and its comments again">↻ Refresh</button>
          <button class="small unlink-story" data-idx="${i}">✕ Unlink</button>
        </div>
        <div class="hint">${[st.type, st.assignee && `assignee ${st.assignee}`, st.parent && `parent ${st.parent}`, `read ${date(st.fetchedAt)}`].filter(Boolean).map(esc).join(" · ")}</div>
        <div class="st-field"><b>Description</b><div class="st-text">${esc(st.description || "(empty)")}</div></div>
        ${crit}${subs}
        <div class="st-field"><b>Comments${st.commentCount > (st.comments || []).length ? ` (latest ${st.comments.length} of ${st.commentCount})` : ""}</b>${comments || `<div class="hint">No comments.</div>`}</div>
      </div></details>`;
    })
    .join("");
  return `
  <h3 id="stories">📋 User stories</h3>
  <p class="hint">Link the Jira or Asana story this pull request implements. Claude then checks the changes against its description, acceptance criteria, subtasks and comments (comments often change the requirement). Stories stay linked for re-reviews and are read again then.</p>
  ${(s.stories || []).length > 1 ? `<div class="all-stories"><button class="primary" id="checkAllStories" title="Ask Claude whether the changes implement every linked story, including their comments, with an overall result">✔ Check the changes against all ${s.stories.length} stories</button>
    <span class="hint">One answer: a section per story, the overall result, conflicts between the stories and changes that belong to none of them.</span></div>` : ""}
  ${cards}
  <div class="chat-actions tracker-row"><button id="linkStory">＋ Link user story</button><button id="manageTrackers" class="small" title="Connect Jira or Asana, change the project or disconnect">⚙ Jira / Asana</button>
    ${trackerStatusHtml()}</div>`;
}

/** The connected Jira / Asana accounts and their project, shown beside the buttons. */
function trackerStatusHtml() {
  const list = tracker.status();
  if (!list.length) return `<span class="hint">No Jira or Asana account connected yet.</span>`;
  return list
    .map((x) => {
      const project = x.project ? `project <b>${esc(x.project)}</b>` : `<i>no project chosen</i>`;
      const tip = `${x.name}: ${x.account}${x.project ? ` · project ${x.project}` : ""}`;
      return `<span class="tracker-status" title="${esc(tip)}"><b>${esc(x.name)}</b> · ${esc(x.account)} · ${project}</span>`;
    })
    .join("");
}

function chatSectionHtml(s) {
  const job = chatJobs.get(s.id);
  return `
  <div class="chat-head"><h3 id="chat">💬 Ask Claude about this pull request</h3>
    <button class="small new-chat"${(s.chat || []).length && !job ? "" : " hidden"} title="Remove the earlier questions and answers and start again. Comments already added to the report stay.">↻ New chat</button></div>
  <p class="hint">Claude sees <b>only the changes in this pull request</b> (${esc(s.head)} → ${esc(s.base)}): the changed lines with a few unchanged lines around them, not the rest of the project. Paste a requirement to check whether the changes implement it, or ask about their functional impact. Review points Claude suggests can be added to the developer's report.</p>
  <div class="chips">${CHAT_STARTERS.map(([label, text]) => `<button class="chip" data-text="${esc(text)}">${esc(label)}</button>`).join("")}</div>
  <div id="chatLog">${chatLogHtml(s)}</div>
  <textarea id="chatInput" rows="4" placeholder="Ask about this pull request, or paste the requirement / user story to check it against… (Ctrl+Enter to send)"></textarea>
  <div class="chat-actions">
    <button class="primary" id="chatSend"${job ? " disabled" : ""}>Ask Claude</button>
    <button id="chatStop"${job ? "" : " hidden"}>■ Stop</button>
    <button class="new-chat"${(s.chat || []).length && !job ? "" : " hidden"} title="Remove the earlier questions and answers and start again. Comments already added to the report stay.">↻ New chat</button>
  </div>
  ${chatSummariesHtml(s)}`;
}

/** The chat summaries added to the report: editable, and removable. They stay when a new chat starts. */
function chatSummariesHtml(s) {
  const list = s.chatSummaries || [];
  if (!list.length) return "";
  return `<h4>📝 Chat summaries in the report (${list.length})</h4>
  <p class="hint">The developer sees these in the report under "Chat summary". Edit the text if needed. They stay when you start a new chat.</p>
  ${list.map((cs) => `<div class="chat-summary" id="chat-summary-${cs.id}">
    <div class="row"><input type="text" class="cs-title" data-id="${cs.id}" value="${esc(cs.title)}" title="Title"></div>
    <textarea class="cs-text" data-id="${cs.id}" rows="${Math.min(14, Math.max(4, String(cs.text).split("\n").length + 1))}">${esc(cs.text)}</textarea>
    <details class="hint"><summary>Covers ${cs.questions.length} question(s) · added ${esc(new Date(cs.at).toLocaleString())}</summary>
      <ol>${cs.questions.map((q) => `<li>${esc(q.text)}${VERDICT_TEXT[q.status] ? ` <span class="verdict ${esc(q.status)}">${VERDICT_TEXT[q.status]}</span>` : ""}</li>`).join("")}</ol></details>
    <button class="small del-chat-summary" data-id="${cs.id}">🗑 Remove from report</button>
  </div>`).join("")}`;
}

/** Methods the PR adds or removes, and whether anything uses them (from git grep). */
function usageHtml(s) {
  const list = s.usage || [];
  if (!list.length) return "";
  const unused = list.filter((e) => !e.removed && (!e.count || e.testOnly));
  const broken = list.filter((e) => e.removed && e.count);
  const row = (e) => {
    const status = e.removed
      ? e.count ? `<span class="bad-text">removed but still used in ${e.count} place(s)</span>` : "removed, not used anywhere"
      : !e.count ? `<span class="bad-text">not used anywhere</span>` : e.testOnly ? `<span class="warn-text">used only by tests</span>` : `used in ${e.count} place(s)`;
    return `<li>${e.removed ? "➖" : "➕"} <code>${esc(e.owner ? `${e.owner}.` : "")}${esc(e.name)}</code> ${e.annotations && e.annotations.length ? `<span class="tag">${esc(e.annotations.join(" "))}</span>` : ""}
      <span class="meta">${esc(e.kind)} · ${e.line ? `<a href="#" class="loc" data-file="${esc(e.file)}" data-line="${e.line}">${esc(e.file)}:${e.line}</a>` : esc(e.file)}</span> — ${status}</li>`;
  };
  return `<details${unused.length || broken.length ? " open" : ""}><summary><b>Methods added or removed (${list.length})</b>${unused.length ? ` · <span class="warn-text">${unused.length} not used</span>` : ""}${broken.length ? ` · <span class="bad-text">${broken.length} removed but still used</span>` : ""}</summary>
    <p class="hint">Where each method's name appears in the whole source branch (whole-word search). Claude double-checks these and reports real problems as findings; methods the platform calls (batch, schedulable, REST, invocable, lifecycle hooks) are fine without callers.</p>
    <ul class="usage">${list.map(row).join("")}</ul></details>`;
}

// --- Reviewer decisions: recorded in git notes, seen by reviewer and developer --------------

const decisionLabel = (d) => (DECISIONS[d] ? DECISIONS[d][0] : String(d || "?"));
const plainDecision = (d) => decisionLabel(d).replace(/^\W+\s*/, "");
const personName = (p) => String(p || "").replace(/\s*<[^>]*>$/, "") || "unknown";

/**
 * Record the reviewer's decision on the reviewed commit (git note) and share it through the remote.
 * auto: called from Send to Developer, so an identical decision that was already shared isn't repeated.
 */
async function recordDecisionFor(state, { auto = false } = {}) {
  const log = state.decisionLog || [];
  const last = log[log.length - 1];
  if (auto && last && last.decision === state.decision && last.headSha === state.headSha && last.shared) return last;

  const report = buildReport(state);
  const record = {
    type: "pr-decision",
    v: 1,
    decision: state.decision,
    base: state.base,
    head: state.head,
    headSha: state.headSha,
    reviewer: core.currentUser(state.root) || state.reviewedBy,
    at: new Date().toISOString(),
    round: state.round || 1,
    items: report.items.length,
    counts: report.counts,
    note: String(state.generalNote || "").trim().slice(0, 1000)
  };
  const share = H.cfg().get("prShareDecisions") !== false;
  let result;
  try {
    const remote = share ? await pr.remoteFor(state.repo, state.head) : "";
    result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Recording your decision (${plainDecision(state.decision)})${remote ? ` and sharing it to ${remote}` : ""}…` },
      () => pr.recordDecision(state.repo, record, { share, remote })
    );
  } catch (err) {
    vscode.window.showErrorMessage(`Could not record the decision: ${String(err.message).split("\n")[0]}`);
    return null;
  }
  const entry = { decision: record.decision, headSha: record.headSha, at: record.at, by: record.reviewer, shared: result.shared, remote: result.remote, error: result.error || "" };
  state.decisionLog = [...log, entry];
  saveState(state);
  if (panels.has(state.id)) panels.get(state.id).render();
  refreshDecisionStatus(false);

  const what = `Decision "${plainDecision(record.decision)}" recorded on ${state.head} (${short(state.headSha)})`;
  if (result.shared) {
    if (!auto) vscode.window.showInformationMessage(`${what} and shared to ${result.remote}. The developer sees it in the status bar and in "Show Pull Request Decisions".`);
  } else if (share && result.remote) {
    const retry = await vscode.window.showWarningMessage(
      `${what}, but it could not be shared to ${result.remote}: ${String(result.error).split("\n")[0]}`, "Retry"
    );
    if (retry) return recordDecisionFor(state);
  } else if (!auto) {
    vscode.window.showInformationMessage(`${what} in this repository only${share ? " (there's no git remote to share it to)" : " (sharing is turned off: reviewDeploy.prShareDecisions)"}.`);
  }
  return entry;
}

/** Fetches the shared decisions; returns { repo, list } or undefined (with a message shown). */
async function loadDecisions({ fetch = true, quiet = false } = {}) {
  const root = H.workspaceRoot();
  if (!root) return void (quiet || vscode.window.showErrorMessage("Open your Salesforce DX project folder first."));
  let repo;
  try {
    repo = await pr.repoRoot(root);
  } catch {
    return void (quiet || vscode.window.showErrorMessage("This project is not a git repository, so there are no pull request decisions."));
  }
  if (fetch && H.cfg().get("prShareDecisions") !== false) {
    const run = async () => pr.fetchDecisions(repo, await pr.remoteFor(repo, ""));
    try {
      if (quiet) await run();
      else await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Getting the latest pull request decisions…" }, run);
    } catch (err) {
      if (!quiet) vscode.window.showWarningMessage(`Could not get the latest decisions from the remote, so only the ones already here are shown: ${String(err.message).split("\n")[0]}`);
    }
  }
  return { repo, list: await pr.readDecisions(repo), comments: await pr.readDecisions(repo, "pr-comment") };
}

async function showDecisions() {
  const loaded = await loadDecisions();
  if (!loaded) return;
  const { repo, list, comments = [] } = loaded;
  if (!list.length && !comments.length) {
    return vscode.window.showInformationMessage(
      "No pull request decisions are recorded yet. A reviewer records one with \"Record Decision\" or \"Send to Developer\" in the PR review panel."
    );
  }
  const cur = await pr.currentHead(repo).catch(() => null);
  const items = [];
  const all = [...list.map((d) => ({ ...d, kind: "decision" })), ...comments.map((d) => ({ ...d, kind: "comment" }))]
    .sort((a, b) => String(b.at).localeCompare(String(a.at)));
  for (const d of all.slice(0, 200)) {
    const since = await pr.commitsSince(repo, d.headSha, d.head);
    const mine = cur && (cur.sha === d.headSha || (await pr.shortBranch(repo, d.head)) === cur.branch);
    if (d.kind === "comment") {
      items.push({
        label: `💬 ${d.title || "Comment"}  ${d.head} → ${d.base}`,
        description: `${personName(d.reviewer)} · ${new Date(d.at).toLocaleString()}${mine ? " · your current branch" : ""}`,
        detail: [
          `comment from the Claude chat`,
          d.severity,
          d.file ? `${d.file}${d.line > 0 ? `:${d.line}` : ""}` : "",
          `commit ${short(d.headSha)}`,
          since > 0 ? `${since} newer commit(s) since` : ""
        ].filter(Boolean).join(" · "),
        d,
        since
      });
      continue;
    }
    items.push({
      label: `${decisionLabel(d.decision)}  ${d.head} → ${d.base}`,
      description: `${personName(d.reviewer)} · ${new Date(d.at).toLocaleString()}${mine ? " · your current branch" : ""}`,
      detail: [
        `commit ${short(d.headSha)}`,
        `round ${d.round || 1}`,
        `${d.items || 0} item(s) to fix`,
        since > 0 ? `⚠ ${since} newer commit(s) on ${d.head} since this decision` : since === 0 ? "matches the latest commit" : "",
        d.note ? `“${d.note.replace(/\s+/g, " ").slice(0, 120)}”` : ""
      ].filter(Boolean).join(" · "),
      d,
      since
    });
  }
  const pick = await vscode.window.showQuickPick(items, {
    title: "Pull request decisions and comments (newest first)",
    placeHolder: "Type to filter by branch, reviewer or decision",
    matchOnDescription: true,
    matchOnDetail: true
  });
  if (!pick) return;
  const d = pick.d;
  const c = d.counts || {};
  const saved = Object.values(allSaved())
    .filter((s) => s.repo === repo && s.base === d.base && s.head === d.head)
    .sort((a, b) => String(b.reviewedAt).localeCompare(String(a.reviewedAt)))[0];
  if (d.kind === "comment") return showSharedComment(repo, d, pick.since, saved);
  const choice = await vscode.window.showInformationMessage(
    `${decisionLabel(d.decision)}: ${d.head} → ${d.base}`,
    {
      modal: true,
      detail: [
        `Reviewer: ${d.reviewer || "unknown"}`,
        `Decided: ${new Date(d.at).toLocaleString()} (round ${d.round || 1})`,
        `Reviewed commit: ${short(d.headSha)}${pick.since > 0 ? ` — ${pick.since} newer commit(s) since, ask for a re-review` : pick.since === 0 ? " — the latest commit" : ""}`,
        `Items to fix: ${d.items || 0}${d.items ? ` (critical ${c.critical || 0}, high ${c.high || 0}, medium ${c.medium || 0}, low ${c.low || 0})` : ""}`,
        d.note ? `\nMessage: ${d.note}` : ""
      ].filter(Boolean).join("\n")
    },
    ...(saved ? ["Open Review"] : [])
  );
  if (choice === "Open Review") showPanel(saved);
}

/** A chat-summary comment a reviewer posted on a change: shown in full to the developer. */
async function showSharedComment(repo, d, since, saved) {
  const choice = await vscode.window.showWarningMessage(
    `${d.title || "Comment"} — ${d.head} → ${d.base}`,
    {
      modal: true,
      detail: [
        `From ${personName(d.reviewer)} on ${new Date(d.at).toLocaleString()} (round ${d.round || 1}), from the Claude chat`,
        `Severity: ${d.severity || "high"}${d.file ? ` · ${d.file}${d.line > 0 ? `:${d.line}` : ""}` : ""}`,
        `Commit: ${short(d.headSha)}${since > 0 ? ` — ${since} newer commit(s) since` : since === 0 ? " — the latest commit" : ""}`,
        "",
        d.text || ""
      ].join("\n")
    },
    ...(d.file ? ["Open File"] : []),
    "Copy Comment",
    ...(saved ? ["Open Review"] : [])
  );
  if (choice === "Open File") {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(repo, d.file))).catch(() => null);
    if (!doc) return vscode.window.showWarningMessage(`${d.file} isn't in your working copy. Check out ${d.head} first.`);
    const line = Math.max(0, (Number(d.line) || 1) - 1);
    revealLine(await vscode.window.showTextDocument(doc, { selection: new vscode.Range(line, 0, line, 0) }), line);
  } else if (choice === "Copy Comment") {
    await vscode.env.clipboard.writeText(`${d.title}\n\n${d.text}`);
  } else if (choice === "Open Review") showPanel(saved);
}

// Status bar: the latest decision on the checked-out branch.
let statusItem;
let statusBusy = false;

function initDecisionStatus(context) {
  statusItem = vscode.window.createStatusBarItem("reviewDeploy.prDecision", vscode.StatusBarAlignment.Left, 50);
  statusItem.name = "Pull Request Decision";
  statusItem.command = "reviewDeploy.showPrDecisions";
  context.subscriptions.push(statusItem);
  const root = H.workspaceRoot();
  if (root) {
    const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, ".git/{HEAD,refs/notes/**}"));
    const changed = () => refreshDecisionStatus(false);
    w.onDidChange(changed);
    w.onDidCreate(changed);
    context.subscriptions.push(w);
  }
  context.subscriptions.push(vscode.window.onDidChangeWindowState((e) => e.focused && refreshDecisionStatus(false)));
  const timer = setInterval(() => refreshDecisionStatus(true), 10 * 60 * 1000);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
  setTimeout(() => refreshDecisionStatus(true), 3000);
}

async function refreshDecisionStatus(fetch) {
  if (!statusItem || statusBusy) return;
  statusBusy = true;
  try {
    const loaded = await loadDecisions({ fetch, quiet: true });
    const cur = loaded && (await pr.currentHead(loaded.repo).catch(() => null));
    const onBranch = async (x) => x.headSha === cur.sha || (await pr.shortBranch(loaded.repo, x.head)) === cur.branch;
    let d;
    const posted = [];
    if (cur) {
      for (const x of loaded.list) {
        if (await onBranch(x)) {
          d = x;
          break;
        }
      }
      // Chat-summary comments on this branch since its latest decision.
      for (const x of loaded.comments || []) {
        if ((!d || String(x.at) > String(d.at)) && (await onBranch(x))) posted.push(x);
      }
    }
    if (!d && !posted.length) return statusItem.hide();
    const tip = new vscode.MarkdownString();
    if (d) {
      const since = await pr.commitsSince(loaded.repo, d.headSha, cur.sha);
      const icon = d.decision === "request_changes" ? "$(error)" : d.decision === "approve" ? "$(pass-filled)" : "$(pass)";
      statusItem.text = `${icon} PR: ${plainDecision(d.decision)}${since > 0 ? ` (+${since} new)` : ""}${posted.length ? ` $(comment-discussion) ${posted.length}` : ""}`;
      tip.appendMarkdown(`**${decisionLabel(d.decision)}** — ${d.head} → ${d.base}\n\n`);
      tip.appendText(`By ${personName(d.reviewer)} on ${new Date(d.at).toLocaleString()} · round ${d.round || 1} · ${d.items || 0} item(s) to fix\n`);
      if (since > 0) tip.appendText(`\n${since} commit(s) were added after this decision. Ask the reviewer for a re-review.\n`);
      if (d.note) tip.appendText(`\n“${d.note}”\n`);
    } else {
      statusItem.text = `$(comment-discussion) PR: ${posted.length} comment${posted.length > 1 ? "s" : ""}`;
    }
    statusItem.backgroundColor = (d && d.decision === "request_changes") || posted.length ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
    for (const x of posted.slice(0, 3)) {
      tip.appendMarkdown(`\n\n---\n\n`);
      tip.appendText(`💬 ${x.title} (${personName(x.reviewer)}, ${new Date(x.at).toLocaleString()}${x.file ? ` · ${x.file}${x.line > 0 ? `:${x.line}` : ""}` : ""})\n${cut(x.text, 400)}\n`);
    }
    tip.appendMarkdown("\n\nClick to see all pull request decisions and comments.");
    statusItem.tooltip = tip;
    statusItem.show();
  } catch {
    statusItem.hide();
  } finally {
    statusBusy = false;
  }
}

// --- Sending the report ------------------------------------------------------------------

async function sendToDeveloper(state) {
  const report = buildReport(state);
  if (!report.items.length && report.decision === "request_changes") {
    const go = await vscode.window.showWarningMessage(
      "The decision is \"Changes requested\" but no items are included for the developer.", { modal: true }, "Send Anyway"
    );
    if (!go) return;
  }
  const to = recipients(state, report.items);
  const choice = await vscode.window.showQuickPick(
    [
      {
        label: "$(mail) Email the developer",
        description: to.join(", "),
        detail: "Saves the report (PDF, plus a .json the developer can open in VS Code) and opens an email in your mail app. Attach the saved files.",
        id: "email"
      },
      {
        label: "$(github) Post on the GitHub pull request",
        description: state.githubReport ? `posted on #${state.githubReport.number}${state.githubReport.round === (state.round || 1) ? ": updates that comment" : ""}` : state.githubPr ? `#${state.githubPr.number}` : "",
        detail: "Posts the report as a comment on the pull request, where the developer sees it next to the code.",
        id: "github"
      },
      {
        label: "$(clippy) Copy as Markdown",
        detail: "Paste into the pull request comment, Teams, Slack or Jira.",
        id: "copy"
      },
      { label: "$(save) Save report file", detail: "One file: PDF, HTML, Markdown or JSON (pick JSON for a report the developer can open in VS Code).", id: "save" }
    ],
    { title: `Send the review of ${state.head} → ${state.base} to the developer` }
  );
  if (!choice) return;
  // Sending is the reviewer's decision: record it so the developer (and the reviewer) can see it.
  await recordDecisionFor(state, { auto: true });

  if (choice.id === "copy") {
    await vscode.env.clipboard.writeText(renderMarkdown(report));
    markSent(state, "copied as Markdown", "");
    return vscode.window.showInformationMessage("Review copied as Markdown. Paste it into the pull request or your team chat.");
  }
  if (choice.id === "save") return saveReport(state);
  if (choice.id === "github") return postReportToPullRequest(state);

  const addr = await vscode.window.showInputBox({
    title: "Email the review to",
    prompt: "Comma-separated email addresses",
    value: to.join(", "),
    ignoreFocusOut: true
  });
  if (addr === undefined) return;
  const saved = await saveReport(state, { quiet: true, withJson: true });
  if (!saved) return;
  const files = [saved.main, saved.json].filter(Boolean).map((p) => path.basename(p));
  openMail(addr, emailSubject(report), emailBody(report, files));
  markSent(state, "email", addr);
  const pick = await vscode.window.showInformationMessage(
    `Your mail app should now show a draft to ${addr || "the developer"}. Attach ${files.join(" and ")} before sending.`,
    "Reveal Files"
  );
  if (pick) vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(saved.main));
}

function markSent(state, via, to) {
  state.sent = [...(state.sent || []), { via, to, at: new Date().toISOString() }];
  saveState(state);
}

function emailSubject(r) {
  return `[PR review] ${r.head} → ${r.base}: ${DECISIONS[r.decision][0].replace(/^\W+\s*/, "")}` +
    (r.items.length ? ` (${r.items.length} item${r.items.length === 1 ? "" : "s"})` : "");
}

function emailBody(r, attachments) {
  const name = r.developer ? r.developer.name.split(/\s+/)[0] : "";
  const head = [
    `Hi${name ? ` ${name}` : ""},`,
    "",
    `I reviewed ${r.developer ? "your changes" : "the changes"} in ${r.head} → ${r.base} (${r.commits.length} commit(s), ${r.files.filter((f) => f.reviewed).length} file(s)).`,
    "",
    `Decision: ${DECISIONS[r.decision][0].replace(/^\W+\s*/, "")}`,
    ...(r.generalNote ? ["", r.generalNote] : []),
    ""
  ];
  const tail = [
    "",
    `The full report with details and suggested code is attached (${attachments.join(", ")}).`,
    "To work through it in VS Code, run \"Review & Deploy: Open PR Review Report\" and pick the .json file.",
    "",
    "Thanks,",
    String(r.reviewer || "").replace(/\s*<[^>]*>$/, "")
  ];
  const lines = r.items.length ? [`Please address ${r.items.length} item(s):`] : ["No changes needed."];
  const budget = 1300 - [...head, ...tail].join("\n").length;
  let used = 0;
  for (let i = 0; i < r.items.length; i++) {
    const it = r.items[i];
    const l = `${i + 1}. [${it.severity.toUpperCase()}] ${it.title} (${where(it)})`;
    if (used + l.length > budget) {
      lines.push(`…and ${r.items.length - i} more in the attached report.`);
      break;
    }
    lines.push(l);
    used += l.length + 1;
  }
  return [...head, ...lines, ...tail].join("\n");
}

/** Open a mailto: link with the OS (VS Code's openExternal re-encodes the query and breaks it). */
function openMail(to, subject, body) {
  const list = String(to || "").split(/[,;\s]+/).filter((e) => /^[^\s@<>"]+@[^\s@<>"]+$/.test(e)).join(",");
  let url = `mailto:${list}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  if (url.length > 2000) url = url.slice(0, 2000).replace(/%[0-9A-F]?$/i, "");
  const [cmd, args] =
    process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : process.platform === "darwin" ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } catch {
    vscode.env.clipboard.writeText(body);
    vscode.window.showWarningMessage("Couldn't open your mail app. The email text has been copied to the clipboard.");
  }
}

/**
 * Save the report in the format picked (PDF, HTML, Markdown or JSON): one file. With { withJson: true }
 * (emailing the developer) a .json copy is also written next to it, so the developer can open it in VS Code.
 * Returns { main, json } or undefined if cancelled / failed.
 */
async function saveReport(state, { quiet = false, withJson = false } = {}) {
  const report = buildReport(state);
  const slug = `${state.head}-to-${state.base}${state.author ? `-${state.author.name}` : ""}`.replace(/[^\w.-]+/g, "_").slice(0, 80);
  const stamp = new Date(state.reviewedAt).toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  const target = await vscode.window.showSaveDialog({
    title: "Save Pull Request Review Report",
    saveLabel: "Save",
    defaultUri: vscode.Uri.file(path.join(state.root, `${slug}-pr-review-${stamp}.pdf`)),
    filters: { PDF: ["pdf"], HTML: ["html"], Markdown: ["md"], JSON: ["json"] }
  });
  if (!target) return undefined;
  let main = target.fsPath;
  const ext = path.extname(main).toLowerCase();
  const json = ext === ".json" ? main : withJson ? main.slice(0, main.length - ext.length) + ".json" : undefined;
  try {
    if (json) fs.writeFileSync(json, JSON.stringify(report, null, 2), "utf8");
    if (ext === ".pdf") {
      try {
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "Creating PDF report…" },
          () => H.writePdfFromHtml(renderReport(report, { mode: "export" }), main)
        );
      } catch (err) {
        if (String(err && err.message) !== "PDF_BROWSER_NOT_FOUND") throw err;
        main = main.slice(0, -4) + ".html";
        fs.writeFileSync(main, renderReport(report, { mode: "export" }), "utf8");
        vscode.window.showWarningMessage("Microsoft Edge or Google Chrome is needed for PDF, so the report was saved as HTML. Set reviewDeploy.pdfBrowserPath to use another browser.");
      }
    } else if (ext === ".html" || ext === ".htm") fs.writeFileSync(main, renderReport(report, { mode: "export" }), "utf8");
    else if (ext !== ".json") fs.writeFileSync(main, renderMarkdown(report), "utf8");
  } catch (err) {
    vscode.window.showErrorMessage(`Could not save the report: ${err && err.message ? err.message : err}`);
    return undefined;
  }
  if (!quiet) {
    markSent(state, `saved ${path.extname(main).slice(1).toUpperCase()}`, "");
    vscode.window
      .showInformationMessage(`Report saved: ${path.basename(main)}${json && main !== json ? ` (+ ${path.basename(json)} for VS Code)` : ""}`, "Open", "Reveal in Explorer")
      .then((p) => {
        if (p === "Open") {
          if (/\.(pdf|html?)$/i.test(main)) vscode.env.openExternal(vscode.Uri.file(main));
          else vscode.window.showTextDocument(vscode.Uri.file(main));
        } else if (p === "Reveal in Explorer") vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(main));
      });
  }
  return { main, json: json && main !== json ? json : undefined };
}

// --- Developer side: open a report ------------------------------------------------------

async function openReportForDeveloper(uri) {
  let file = uri && uri.fsPath && /\.json$/i.test(uri.fsPath) ? uri.fsPath : undefined;
  if (!file) {
    const picked = await vscode.window.showOpenDialog({
      title: "Open a pull request review report (.json)",
      canSelectMany: false,
      filters: { "PR review report": ["json"] }
    });
    if (!picked || !picked.length) return;
    file = picked[0].fsPath;
  }
  let report;
  try {
    report = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    return vscode.window.showErrorMessage(`Could not read ${path.basename(file)}: ${err.message}`);
  }
  if (!report || report.format !== REPORT_FORMAT) {
    return vscode.window.showErrorMessage(`${path.basename(file)} is not a pull request review report from Claude Review & Deploy.`);
  }
  const root = H.workspaceRoot();
  let repo = root;
  try {
    if (root) repo = await pr.repoRoot(root);
  } catch {
    /* not a git repo: resolve paths against the workspace */
  }

  const existing = reportPanels.get(report.id);
  if (existing) existing.dispose();
  const panel = vscode.window.createWebviewPanel(
    "reviewDeployPrReport",
    `PR Review: ${report.head} → ${report.base}`,
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true }
  );
  reportPanels.set(report.id, panel);
  panel.onDidDispose(() => reportPanels.get(report.id) === panel && reportPanels.delete(report.id));
  const doneAll = () => ctx.workspaceState.get(DONE_KEY) || {};
  const render = () => (panel.webview.html = renderReport(report, { mode: "developer", webview: panel.webview, done: new Set(doneAll()[report.id] || []) }));
  render();
  panel.webview.onDidReceiveMessage(async (msg) => {
    if (msg.type === "open") {
      const abs = repo ? path.join(repo, msg.file) : undefined;
      if (!abs || !fs.existsSync(abs)) return vscode.window.showWarningMessage(`${msg.file} isn't in this workspace. Open the project on ${report.head}.`);
      const doc = await vscode.workspace.openTextDocument(abs);
      const l = Math.max(0, (Number(msg.line) || 1) - 1);
      revealLine(await vscode.window.showTextDocument(doc, { viewColumn: codeColumnFor(panel), selection: new vscode.Range(l, 0, l, 0) }), l);
    } else if (msg.type === "openUrl") {
      if (/^https?:\/\//.test(String(msg.url || ""))) vscode.env.openExternal(vscode.Uri.parse(String(msg.url)));
    } else if (msg.type === "done") {
      const all = doneAll();
      const set = new Set(all[report.id] || []);
      if (msg.value) set.add(msg.id);
      else set.delete(msg.id);
      await ctx.workspaceState.update(DONE_KEY, { ...all, [report.id]: [...set] });
      panel.webview.postMessage({ type: "progress", done: set.size, total: report.items.length });
    }
  });
}

// --- Rendering -------------------------------------------------------------------------------

function changeHtml(item) {
  if (item.change) {
    const rows = H.lineDiff(H.toLines(item.change.original), item.change.replacement === "" ? [] : H.toLines(item.change.replacement), item.change.startLine);
    const sign = { del: "−", add: "+", ctx: "" };
    return `<div class="changes-label">Suggested change</div><div class="diff">${rows
      .map((l) => `<div class="ln ${l.type}"><span class="no">${l.oldNo || ""}</span><span class="sign">${sign[l.type]}</span><span class="code">${esc(l.text) || " "}</span></div>`)
      .join("")}</div>`;
  }
  return item.suggestedCode ? `<div class="changes-label">Suggested code</div><pre><code>${esc(item.suggestedCode)}</code></pre>` : "";
}

function locHtml(item, linked) {
  return linked
    ? `<a href="#" class="loc" data-file="${esc(item.file)}" data-line="${item.line}">${esc(where(item))}</a>`
    : `<code class="loc">${esc(where(item))}</code>`;
}

function notFixedTag(f) {
  if (!f.followUp) return "";
  const since = Number(f.followUp.since) || 1;
  return `<span class="fu-tag" title="Sent to the developer after review round ${since} and still not fixed">✗ Not fixed</span>`;
}

function notFixedNote(f) {
  return f.followUp && f.followUp.note ? `<p class="fu-still"><b>Still not fixed:</b> ${esc(f.followUp.note)}</p>` : "";
}

function prHeaderHtml(s) {
  const files = s.files.filter((f) => f.reviewed);
  const adds = files.reduce((n, f) => n + (f.additions || 0), 0);
  const dels = files.reduce((n, f) => n + (f.deletions || 0), 0);
  const dev = s.developer || s.author;
  return `<div class="pr-head">
    <div class="branches"><span class="br">${esc(s.head)}</span> → <span class="br">${esc(s.base)}</span>
      ${s.githubPr && s.githubPr.number ? `<a href="${esc(s.githubPr.url)}" class="ext" data-url="${esc(s.githubPr.url)}" title="${esc(s.githubPr.title || "")}">PR #${Number(s.githubPr.number)}${s.githubPr.state && s.githubPr.state !== "open" ? ` (${esc(s.githubPr.state)})` : ""}</a>` : ""}
      <span class="meta">${esc(short(s.headSha))} vs ${esc(short(s.baseSha))}${(s.round || 1) > 1 ? ` · review round ${s.round}` : ""}</span></div>
    <div class="meta">${(s.commits || []).length} commit(s) · ${files.length} file(s) reviewed · <span class="plus">+${adds}</span> <span class="minus">−${dels}</span> ·
      ${dev ? `changes by <b>${esc(dev.name)}</b> &lt;${esc(dev.email)}&gt;` : `changes by ${esc((s.authors || []).map((a) => a.name).join(", ") || "unknown")}`}</div>
  </div>`;
}

function followUpHtml(list, linked, carried) {
  if (!list || !list.length) return "";
  const notFixed = list.filter((p) => p.status === "not_fixed").length;
  const shown = carried ? list.filter((p) => p.status !== "not_fixed") : list;
  return `<h3>Follow-up on the previous review (${list.filter((p) => p.status === "fixed").length}/${list.length} fixed)</h3>
  ${carried && notFixed ? `<p class="hint"><span class="fu-tag">✗ Not fixed</span> ${notFixed} item(s) are still not fixed. They are listed with their details below, tagged "Not fixed".</p>` : ""}
  <ul class="follow">${shown
    .map((p) => `<li class="${p.status}"><b>${esc(FOLLOW_UP[p.status] || p.status)}</b> <span class="sev ${p.severity}">${esc(p.severity)}</span> ${esc(p.title)} ${locHtml(p, linked)}${p.note ? `<div class="fu-note">${esc(p.note)}</div>` : ""}</li>`)
    .join("")}</ul>`;
}

function filesHtml(s, linked) {
  const rows = s.files.map((f) => `<li>${linked && f.status !== "deleted" ? `<a href="#" class="loc" data-file="${esc(f.path)}" data-line="${(f.addedLines || [])[0] || 1}">${esc(f.path)}</a>` : `<code>${esc(f.path)}</code>`}
    <span class="meta">${esc(f.status)}${f.reviewed ? ` · <span class="plus">+${f.additions}</span> <span class="minus">−${f.deletions}</span>` : f.reason ? ` · not reviewed (${esc(f.reason)})` : ""}</span></li>`);
  const skipped = (s.skipped || []).map((k) => `<li><code>${esc(k.path)}</code> <span class="meta">not reviewed: ${esc(k.reason)}</span></li>`);
  return `<ul class="files">${[...rows, ...skipped].join("")}</ul>`;
}

function commitsHtml(commits) {
  return `<ul class="files">${(commits || [])
    .map((c) => `<li><code>${esc(short(c.sha))}</code> ${esc(c.subject)} <span class="meta">${esc(c.author || c.name)} · ${esc(new Date(c.date).toLocaleDateString())}</span></li>`)
    .join("")}</ul>`;
}

const STYLE = `
  body { font-family: var(--vscode-font-family, -apple-system, "Segoe UI", sans-serif); color: var(--vscode-foreground, #1f2328); background: var(--vscode-editor-background, #fff); padding: 12px 20px; line-height: 1.5; }
  body.export { max-width: 960px; margin: 0 auto; }
  h1 { font-size: 1.5em; margin: 8px 0 4px; } h3 { margin: 18px 0 6px; }
  .meta { opacity: .72; font-size: .86em; }
  .pr-head { margin-bottom: 10px; }
  .branches { font-size: 1.05em; font-weight: 600; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .br { font-family: var(--vscode-editor-font-family, Consolas, monospace); padding: 1px 8px; border-radius: 10px; border: 1px solid var(--vscode-panel-border, #d0d7de); }
  .plus { color: #1a7f37; font-weight: 600; } .minus { color: #d1242f; font-weight: 600; }
  .verdict { padding: 10px 14px; border-radius: 6px; font-weight: 600; margin: 10px 0; }
  .verdict.ok { background: rgba(46,160,67,.18); border-left: 4px solid #2ea043; }
  .verdict.warn { background: rgba(210,153,34,.18); border-left: 4px solid #d29922; }
  .verdict.bad { background: rgba(248,81,73,.18); border-left: 4px solid #f85149; }
  .note-box { white-space: pre-wrap; padding: 8px 12px; border-left: 3px solid var(--vscode-textLink-foreground, #0969da); background: var(--vscode-textCodeBlock-background, #f6f8fa); border-radius: 4px; margin: 6px 0; }
  .summary { margin: 6px 0 10px; }
  .counts span { margin-right: 14px; }
  .item { border: 1px solid var(--vscode-panel-border, #d0d7de); border-radius: 6px; margin: 8px 0; }
  .item.excluded { opacity: .55; }
  .item.excluded .title { text-decoration: line-through; }
  .item summary { cursor: pointer; padding: 8px 10px; display: flex; flex-wrap: wrap; gap: 6px 8px; align-items: center; }
  .item .body { padding: 0 14px 10px; overflow-wrap: anywhere; }
  .title { flex: 1 1 14em; min-width: 0; font-weight: 600; }
  .tag { font-size: .75em; padding: 1px 6px; border-radius: 4px; border: 1px solid var(--vscode-panel-border, #d0d7de); opacity: .85; white-space: nowrap; }
  .tag.reviewer { border-color: var(--vscode-textLink-foreground, #0969da); color: var(--vscode-textLink-foreground, #0969da); }
  .sev { font-size: .75em; font-weight: 700; text-transform: uppercase; padding: 2px 6px; border-radius: 4px; color: #fff; white-space: nowrap; }
  .sev.critical { background: #b62324; } .sev.high { background: #d1242f; } .sev.medium { background: #9a6700; } .sev.low { background: #57606a; }
  .who { font-size: .85em; opacity: .75; }
  .rnote { margin-top: 6px; }
  .rnote b { font-size: .9em; }
  pre { background: var(--vscode-textCodeBlock-background, #f6f8fa); padding: 8px; overflow-x: auto; border-radius: 4px; }
  code.loc, a.loc { font-family: var(--vscode-editor-font-family, Consolas, monospace); }
  a.loc { color: var(--vscode-textLink-foreground, #0969da); }
  .changes-label { margin: 10px 0 4px; font-weight: 600; }
  .diff { font-family: var(--vscode-editor-font-family, Consolas, monospace); font-size: .9em; border: 1px solid var(--vscode-panel-border, #d0d7de); border-radius: 4px; overflow-x: auto; }
  .diff .ln { display: flex; min-width: max-content; }
  .diff .no { flex: none; width: 3.5em; padding-right: 6px; text-align: right; opacity: .55; }
  .diff .sign { flex: none; width: 1.4em; text-align: center; font-weight: 700; }
  .diff .code { white-space: pre; padding-right: 10px; }
  .diff .del { background: var(--vscode-diffEditor-removedLineBackground, rgba(248,81,73,.18)); } .diff .del .sign { color: #d1242f; }
  .diff .add { background: var(--vscode-diffEditor-insertedLineBackground, rgba(46,160,67,.18)); } .diff .add .sign { color: #1a7f37; }
  .follow, .files { padding-left: 20px; } .follow li, .files li { margin: 4px 0; }
  .follow li.fixed b { color: #1a7f37; } .follow li.not_fixed b { color: #d1242f; }
  .fu-note { font-size: .88em; opacity: .8; }
  .fu-tag { font-size: .75em; font-weight: 700; padding: 1px 6px; border-radius: 4px; color: #d1242f; border: 1px solid #d1242f; white-space: nowrap; }
  .fu-still { border-left: 3px solid #d1242f; padding-left: 8px; }
  .item.focus { outline: 2px solid var(--vscode-focusBorder, #0969da); }
  textarea, select, input[type=number], input[type=text] { font-family: inherit; font-size: inherit; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border, #d0d7de)); border-radius: 3px; padding: 4px 6px; box-sizing: border-box; }
  textarea { width: 100%; resize: vertical; min-height: 2.4em; }
  .controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin: 8px 0 4px; font-size: .92em; }
  .decision-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 8px 0; }
  .decision-log { margin: 4px 0 10px; font-size: 12px; }
  .decision-log ul { margin: 4px 0 0; padding-left: 18px; }
  .bad-text { color: #f85149; }
  .warn-text { color: #d29922; }
  ul.usage { padding-left: 4px; list-style: none; font-size: 12px; } ul.usage li { margin: 3px 0; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0; }
  button.chip { border-radius: 12px; padding: 2px 10px; font-size: 12px; }
  #chatLog { margin: 8px 0; }
  .msg { border: 1px solid var(--vscode-panel-border, #d0d7de); border-radius: 6px; padding: 6px 10px; margin: 6px 0; }
  .msg.user { background: var(--vscode-editor-inactiveSelectionBackground, rgba(127,127,127,.12)); margin-left: 24px; }
  .msg.user .text { white-space: pre-wrap; }
  .msg.error { border-color: #f85149; }
  .msg .who { font-size: 11px; opacity: .7; margin-bottom: 2px; }
  .msg .md p { margin: 4px 0; } .msg .md .md-h { font-weight: 600; margin-top: 8px; }
  .msg .md pre { overflow-x: auto; padding: 6px; background: var(--vscode-textCodeBlock-background, rgba(127,127,127,.12)); }
  .points { border-top: 1px dashed var(--vscode-panel-border, #d0d7de); margin-top: 6px; padding-top: 4px; }
  .point { margin: 6px 0; } .point-text { white-space: pre-wrap; margin: 2px 0 4px; font-size: 12px; }
  .chat-actions { display: flex; gap: 6px; margin: 6px 0 12px; }
  .story .chat-actions { flex-wrap: wrap; align-items: center; margin: 4px 0 8px; }
  .tracker-row { flex-wrap: wrap; align-items: center; }
  .chat-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
  .chat-head h3 { margin-bottom: 6px; }
  .all-stories { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 6px 0 10px; }
  .tracker-status { font-size: .85em; padding: 2px 8px; border-radius: 10px; border: 1px solid var(--vscode-panel-border, #d0d7de); overflow-wrap: anywhere; }
  .st-field { margin: 8px 0; } .st-text { white-space: pre-wrap; overflow-wrap: anywhere; font-size: .92em; }
  .st-comment { border-left: 3px solid var(--vscode-panel-border, #d0d7de); padding: 2px 8px; margin: 6px 0; }
  ul.st-subs { list-style: none; padding-left: 4px; margin: 4px 0; }
  .stories-line { margin: 6px 0; }
  .msg.breaks { border-color: #f85149; }
  .verdict { font-weight: 600; } .verdict.breaks { color: #f85149; } .verdict.works { color: #3fb950; } .verdict.unclear { color: #d29922; }
  .post-summary { border-top: 1px dashed #f85149; margin-top: 8px; padding-top: 6px; }
  .post-summary p { margin: 4px 0; } .post-summary .chat-actions { margin: 6px 0 2px; }
  .post-summary.done { border-top-color: #3fb950; color: #3fb950; font-size: 12px; }
  .post-summary.skipped, .post-summary.optional { border-top-color: var(--vscode-panel-border, #d0d7de); }
  .post-summary.optional { display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; justify-content: space-between; }
  .chat-summary-add { margin: 8px 0; padding: 6px 0; border-top: 1px dashed var(--vscode-panel-border, #d0d7de); }
  .chat-summary { border: 1px solid var(--vscode-panel-border, #d0d7de); border-left: 3px solid #58a6ff; border-radius: 4px; padding: 8px; margin: 8px 0; }
  .chat-summary input.cs-title { width: 100%; font-weight: 600; box-sizing: border-box; }
  .chat-summary textarea.cs-text { width: 100%; box-sizing: border-box; margin: 6px 0; }
  .chat-summary ol, .chat-summary-report ol { margin: 4px 0; padding-left: 20px; }
  .chat-summary-report { border-left: 3px solid #58a6ff; padding: 2px 10px; margin: 8px 0; }
  .chat-summary-report h4 { margin: 6px 0; }
  .small-link { font-size: .82em; margin-right: 6px; color: #3fb950; }
  .summary-preview { font-size: 12px; margin: 4px 0; } .summary-preview > summary { cursor: pointer; }
  .spinner { display: inline-block; width: 10px; height: 10px; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: spin 1s linear infinite; vertical-align: -1px; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .add-comment { border: 1px dashed var(--vscode-panel-border, #d0d7de); border-radius: 6px; padding: 8px 12px; margin: 8px 0; }
  .add-comment .row { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 6px; }
  .add-comment .row > * { flex: 1 1 8em; }
  .add-comment #cLine { flex: 0 0 6em; } .add-comment #cSev { flex: 0 0 8em; }
  button { padding: 5px 12px; border: none; border-radius: 3px; cursor: pointer; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button.small { padding: 1px 8px; font-size: .82em; }
  .actions { position: sticky; bottom: 0; background: var(--vscode-editor-background); padding: 10px 0; display: flex; flex-wrap: wrap; gap: 8px; border-top: 1px solid var(--vscode-panel-border); margin-top: 16px; }
  .hint { font-size: .85em; opacity: .75; }
  .done-row { font-size: .9em; }
  .item.done { opacity: .6; } .item.done .title { text-decoration: line-through; }
  .progress { font-weight: 600; margin: 6px 0; }
  @page { size: A4; margin: 14mm 12mm; }
  @media print { body { padding: 0; font-size: 11pt; } * { -webkit-print-color-adjust: exact; print-color-adjust: exact; } .item { break-inside: avoid; } pre, .diff .code { white-space: pre-wrap; word-break: break-word; } summary { list-style: none; } summary::-webkit-details-marker { display: none; } }
`;

function page(title, body, { webview, nonce, script, cls } = {}) {
  const csp = webview
    ? `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">`
    : `<meta name="viewport" content="width=device-width, initial-scale=1">`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">${csp}<title>${esc(title)}</title><style>${STYLE}</style></head>
<body class="${cls || ""}">${body}${script ? `<script nonce="${nonce}">${script}</script>` : ""}</body></html>`;
}

/** The report for the developer: exported file (mode "export") or the developer's panel (mode "developer"). */
function renderReport(r, { mode, webview, done } = {}) {
  const dev = mode === "developer";
  const nonce = crypto.randomBytes(16).toString("hex");
  const c = r.counts;
  const items = r.items
    .map((it, i) => `<details class="item${dev && done.has(it.id) ? " done" : ""}" open data-id="${esc(it.id)}">
      <summary><span class="sev ${it.severity}">${esc(it.severity)}</span><span>${i + 1}.</span><span class="title">${esc(it.title)}</span>
        ${notFixedTag(it)}<span class="tag${it.source === "reviewer" || it.category === "reviewer" ? " reviewer" : ""}">${it.source === "reviewer" || it.category === "reviewer" ? "reviewer" : esc(String(it.category).replace(/_/g, " "))}</span></summary>
      <div class="body">
        ${dev ? `<label class="done-row"><input type="checkbox" class="done" data-id="${esc(it.id)}"${done.has(it.id) ? " checked" : ""}> Done</label> · ` : ""}${locHtml(it, dev)}
        ${it.changedBy ? `<span class="who"> · changed by ${esc(it.changedBy)}</span>` : ""}
        ${notFixedNote(it)}
        <p>${esc(it.description)}</p>
        ${it.recommendation ? `<p><strong>What to change:</strong> ${esc(it.recommendation)}</p>` : ""}
        ${it.reviewerNote ? `<div class="rnote"><b>Reviewer's note:</b><div class="note-box">${esc(it.reviewerNote)}</div></div>` : ""}
        ${it.rule ? `<p class="hint">Rule: ${esc(it.rule)}</p>` : ""}
        ${changeHtml(it)}
      </div></details>`)
    .join("");
  const doneCount = dev ? r.items.filter((it) => done.has(it.id)).length : 0;
  const body = `
  <h1>Pull request review</h1>
  ${prHeaderHtml(r)}
  <p class="meta">Reviewed ${esc(new Date(r.reviewedAt).toLocaleString())} by ${esc(r.reviewer)} with Claude (${esc(r.model)}, effort ${esc(r.effort)}) · ${esc(r.repository)}</p>
  <div class="verdict ${DECISIONS[r.decision][1]}">${DECISIONS[r.decision][0]}</div>
  ${(r.stories || []).length ? `<p class="stories-line"><b>User stor${r.stories.length > 1 ? "ies" : "y"}:</b> ${r.stories.map((x) => `<a href="${esc(x.url)}"${dev ? ` class="ext" data-url="${esc(x.url)}"` : ""}>${esc(tracker.storyLabel(x))}</a>${x.status ? ` (${esc(x.status)})` : ""}`).join(" · ")}</p>` : ""}
  ${r.generalNote ? `<div class="note-box">${esc(r.generalNote)}</div>` : ""}
  ${r.summary ? `<p class="summary"><b>Summary:</b> ${esc(r.summary)}</p>` : ""}
  <div class="counts"><span>🔴 Critical: <b>${c.critical}</b></span><span>🟠 High: <b>${c.high}</b></span><span>🟡 Medium: <b>${c.medium}</b></span><span>⚪ Low: <b>${c.low}</b></span></div>
  ${dev ? `<div class="progress" id="progress">${doneCount} of ${r.items.length} done</div>` : ""}
  <h3>To change (${r.items.length})</h3>
  ${items || "<p>Nothing to change. 🎉</p>"}
  ${reportChatSummariesHtml(r)}
  ${followUpHtml(r.followUp, dev, r.carriedFollowUp)}
  <h3>Files changed</h3>${filesHtml(r, false)}
  ${r.instructions ? `<p class="meta"><b>Review instructions:</b> ${esc(r.instructions)}</p>` : ""}
  <p class="meta"><b>Rules:</b> ${esc(r.rules || "")}${r.excludedCount ? ` · ${r.excludedCount} Claude finding(s) were reviewed and left out by the reviewer.` : ""}</p>`;
  const script = dev
    ? `const vscode = acquireVsCodeApi();
  document.addEventListener("click", (e) => {
    const a = e.target.closest("a.loc");
    if (a) { e.preventDefault(); vscode.postMessage({ type: "open", file: a.dataset.file, line: Number(a.dataset.line) }); }
    const ext = e.target.closest("a.ext");
    if (ext) { e.preventDefault(); vscode.postMessage({ type: "openUrl", url: ext.dataset.url }); }
  });
  document.querySelectorAll("input.done").forEach((b) => b.addEventListener("change", () => {
    b.closest("details").classList.toggle("done", b.checked);
    vscode.postMessage({ type: "done", id: b.dataset.id, value: b.checked });
  }));
  window.addEventListener("message", (e) => {
    if (e.data && e.data.type === "progress") document.getElementById("progress").textContent = e.data.done + " of " + e.data.total + " done";
  });`
    : "";
  return page(`PR review: ${r.head} → ${r.base}`, body, { webview, nonce, script, cls: dev ? "" : "export" });
}

function reportChatSummariesHtml(r) {
  const list = r.chatSummaries || [];
  if (!list.length) return "";
  return `<h3>Chat summary</h3>
  <p class="hint">What the reviewer checked with Claude about these changes.</p>
  ${list.map((cs) => `<div class="chat-summary-report"><h4>💬 ${esc(cs.title)}</h4><div class="md">${mdToHtml(cs.text)}</div>
    ${(cs.questions || []).length ? `<details class="hint"><summary>Questions covered (${cs.questions.length})</summary><ol>${cs.questions.map((q) => `<li>${esc(q.text)}${VERDICT_TEXT[q.status] ? ` — ${VERDICT_TEXT[q.status]}` : ""}</li>`).join("")}</ol></details>` : ""}</div>`).join("")}`;
}

function renderMarkdown(r, { forPr = false } = {}) {
  // forPr: posted on the pull request, which everyone with access to the repository reads: names, no email addresses.
  const who = (p) => (forPr ? personName(p) : p);
  const one = (s) => String(s || "").replace(/\r?\n/g, " ");
  const c = r.counts;
  const out = [
    `# Pull request review: \`${r.head}\` → \`${r.base}\``,
    "",
    `- **Decision:** ${DECISIONS[r.decision][0]}`,
    `- **Reviewed:** ${new Date(r.reviewedAt).toLocaleString()} by ${who(r.reviewer)} (Claude ${r.model}, effort ${r.effort})`,
    `- **Changes by:** ${r.developer ? (forPr ? r.developer.name : `${r.developer.name} <${r.developer.email}>`) : r.authors.map((a) => a.name).join(", ")}`,
    `- **Commits:** ${r.commits.length} · **Files reviewed:** ${r.files.filter((f) => f.reviewed).length} · \`${short(r.headSha)}\` vs \`${short(r.baseSha)}\`${r.round > 1 ? ` · review round ${r.round}` : ""}`,
    "",
    `| Critical | High | Medium | Low |`,
    `|---|---|---|---|`,
    `| ${c.critical} | ${c.high} | ${c.medium} | ${c.low} |`,
    ""
  ];
  if (r.generalNote) out.push("> " + r.generalNote.replace(/\r?\n/g, "\n> "), "");
  if ((r.stories || []).length) out.push(`**User stor${r.stories.length > 1 ? "ies" : "y"}:** ${r.stories.map((x) => `[${tracker.storyLabel(x).replace(/[[\]]/g, "")}](${x.url})${x.status ? ` (${x.status})` : ""}`).join(" · ")}`, "");
  if (r.summary) out.push(`**Summary:** ${r.summary}`, "");
  out.push(`## To change (${r.items.length})`, "");
  if (!r.items.length) out.push("Nothing to change.", "");
  r.items.forEach((it, i) => {
    out.push(
      `### ${i + 1}. [${it.severity.toUpperCase()}] ${one(it.title)}${it.source === "reviewer" ? " _(reviewer)_" : ""}${it.followUp ? " — ✗ Not fixed" : ""}`,
      "",
      `- **Location:** \`${where(it)}\`${it.changedBy ? ` · changed by ${who(it.changedBy)}` : ""}`,
      ...(it.followUp && it.followUp.note ? [`- **Still not fixed:** ${one(it.followUp.note)}`] : []),
      "",
      it.description,
      ""
    );
    if (it.recommendation) out.push(`**What to change:** ${it.recommendation}`, "");
    if (it.reviewerNote) out.push(`**Reviewer's note:** ${it.reviewerNote}`, "");
    if (it.change) {
      const rows = H.lineDiff(H.toLines(it.change.original), it.change.replacement === "" ? [] : H.toLines(it.change.replacement), it.change.startLine);
      out.push(H.fenced(rows.map((l) => `${{ del: "-", add: "+", ctx: " " }[l.type]} ${l.text}`).join("\n"), it.file, "diff"), "");
    } else if (it.suggestedCode) out.push(H.fenced(it.suggestedCode, it.file), "");
  });
  if ((r.chatSummaries || []).length) {
    out.push("## Chat summary", "");
    r.chatSummaries.forEach((cs) => {
      out.push(`### 💬 ${one(cs.title)}`, "", cs.text, "");
      if ((cs.questions || []).length) {
        out.push("<details><summary>Questions covered</summary>", "", ...cs.questions.map((q, i) => `${i + 1}. ${one(q.text)}${VERDICT_TEXT[q.status] ? ` — ${VERDICT_TEXT[q.status]}` : ""}`), "", "</details>", "");
      }
    });
  }
  if (r.followUp.length) {
    const nf = r.followUp.filter((p) => p.status === "not_fixed").length;
    out.push(`## Follow-up on the previous review (${r.followUp.filter((p) => p.status === "fixed").length}/${r.followUp.length} fixed)`, "");
    if (r.carriedFollowUp && nf) out.push(`${nf} item(s) are still not fixed and are listed under "To change", marked "✗ Not fixed".`, "");
    (r.carriedFollowUp ? r.followUp.filter((p) => p.status !== "not_fixed") : r.followUp).forEach((p) => out.push(`- ${FOLLOW_UP[p.status] || p.status}: [${p.severity.toUpperCase()}] ${one(p.title)} (\`${where(p)}\`)${p.note ? ` — ${one(p.note)}` : ""}`));
    out.push("");
  }
  out.push("## Files changed", "", ...r.files.map((f) => `- \`${f.path}\` (${f.status}${f.reviewed ? `, +${f.additions} −${f.deletions}` : f.reason ? `, not reviewed: ${f.reason}` : ""})`), "");
  if (r.excludedCount) out.push(`_${r.excludedCount} Claude finding(s) were reviewed and left out by the reviewer._`, "");
  return out.join("\n");
}

/** The reviewer's interactive panel. */
/** Decisions recorded for this review, newest first. */
function decisionLogHtml(s) {
  const log = [...(s.decisionLog || [])].reverse();
  if (!log.length) {
    return `<p class="hint">Decision not recorded yet. <b>Record Decision</b> or <b>Send to Developer</b> saves it on commit ${esc(short(s.headSha))} and shares it, so the developer sees it in VS Code.</p>`;
  }
  const changed = log[0].decision !== s.decision;
  const rows = log
    .map((e) => `<li>${esc(decisionLabel(e.decision))} · ${esc(personName(e.by))} · ${esc(new Date(e.at).toLocaleString())} · commit <code>${esc(short(e.headSha))}</code> · ${
      e.shared ? `shared to ${esc(e.remote)}` : e.remote ? `<span class="bad-text">not shared (${esc(String(e.error || "").split("\n")[0].slice(0, 120))})</span>` : "this repository only"
    }</li>`)
    .join("");
  return `<div class="decision-log"><b>Recorded decisions</b>${changed ? ` <span class="hint">· your current choice isn't recorded yet</span>` : ""}<ul>${rows}</ul></div>`;
}

function renderReviewPanel(webview, s, view = {}) {
  const nonce = crypto.randomBytes(16).toString("hex");
  const items = reportItems(s);
  const c = counts(items);
  const sorted = s.findings.slice().sort((a, b) => (a.excluded - b.excluded) || SEV_ORDER[sevOf(a)] - SEV_ORDER[sevOf(b)] || (Boolean(b.followUp) - Boolean(a.followUp)));
  const sevSelect = (f) => `<select class="sev-pick" data-id="${f.id}">${core.SEVERITIES.map((v) => `<option value="${v}"${sevOf(f) === v ? " selected" : ""}>${v}${v === f.severity ? " (Claude)" : ""}</option>`).join("")}</select>`;
  const findings = sorted
    .map((f) => `<details class="item${f.excluded ? " excluded" : ""}" id="f${f.id}"${f.excluded ? "" : " open"}>
      <summary><span class="sev ${sevOf(f)}">${esc(sevOf(f))}</span><span class="title">${esc(f.title)}</span>
        ${notFixedTag(f)}<span class="tag${f.category === "reviewer" ? " reviewer" : ""}">${esc(f.category.replace(/_/g, " "))}</span>${f.unchangedCode
          ? `<span class="tag" title="This is about code the pull request doesn't change (more than 2 lines from any changed line), so it was left out of the report. Tick it to include it.">unchanged code</span>`
          : f.onChangedLine ? "" : `<span class="tag" title="The cited line isn't one of the changed lines">near change</span>`}</summary>
      <div class="body">
        ${locHtml(f, true)}${f.changedBy ? `<span class="who"> · changed by ${esc(f.changedBy)}</span>` : ""}
        ${notFixedNote(f)}
        <p>${esc(f.description)}</p>
        ${f.recommendation ? `<p><strong>What to change:</strong> ${esc(f.recommendation)}</p>` : ""}
        ${f.ruleText ? `<p class="hint">Severity set by rule: ${esc(f.ruleText)}</p>` : ""}
        ${changeHtml({ change: f.fixStartLine > 0 && f.originalCode ? { startLine: f.fixStartLine, original: f.originalCode, replacement: f.replacementCode } : null, suggestedCode: f.suggestedCode })}
        <div class="controls">
          <label><input type="checkbox" class="include" data-id="${f.id}"${f.excluded ? "" : " checked"}> Include in the developer's report</label>
          <label>Severity ${sevSelect(f)}</label>
        </div>
        <textarea class="note" data-id="${f.id}" rows="2" placeholder="Your note to the developer (optional): e.g. agree, use the existing AccountSelector instead">${esc(f.note || "")}</textarea>
      </div></details>`)
    .join("");
  const comments = (s.comments || [])
    .map((cm) => `<div class="item"><summary style="cursor:default"><span class="sev ${cm.severity}">${esc(cm.severity)}</span><span class="title">${esc(cm.title)}</span><span class="tag reviewer">${cm.fromChat ? "chat summary" : "your comment"}</span>
      ${cm.github
        ? `<a href="#" class="ext small-link" data-url="${esc(cm.github.url)}" title="Open the comment on GitHub">✓ On PR #${Number(cm.github.number)}</a>`
        : `<button class="small post-pr" data-id="${cm.id}" title="Post this comment on the GitHub pull request, so the developer sees it there">↗ Post on PR</button>`}
      <button class="small del-comment" data-id="${cm.id}">✕ Delete</button></summary>
      <div class="body">${locHtml(cm, true)}${cm.changedBy ? `<span class="who"> · changed by ${esc(cm.changedBy)}</span>` : ""}<div class="note-box">${esc(cm.text)}</div></div></div>`)
    .join("");
  const fileOptions = s.files.filter((f) => f.reviewed).map((f) => `<option value="${esc(f.path)}">${esc(f.path)}</option>`).join("");
  const sent = (s.sent || []).length ? s.sent[s.sent.length - 1] : null;

  const body = `
  ${prHeaderHtml(s)}
  <p class="meta">Claude reviewed only the changed lines (${esc(s.model)}, effort ${esc(s.effort)}) · ${esc(new Date(s.reviewedAt).toLocaleString())}
    ${sent ? ` · last shared ${esc(new Date(sent.at).toLocaleString())} (${esc(sent.via)}${sent.to ? ` to ${esc(sent.to)}` : ""})` : " · not sent to the developer yet"}</p>
  ${s.summary ? `<p class="summary"><b>Claude's summary:</b> ${esc(s.summary)}</p>` : ""}
  <div class="decision-row"><b>Your decision:</b>
    <select id="decision">${Object.entries(DECISIONS).map(([k, v]) => `<option value="${k}"${s.decision === k ? " selected" : ""}>${v[0]}</option>`).join("")}</select>
    <button id="record" title="Save your decision on this commit and share it through the git remote, so the developer sees it in VS Code">📌 Record Decision</button>
    <span class="hint">Claude suggested: ${esc(DECISIONS[s.verdict][0])}</span></div>
  ${decisionLogHtml(s)}
  <textarea id="generalNote" rows="3" placeholder="Overall message to the developer (optional)">${esc(s.generalNote || "")}</textarea>
  <div class="counts" style="margin-top:8px">In the report: <span>🔴 <b>${c.critical}</b></span><span>🟠 <b>${c.high}</b></span><span>🟡 <b>${c.medium}</b></span><span>⚪ <b>${c.low}</b></span>
    <span class="hint">${items.length} item(s) · ${s.findings.filter((f) => f.excluded).length} excluded</span></div>
  ${followUpHtml(s.followUp, true, s.carriedFollowUp)}
  ${usageHtml(s)}
  <h3>Claude's findings (${s.findings.length}${s.findings.some((f) => f.followUp) ? `, of which ${s.findings.filter((f) => f.followUp).length} not fixed from the previous review` : ""})</h3>
  <p class="hint">Click a location to see the change as a diff (${esc(s.base)} ↔ ${esc(s.head)}). Untick a finding to leave it out of the report.</p>
  ${findings || "<p>Claude found nothing to change in these lines. 🎉</p>"}
  <h3>Your comments (${(s.comments || []).length})</h3>
  ${comments}
  <div class="add-comment">
    <div class="row"><select id="cFile">${fileOptions}</select><input id="cLine" type="number" min="0" placeholder="Line"><select id="cSev">${["high", "medium", "low", "critical"].map((v) => `<option${v === "medium" ? " selected" : ""}>${v}</option>`).join("")}</select></div>
    <div class="row"><input id="cTitle" type="text" placeholder="Title (optional)"></div>
    <textarea id="cText" rows="2" placeholder="What should the developer change?"></textarea>
    <div style="margin-top:6px"><button id="cAdd">＋ Add comment</button> <span class="hint">Tip: right-click a line in the diff or in a file → "Add Comment to PR Review".</span></div>
  </div>
  ${storiesHtml(s)}
  ${chatSectionHtml(s)}
  <details><summary><b>Files (${s.files.length}) and commits (${(s.commits || []).length})</b></summary>
    ${filesHtml(s, true)}${commitsHtml(s.commits)}
    <p class="meta"><b>Rules:</b> ${esc(s.rulesUsed || "")} (team rules; personal overrides don't apply to PR reviews)${s.instructions ? ` · <b>Instructions:</b> ${esc(s.instructions)}` : ""}</p>
  </details>
  <div class="actions">
    <button class="primary" id="send">📤 Send to Developer</button>
    <button id="postReport" title="Post the review report as a comment on the GitHub pull request${s.githubReport && s.githubReport.round === (s.round || 1) ? " (updates the comment posted earlier)" : ""}">↗ ${s.githubReport && s.githubReport.round === (s.round || 1) ? `Update Report on PR #${Number(s.githubReport.number)}` : "Post Report on PR"}</button>
    <button id="goChat" title="Ask Claude about this pull request, e.g. whether it meets a requirement">💬 Ask Claude</button>
    <button id="download">⬇ Save Report</button>
    <button id="rereview" title="Review the branch again, e.g. after the developer pushed fixes. Checks whether the items sent last time are fixed.">↻ Re-review</button>
    <button id="close">Close</button>
  </div>`;

  const script = `
  const vscode = acquireVsCodeApi();
  const post = (m) => vscode.postMessage({ ...m, scrollY: window.scrollY });
  document.addEventListener("click", (e) => {
    const a = e.target.closest("a.loc");
    if (a) {
      e.preventDefault();
      const card = a.closest(".item");
      document.querySelectorAll(".item.focus").forEach((x) => x.classList.remove("focus"));
      if (card) { card.classList.add("focus"); if (card.id) vscode.setState({ ...(vscode.getState() || {}), focus: card.id }); }
      return vscode.postMessage({ type: "open", file: a.dataset.file, line: Number(a.dataset.line), scrollY: window.scrollY });
    }
    const del = e.target.closest("button.del-comment");
    if (del) { e.preventDefault(); return post({ type: "deleteComment", id: Number(del.dataset.id) }); }
    const toPr = e.target.closest("button.post-pr");
    if (toPr) { e.preventDefault(); toPr.disabled = true; toPr.textContent = "Posting…"; return post({ type: "postToPr", id: Number(toPr.dataset.id) }); }
    const ext = e.target.closest("a.ext");
    if (ext) { e.preventDefault(); return vscode.postMessage({ type: "openUrl", url: ext.dataset.url }); }
  });
  document.querySelectorAll("input.include").forEach((b) => b.addEventListener("change", () => post({ type: "include", id: Number(b.dataset.id), value: b.checked })));
  document.querySelectorAll("select.sev-pick").forEach((b) => b.addEventListener("change", () => post({ type: "severity", id: Number(b.dataset.id), value: b.value })));
  const debounce = (fn) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), 400); }; };
  document.querySelectorAll("textarea.note").forEach((t) => t.addEventListener("input", debounce(() => vscode.postMessage({ type: "note", id: Number(t.dataset.id), value: t.value }))));
  const gn = document.getElementById("generalNote");
  gn.addEventListener("input", debounce(() => vscode.postMessage({ type: "generalNote", value: gn.value })));
  document.getElementById("decision").onchange = (e) => post({ type: "decision", value: e.target.value });
  document.getElementById("cAdd").onclick = () => {
    const text = document.getElementById("cText").value;
    if (!text.trim()) return document.getElementById("cText").focus();
    post({ type: "addComment", file: document.getElementById("cFile").value, line: Number(document.getElementById("cLine").value) || 0,
      severity: document.getElementById("cSev").value, title: document.getElementById("cTitle").value, text });
  };
  // Chat
  const chatInput = document.getElementById("chatInput");
  const saved = vscode.getState() || {};
  if (saved.draft) chatInput.value = saved.draft;
  const keepDraft = () => vscode.setState({ ...(vscode.getState() || {}), draft: chatInput.value });
  chatInput.addEventListener("input", keepDraft);
  const sendChat = () => {
    const text = chatInput.value.trim();
    if (!text) return chatInput.focus();
    vscode.postMessage({ type: "chatSend", text });
    chatInput.value = "";
    keepDraft();
  };
  document.getElementById("chatSend").onclick = sendChat;
  chatInput.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendChat(); } });
  document.getElementById("chatStop").onclick = () => vscode.postMessage({ type: "chatStop" });
  document.querySelectorAll("textarea.cs-text").forEach((t) => t.addEventListener("input", debounce(() => vscode.postMessage({ type: "chatSummaryEdit", id: Number(t.dataset.id), field: "text", value: t.value }))));
  document.querySelectorAll("input.cs-title").forEach((t) => t.addEventListener("input", debounce(() => vscode.postMessage({ type: "chatSummaryEdit", id: Number(t.dataset.id), field: "title", value: t.value }))));
  document.querySelectorAll("button.new-chat").forEach((b) => (b.onclick = () => post({ type: "chatClear" })));
  document.getElementById("goChat").onclick = () => { document.getElementById("chat").scrollIntoView({ behavior: "smooth" }); chatInput.focus(); };
  document.addEventListener("click", (e) => {
    const chip = e.target.closest("button.chip");
    if (chip) { chatInput.value = chip.dataset.text; keepDraft(); chatInput.focus(); const i = chatInput.value.indexOf("<paste"); if (i >= 0) chatInput.setSelectionRange(i, chatInput.value.indexOf(">", i) + 1); return; }
    const add = e.target.closest("button.add-point");
    if (add) return post({ type: "chatAddPoint", msg: Number(add.dataset.msg), idx: Number(add.dataset.idx) });
    if (e.target.closest("button.add-chat-summary")) return vscode.postMessage({ type: "chatSummaryAdd" });
    const delCs = e.target.closest("button.del-chat-summary");
    if (delCs) return post({ type: "chatSummaryRemove", id: Number(delCs.dataset.id) });
    const yes = e.target.closest("button.post-yes");
    if (yes) { yes.disabled = true; return post({ type: "chatPostSummary", msg: Number(yes.dataset.msg) }); }
    const no = e.target.closest("button.post-no");
    if (no) return post({ type: "chatSkipSummary", msg: Number(no.dataset.msg) });
    if (e.target.closest("#checkAllStories")) { document.getElementById("chat").scrollIntoView({ behavior: "smooth" }); return vscode.postMessage({ type: "checkAllStories" }); }
    const chk = e.target.closest("button.check-story");
    if (chk) { document.getElementById("chat").scrollIntoView({ behavior: "smooth" }); return vscode.postMessage({ type: "checkStory", idx: Number(chk.dataset.idx) }); }
    const rf = e.target.closest("button.refresh-story");
    if (rf) { rf.disabled = true; rf.textContent = "Reading…"; return post({ type: "refreshStory", idx: Number(rf.dataset.idx) }); }
    const ul = e.target.closest("button.unlink-story");
    if (ul) return post({ type: "unlinkStory", idx: Number(ul.dataset.idx) });
  });
  window.addEventListener("message", (e) => {
    const m = e.data;
    if (!m || m.type !== "chat") return;
    const log = document.getElementById("chatLog");
    log.innerHTML = m.html;
    document.getElementById("chatSend").disabled = m.busy;
    document.getElementById("chatStop").hidden = !m.busy;
    document.querySelectorAll("button.new-chat").forEach((b) => (b.hidden = m.busy || !log.querySelector(".msg")));
    const last = log.lastElementChild;
    if (last) last.scrollIntoView({ block: "nearest", behavior: "smooth" });
  });
  for (const id of ["send", "postReport", "record", "download", "rereview", "close"]) document.getElementById(id).onclick = () => vscode.postMessage({ type: id });
  document.getElementById("linkStory").onclick = () => post({ type: "linkStory" });
  document.getElementById("manageTrackers").onclick = () => post({ type: "manageTrackers" });
  // Remember where the reviewer is, so a re-render, or the panel being hidden behind an editor and shown
  // again, doesn't jump back to the top. Only scrolling the reviewer does counts: while the panel is hidden,
  // VS Code resets its scroll position to 0, and that must not be remembered.
  let scrollT;
  const keepY = (y) => vscode.setState({ ...(vscode.getState() || {}), scrollY: y });
  window.addEventListener("scroll", () => {
    if (!document.hasFocus()) return;
    clearTimeout(scrollT);
    scrollT = setTimeout(() => keepY(window.scrollY), 150);
  });
  document.addEventListener("click", (e) => { if (e.target.closest("a.loc")) { clearTimeout(scrollT); keepY(window.scrollY); } }, true);
  const restore = () => {
    const y = Number((vscode.getState() || {}).scrollY) || 0;
    if (Math.abs(window.scrollY - y) > 2) window.scrollTo(0, y);
  };
  window.addEventListener("message", (e) => {
    if (!e.data || e.data.type !== "shown") return;
    restore();
    requestAnimationFrame(restore);
    setTimeout(restore, 60);
  });
  const st = vscode.getState() || {};
  const focused = st.focus && document.getElementById(st.focus);
  if (focused) focused.classList.add("focus");
  const y = ${view.scrollY !== undefined ? Number(view.scrollY) || 0 : "st.scrollY"};
  if (${view.scrollY !== undefined ? "true" : "false"}) keepY(y);
  if (y) window.scrollTo(0, y);
  ${view.anchor ? `{ const el = document.getElementById(${JSON.stringify(String(view.anchor))}); if (el) { el.scrollIntoView(); keepY(window.scrollY); } }` : ""}`;
  return page(`PR review: ${s.head} → ${s.base}`, body, { webview, nonce, script });
}

module.exports = { register };
