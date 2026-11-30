// Claude Review & Deploy — VS Code extension
// Click the rocket button (editor title / explorer right-click) on a Salesforce
// component: Claude reviews it against built-in best practices + your project
// rules + optional one-off instructions, lists the required optimizations, and
// then lets you deploy (or cancel) from the results panel.
//
// The review runs through the Claude Code CLI (`claude -p`), so it uses your
// existing Claude Code login — no Anthropic API key needed.

const vscode = require("vscode");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const { spawn } = require("child_process");
const core = require("./review-core");
const {
  CancelledError, GATE_FILE, resolveRulesPath, describeRules, componentOf, collectFiles,
  relPath, isInside, normPath, readGate, codeComponentsIn, isCodeComponent, inPackageDir
} = core;


const DEFAULT_RULES = `# Project Review Rules

<!--
This project's review rules. They are applied on top of the standard rules shipped with the extension
(run "Review & Deploy: View Standard Rules" to see them), and they override those rules for everyone
working on this project. Commit this file so the whole team shares it.
Text inside these comment markers is ignored.

There are three ways to override the standard rules:

1. Replace a whole section. Use the same heading as a section in the standard rules.
   Numbering and punctuation are ignored, so "## Naming & structure" replaces "## Part 3 — Naming & structure".
   Everything under your heading replaces that section. A heading with nothing under it removes the section.

2. Add or change individual rules. Write them above your first section heading, or under a heading that
   doesn't match a standard section (for example "## Project rules"). Where one conflicts with a standard
   rule, this project's rule wins.

3. Set a severity (and optionally category) for an issue, under a "## Severity rules" heading.
   One rule per line: - [severity] what to look for     or     - [severity | category] what to look for
   Severity is critical, high, medium or low.

Leave this file empty (or delete it) to use the standard rules as they are.
Each developer can still override these rules for their own reviews in .review-deploy/rules.local.md.
-->

## Project rules
`;

// ---------------------------------------------------------------------------

let gateStatusItem;
const gateDecorationsChanged = new vscode.EventEmitter();
const lastSaveWarning = new Map();

function activate(context) {
  gateStatusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  gateStatusItem.command = "reviewDeploy.showBlocked";
  gateStatusItem.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");

  const gateWatcher = vscode.workspace.createFileSystemWatcher(`**/${GATE_FILE}`);
  [gateWatcher.onDidCreate, gateWatcher.onDidChange, gateWatcher.onDidDelete].forEach((ev) =>
    context.subscriptions.push(ev(() => refreshGateUi()))
  );

  context.subscriptions.push(
    gateStatusItem,
    gateWatcher,
    vscode.window.onDidChangeActiveTextEditor(() => refreshGateUi()),
    gateDecorationsChanged,
    vscode.window.registerFileDecorationProvider({
      onDidChangeFileDecorations: gateDecorationsChanged.event,
      provideFileDecoration: (uri) => gateDecorationFor(uri)
    }),
    // Track edits since the last review: the component is held back from deploys until it's reviewed.
    vscode.workspace.onWillSaveTextDocument((e) => trackPendingBeforeSave(e.document)),
    vscode.workspace.onDidSaveTextDocument((doc) => onSaved(context, doc)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("reviewDeploy")) return;
      saveSettingsForCli();
      if (e.affectsConfiguration("reviewDeploy.requireReview") && !cfg().get("requireReview")) clearPending();
    }),
    vscode.workspace.registerTextDocumentContentProvider(FIX_SCHEME, {
      provideTextDocumentContent: (uri) => (fixDocs.get(uri.toString()) || {}).text || ""
    }),
    // "Apply Changes" button in the title bar of the suggested-fix diff editor
    vscode.commands.registerCommand("reviewDeploy.applyFix", (uri) => applyFix(uri)),
    vscode.commands.registerCommand("reviewDeploy.reviewAndDeploy", (uri, uris) =>
      reviewAndDeploy(context, uri, uris)
    ),
    vscode.commands.registerCommand("reviewDeploy.editRules", () => editRules()),
    vscode.commands.registerCommand("reviewDeploy.viewStandardRules", () => viewStandardRules()),
    vscode.commands.registerCommand("reviewDeploy.editOverrides", () => editOverrides()),
    vscode.commands.registerCommand("reviewDeploy.showBlocked", (uri) => showBlocked(context, uri)),
    // Same action, shown in the right-click menu only on blocked components (next to SFDX: Deploy)
    vscode.commands.registerCommand("reviewDeploy.showBlockedHere", (uri) => showBlocked(context, uri)),
    vscode.commands.registerCommand("reviewDeploy.installCliGate", () => installCliGate(context)),
    vscode.commands.registerCommand("reviewDeploy.markReviewed", () => markAllReviewed())
  );
  saveSettingsForCli();
  refreshInstalledCliGate(context);
  // Explain terminal deploys that .forceignore silently trimmed (sf only says "NothingToDeploy").
  // Needs VS Code 1.93+ shell integration; on older versions this is skipped.
  if (typeof vscode.window.onDidEndTerminalShellExecution === "function") {
    context.subscriptions.push(
      vscode.window.onDidEndTerminalShellExecution((e) => explainTerminalDeploy(context, e.execution))
    );
  }
  refreshGateUi();
}

function deactivate() {}

function cfg() {
  return vscode.workspace.getConfiguration("reviewDeploy");
}

function workspaceRoot() {
  const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  return folder ? folder.uri.fsPath : undefined;
}

/** Review settings from VS Code, in the form review-core and the sf CLI gate use. */
function reviewSettings() {
  const c = cfg();
  return {
    claudePath: core.claudeExecutable(c.get("claudePath")),
    model: c.get("model"),
    effort: c.get("effort"),
    rulesFile: c.get("rulesFile"),
    overrideRulesFile: c.get("overrideRulesFile"),
    useStandardRules: c.get("useStandardRules") !== false,
    blockingSeverities: c.get("blockingSeverities") || [],
    maxFiles: c.get("maxFiles"),
    requireReview: c.get("requireReview"),
    maxAutoReviewComponents: c.get("maxAutoReviewComponents")
  };
}

/** The sf CLI gate runs outside VS Code; give it this project's settings. */
function saveSettingsForCli() {
  const root = workspaceRoot();
  if (!root) return;
  try {
    core.saveProjectSettings(root, reviewSettings());
  } catch {
    /* the CLI gate falls back to defaults */
  }
}

function loadRules(root) {
  return core.loadRules(root, reviewSettings());
}

function blockingFindings(review) {
  return core.blockingFindings(review, cfg().get("blockingSeverities") || []);
}

function runReview(root, files, rules, instructions, dismissed, token) {
  return core.runReview(root, files, rules, instructions, dismissed, {
    ...reviewSettings(),
    onCancel: (fn) => token && token.onCancellationRequested(fn)
  });
}

async function editRules() {
  const root = workspaceRoot();
  if (!root) return vscode.window.showErrorMessage("Open a workspace first.");
  const rulesPath = path.join(root, cfg().get("rulesFile"));
  if (!fs.existsSync(rulesPath)) {
    fs.mkdirSync(path.dirname(rulesPath), { recursive: true });
    fs.writeFileSync(rulesPath, DEFAULT_RULES, "utf8");
  }
  const doc = await vscode.workspace.openTextDocument(rulesPath);
  vscode.window.showTextDocument(doc);
}

/** Open the standard rules shipped with the extension (read-only: edits would be lost on update). */
async function viewStandardRules() {
  if (!fs.existsSync(core.STANDARD_RULES_FILE)) {
    return vscode.window.showErrorMessage("This version of the extension has no standard rules file.");
  }
  const uri = vscode.Uri.file(core.STANDARD_RULES_FILE);
  await vscode.commands.executeCommand("markdown.showPreview", uri).then(undefined, async () => {
    const doc = await vscode.workspace.openTextDocument(uri);
    vscode.window.showTextDocument(doc, { preview: true });
  });
  if (!cfg().get("useStandardRules")) {
    vscode.window.showInformationMessage("Standard rules are turned off for this workspace (reviewDeploy.useStandardRules).");
  }
}

async function editOverrides() {
  const root = workspaceRoot();
  if (!root) return vscode.window.showErrorMessage("Open a workspace first.");
  const overridePath = resolveRulesPath(root, cfg().get("overrideRulesFile"));
  if (!overridePath) {
    return vscode.window.showErrorMessage("Set reviewDeploy.overrideRulesFile to the path of your personal rules file.");
  }
  if (!fs.existsSync(overridePath)) {
    fs.mkdirSync(path.dirname(overridePath), { recursive: true });
    fs.writeFileSync(overridePath, DEFAULT_OVERRIDES, "utf8");
  }
  const doc = await vscode.workspace.openTextDocument(overridePath);
  vscode.window.showTextDocument(doc);
}

// --- Rules: team file + personal overrides ----------------------------------

const DEFAULT_OVERRIDES = `# My Rule Overrides

<!--
Your personal review rules. They override the standard rules and the project rules (.review-deploy/rules.md)
in your reviews only.
Keep this file out of source control so your teammates' reviews are unaffected.
Text inside these comment markers is ignored.

There are two ways to override:

1. Replace a whole section. Use the same heading as a section in the team rules file.
   Numbering and punctuation are ignored, so "## Naming & structure" replaces "## Part 3 — Naming & structure".
   Everything under your heading replaces that section. A heading with nothing under it removes the section.

2. Add or change individual rules. Write them above your first section heading, or under a heading that doesn't
   match a team section (for example "## Other overrides"). Where one conflicts with a team rule, yours wins,
   and Claude won't report violations of the team rule it replaces.
   Anything below a matching heading belongs to that section, up to the next heading.

3. Set your own severity (and optionally category) for an issue, under a "## Severity rules" heading.
   One rule per line: - [severity] what to look for     or     - [severity | category] what to look for
   Severity is critical, high, medium or low. Category is any word you like (for example logging).
   Claude checks every rule, and the extension then sets that severity and category on the finding.
   Your severity rules win over team severity rules for the same issue. Severities listed in
   reviewDeploy.blockingSeverities (critical, high, medium by default) block deployment.

Example:

- System.debug is allowed in test classes.

## Naming & structure
- Apex classes use PascalCase with a functional suffix: AccountService, AccountSelector, AccountTriggerHandler.
- LWC folders use camelCase with no namespace prefix.

## Severity rules
- [high] System.debug statement left in Apex code
- [critical | security] Hard-coded password, token or API key
- [low | naming] Variable name that doesn't follow camelCase
-->
`;

// --- Component resolution --------------------------------------------------

/** Turn the clicked resource(s) into the deployable source paths. */
function resolveDeployPaths(uri, uris) {
  let targets = [];
  if (Array.isArray(uris) && uris.length) targets = uris.map((u) => u.fsPath);
  else if (uri && uri.fsPath) targets = [uri.fsPath];
  else if (vscode.window.activeTextEditor) targets = [vscode.window.activeTextEditor.document.uri.fsPath];

  const result = new Set();
  for (const target of targets) componentOf(target).paths.forEach((p) => result.add(p));
  return [...result].filter((p) => fs.existsSync(p));
}


// --- Main command ----------------------------------------------------------

async function reviewAndDeploy(context, uri, uris, presetInstructions, dismissed = []) {
  const root = workspaceRoot();
  if (!root) return vscode.window.showErrorMessage("Open your Salesforce DX project folder first.");

  const deployPaths = resolveDeployPaths(uri, uris);
  if (!deployPaths.length) return vscode.window.showErrorMessage("Select a component file or folder to review.");

  const { files, skipped } = collectFiles(deployPaths, cfg().get("maxFiles"));
  if (!files.length) return vscode.window.showErrorMessage("No reviewable source files found in the selection.");
  if (skipped.length) {
    const go = await vscode.window.showWarningMessage(
      `${skipped.length} file(s) will NOT be reviewed:\n${skipped.slice(0, 5).join("\n")}`,
      { modal: true },
      "Continue"
    );
    if (go !== "Continue") return;
  }

  let instructions = presetInstructions;
  if (instructions === undefined && cfg().get("askForInstructions")) {
    instructions = await vscode.window.showInputBox({
      title: "Claude Review & Deploy",
      prompt: "Extra review instructions for this run (optional) — press Enter to skip",
      placeHolder: "e.g. focus on performance for 10k records; check accessibility",
      ignoreFocusOut: true
    });
    if (instructions === undefined) return; // Esc = cancel
  }

  const names = deployPaths.map((p) => path.basename(p)).join(", ");
  const rules = loadRules(root);
  if (rules.invalidSeverityRules.length) {
    vscode.window.showWarningMessage(
      `Ignored ${rules.invalidSeverityRules.length} severity rule line(s) not in the form "- [high] what to look for" ` +
        `or "- [high | category] what to look for": ${rules.invalidSeverityRules.slice(0, 3).join(" · ")}`
    );
  }
  // Fingerprint the code before Claude sees it, so later edits show up as "changed since review".
  const snapshot = core.snapshotPaths(root, deployPaths);
  let review;
  try {
    review = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Claude is reviewing ${names}…`,
        cancellable: true
      },
      (_progress, token) => runReview(root, files, rules, instructions, dismissed, token)
    );
  } catch (err) {
    return handleError(err);
  }

  const state = {
    root, deployPaths, files, instructions, review, uri, uris, dismissed, snapshot,
    rulesUsed: describeRules(rules),
    reviewedAt: new Date(),
    model: cfg().get("model"),
    effort: cfg().get("effort")
  };
  updateGate(state);
  showResultsPanel(context, state);
  if (blockingFindings(review).length) offerCliGateOnce(context);
}

/**
 * Review code components automatically because they're about to be deployed (deploy-on-save, or
 * "Review now" on a component held back for review). No prompts; findings dismissed earlier are remembered.
 * Returns the review state, or undefined if it failed or was cancelled.
 */
async function reviewForDeploy(root, comps, title) {
  const deployPaths = comps.flatMap((c) => c.paths);
  const { files } = collectFiles(deployPaths, cfg().get("maxFiles"));
  if (!files.length) return undefined;
  const rules = loadRules(root);
  const dismissed = core.dismissedFor(root, readGate(root), comps);
  const snapshot = core.snapshotOf(root, comps);
  let review;
  try {
    review = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title, cancellable: true },
      (_progress, token) => runReview(root, files, rules, "", dismissed, token)
    );
  } catch (err) {
    handleError(err);
    return undefined;
  }
  const uri = vscode.Uri.file(comps[0].paths[0]);
  const state = {
    root, deployPaths, files, instructions: "", review, uri, uris: undefined, dismissed, snapshot,
    rulesUsed: describeRules(rules),
    reviewedAt: new Date(),
    model: cfg().get("model"),
    effort: cfg().get("effort")
  };
  updateGate(state);
  return state;
}

async function handleError(err) {
  if (err instanceof CancelledError) return;
  const msg = String(err && err.message ? err.message : err);
  if (msg === "CLAUDE_NOT_FOUND") {
    return vscode.window.showErrorMessage(
      "Claude Code CLI not found. Install Claude Code, or set 'reviewDeploy.claudePath' to the full path of claude.exe."
    );
  }
  if (/log ?in|not logged|authenticat|\/login/i.test(msg)) {
    return vscode.window.showErrorMessage(
      "Claude Code is not signed in. Run `claude` in a terminal and sign in, then try again."
    );
  }
  vscode.window.showErrorMessage(`Review failed: ${msg}`);
}

// --- Deploy ----------------------------------------------------------------

/** Components of a review whose code has changed since Claude reviewed it. */
function changedSinceReview(root, snapshot) {
  return Object.values(snapshot || {})
    .filter((s) => fs.existsSync(s.comp.paths[0]) && core.componentHash(root, s.comp) !== s.hash)
    .map((s) => s.comp);
}

/** Deploy from the results panel. Returns "changed" if the code changed since the review (re-review first). */
async function deploy(root, deployPaths, snapshot) {
  if (changedSinceReview(root, snapshot).length) return "changed";
  // The gate file is the single source of truth, shared with .forceignore and the sf CLI hook.
  const blocked = blockedEntriesFor(root, deployPaths).filter((e) => !e.pending);
  if (blocked.length) {
    const all = blocked.flatMap((e) => e.findings);
    vscode.window.showErrorMessage(
      `Deployment blocked: ${describeCounts(all)} optimization(s) must be fixed first.`,
      {
        modal: true,
        detail:
          blocked
            .map((e) => `${e.name}:\n${e.findings.map((f) => `  • [${f.severity.toUpperCase()}] ${f.title} (${f.file}${f.line > 0 ? `:${f.line}` : ""})`).join("\n")}`)
            .join("\n\n") +
          "\n\nFix them and click Re-review, or dismiss findings that don't apply. Only low findings can be deployed."
      }
    );
    return false;
  }
  const quote = (s) => `"${s.replace(/"/g, '\\"')}"`;
  const sourceDirs = deployPaths.map((p) => `--source-dir ${quote(p)}`).join(" ");
  const org = cfg().get("targetOrg");
  const cmd = `sf project deploy start ${sourceDirs}${org ? ` --target-org ${quote(org)}` : ""}`;

  const terminal =
    vscode.window.terminals.find((t) => t.name === "Claude Review & Deploy") ||
    vscode.window.createTerminal("Claude Review & Deploy");
  terminal.show();
  terminal.sendText(cmd);
  return true;
}

// --- Deploy gate -----------------------------------------------------------
//
// Components with unresolved blocking findings are recorded in GATE_FILE. That file drives:
//   - this extension's Deploy button (refuses to deploy)
//   - a managed section of .forceignore (stops the Salesforce Extensions' deploy, deploy-on-save
//     and any sf CLI deploy from including the component)
//   - the optional sf CLI plugin in ./sf-deploy-gate (stops `sf project deploy start` with a clear message)
// A re-review without blocking findings, or dismissing them, removes the component from the gate.


function describeCounts(findings) {
  const counts = severityCounts(findings);
  return Object.keys(counts)
    .filter((s) => counts[s])
    .map((s) => `${counts[s]} ${s}`)
    .join(", ");
}


/** Record a review (or a dismiss/restore) in the gate file, and refresh .forceignore and the UI. */
function updateGate(state) {
  const { root } = state;
  try {
    const gate = readGate(root);
    core.recordReview(root, gate, {
      deployPaths: state.deployPaths,
      review: state.review,
      reviewedAt: state.reviewedAt,
      blockingSeverities: cfg().get("blockingSeverities") || [],
      snapshot: state.snapshot,
      dismissed: state.dismissed
    });
    if (!cfg().get("requireReview")) gate.pending = {};
    core.writeGate(root, gate);
  } catch (err) {
    vscode.window.showErrorMessage(`Could not update the deploy gate: ${err && err.message ? err.message : err}`);
  }
  refreshGateUi();
}

/**
 * Everything the gate holds back from deploys: components with blocking findings, plus
 * (pending: true, no findings) code components changed since their last review.
 */
function gateEntries(root) {
  const gate = readGate(root);
  const out = Object.entries(gate.blocked).map(([key, e]) => ({ ...e, key, changed: Boolean(gate.pending[key]) }));
  for (const [key, e] of Object.entries(gate.pending)) {
    if (!gate.blocked[key]) out.push({ ...e, key, pending: true, findings: [] });
  }
  return out;
}

/** One line on why an entry is held back. */
function entryReason(e) {
  if (e.pending) return "not reviewed since it last changed";
  return `${describeCounts(e.findings)} finding(s) to fix${e.changed ? " (changed since that review)" : ""}`;
}

/** Gate entries that overlap any of the given absolute paths (in either direction). */
function blockedEntriesFor(root, absPaths) {
  return gateEntries(root).filter((e) =>
    e.paths.some((p) => {
      const abs = path.join(root, p);
      return absPaths.some((a) => isInside(abs, a) || isInside(a, abs));
    })
  );
}

/** Gate entries for the components that contain this file or folder. */
function entriesContaining(root, absPath) {
  return gateEntries(root).filter((e) => e.paths.some((p) => isInside(absPath, path.join(root, p))));
}

// --- Review required before deploy -----------------------------------------
//
// With reviewDeploy.requireReview, saving a code component that no longer matches its last review
// marks it "pending": it's listed in .forceignore (so SFDX: Deploy, deploy-on-save and sf skip it)
// until it's reviewed. With deploy-on-save on, that review runs automatically and, if it passes,
// the component is deployed. The sf CLI gate reviews pending/unreviewed components itself.

function isTracked(root, fsPath) {
  return Boolean(cfg().get("requireReview")) && isCodeComponent(componentOf(fsPath)) && inPackageDir(root, fsPath);
}

/** Set or clear "pending" for a component, comparing its code (plus unsaved overrides) with its last review. */
function updatePending(root, comp, overrides) {
  try {
    const gate = readGate(root);
    const { upToDate } = core.reviewState(root, gate, comp, overrides);
    if (core.setPending(root, gate, comp, !upToDate)) {
      core.writeGate(root, gate);
      refreshGateUi();
    }
  } catch {
    /* never get in the way of saving */
  }
}

/** Runs before the file is written, so .forceignore already holds the component back when deploy-on-save fires. */
function trackPendingBeforeSave(doc) {
  const root = workspaceRoot();
  if (!root || doc.uri.scheme !== "file" || !isTracked(root, doc.uri.fsPath)) return;
  updatePending(root, componentOf(doc.uri.fsPath), new Map([[normPath(doc.uri.fsPath), doc.getText()]]));
}

function deployOnSaveEnabled() {
  return Boolean(vscode.workspace.getConfiguration("salesforcedx-vscode-core").get("push-or-deploy-on-save.enabled"));
}

function onSaved(context, doc) {
  const root = workspaceRoot();
  if (!root || doc.uri.scheme !== "file") return;
  if (isTracked(root, doc.uri.fsPath)) {
    const comp = componentOf(doc.uri.fsPath);
    updatePending(root, comp); // what's on disk now (formatters may have changed it after onWillSave)
    if (readGate(root).pending[core.componentKey(root, comp)] && deployOnSaveEnabled()) {
      return scheduleAutoReview(context, root, comp);
    }
  }
  warnIfDeployOnSaveBlocked(context, doc);
}

const autoReviews = new Map(); // component key -> { timer, running, again }

function scheduleAutoReview(context, root, comp) {
  const key = core.componentKey(root, comp);
  const job = autoReviews.get(key) || {};
  autoReviews.set(key, job);
  if (job.running) {
    job.again = true; // saved again during the review: review the new code afterwards
    return;
  }
  clearTimeout(job.timer);
  job.timer = setTimeout(() => runAutoReview(context, root, comp, job), 1500);
}

/** Deploy-on-save of a component changed since its last review: review it now, then deploy or explain the block. */
async function runAutoReview(context, root, comp, job) {
  job.running = true;
  try {
    const state = await reviewForDeploy(
      root,
      [comp],
      `Deploy-on-save: Claude is reviewing ${comp.name} before it's deployed…`
    );
    if (!state || job.again) return;
    const blocking = blockingFindings(state.review);
    if (blocking.length) {
      const pick = await vscode.window.showErrorMessage(
        `Deploy-on-save blocked: Claude found ${describeCounts(blocking)} optimization(s) in ${comp.name} that must be fixed ` +
          `before it can be deployed. First: [${blocking[0].severity.toUpperCase()}] ${blocking[0].title}.`,
        "Show Findings"
      );
      if (pick === "Show Findings") showResultsPanel(context, state);
      return;
    }
    if (readGate(root).pending[core.componentKey(root, comp)]) return; // changed again meanwhile
    vscode.window.setStatusBarMessage(`$(check) Claude review passed for ${comp.name}; deploying…`, 5000);
    await deployWithSalesforceExtensions(root, comp);
  } finally {
    job.running = false;
    if (job.again) {
      job.again = false;
      scheduleAutoReview(context, root, comp);
    }
  }
}

/** Deploy one component the way deploy-on-save would have; falls back to sf in a terminal. */
async function deployWithSalesforceExtensions(root, comp) {
  const target = vscode.Uri.file(comp.paths[0]);
  const all = await vscode.commands.getCommands(true);
  const id = ["sf.deploy.source.path", "sfdx.force.source.deploy.source.path"].find((c) => all.includes(c));
  if (id) return vscode.commands.executeCommand(id, target);
  return deploy(root, comp.paths);
}

/** Review a component held back for review, from the "Show Why" list or the status bar. */
async function reviewPendingNow(context, root, entry) {
  const comps = entry.paths.flatMap((p) => codeComponentsIn(path.join(root, p)));
  if (!comps.length) return;
  const state = await reviewForDeploy(root, comps, `Claude is reviewing ${entry.name}…`);
  if (state) showResultsPanel(context, state);
}

function clearPending() {
  const root = workspaceRoot();
  if (!root) return;
  const gate = readGate(root);
  if (!Object.keys(gate.pending).length) return;
  gate.pending = {};
  core.writeGate(root, gate);
  refreshGateUi();
}

/** Adopting the gate on existing code: record every code component as reviewed in its current state. */
async function markAllReviewed() {
  const root = workspaceRoot();
  if (!root) return;
  const comps = core.allCodeComponents(root);
  const pick = await vscode.window.showWarningMessage(
    `Mark all ${comps.length} Apex/LWC/Aura/Visualforce components as reviewed in their current state?`,
    {
      modal: true,
      detail:
        "Use this once when you start using the deploy gate on an existing project. Components are then only " +
        "reviewed again when they change. Components with unresolved findings stay blocked."
    },
    "Mark as Reviewed"
  );
  if (pick !== "Mark as Reviewed") return;
  const gate = readGate(root);
  const now = new Date().toISOString();
  let count = 0;
  for (const comp of comps) {
    const key = core.componentKey(root, comp);
    if (gate.blocked[key]) continue;
    gate.reviewed[key] = {
      name: comp.name,
      type: comp.type,
      paths: comp.paths.map((p) => relPath(root, p)),
      hash: core.componentHash(root, comp),
      reviewedAt: now,
      result: "baseline",
      dismissed: []
    };
    delete gate.pending[key];
    count++;
  }
  core.writeGate(root, gate);
  refreshGateUi();
  vscode.window.showInformationMessage(`${count} component(s) marked as reviewed. They'll be reviewed again when they change.`);
}

/** Every file and folder of the blocked components, for the `resourcePath in …` menu condition. */
function blockedResourcePaths(root) {
  const out = new Set();
  const add = (p) => {
    out.add(p);
    // resourcePath's drive-letter case can differ from ours on Windows
    if (process.platform === "win32" && /^[a-z]:/i.test(p)) {
      out.add(p[0].toLowerCase() + p.slice(1));
      out.add(p[0].toUpperCase() + p.slice(1));
    }
  };
  const walk = (p) => {
    add(p);
    try {
      if (fs.statSync(p).isDirectory()) fs.readdirSync(p).forEach((n) => walk(path.join(p, n)));
    } catch {
      /* removed since it was blocked */
    }
  };
  for (const e of gateEntries(root)) e.paths.forEach((p) => walk(path.join(root, p)));
  return [...out];
}

function gateDecorationFor(uri) {
  const root = workspaceRoot();
  if (!root || uri.scheme !== "file") return undefined;
  const entries = entriesContaining(root, uri.fsPath);
  if (!entries.length) return undefined;
  const blocked = entries.filter((e) => !e.pending);
  if (!blocked.length) {
    return {
      badge: "⚠",
      color: new vscode.ThemeColor("editorWarning.foreground"),
      tooltip: `Changed since its last Claude review: deploys are held back until it's reviewed. Right-click → "Deploy Blocked: Show Why".`
    };
  }
  return {
    badge: "⛔",
    color: new vscode.ThemeColor("errorForeground"),
    tooltip: `Deploy blocked by Claude review: ${describeCounts(blocked.flatMap((e) => e.findings))}. Right-click → "Deploy Blocked: Show Why".`
  };
}

/** Deploy-on-save silently skips files listed in .forceignore, so say so here. */
function warnIfDeployOnSaveBlocked(context, doc) {
  const root = workspaceRoot();
  if (!root || doc.uri.scheme !== "file") return;
  const deployOnSave = vscode.workspace
    .getConfiguration("salesforcedx-vscode-core")
    .get("push-or-deploy-on-save.enabled");
  if (!deployOnSave) return;
  const entries = entriesContaining(root, doc.uri.fsPath).filter((e) => !e.pending);
  if (!entries.length) return;

  const key = entries.map((e) => e.name).join(",");
  if (Date.now() - (lastSaveWarning.get(key) || 0) < 15000) return; // don't repeat on every save
  lastSaveWarning.set(key, Date.now());

  const findings = entries.flatMap((e) => e.findings);
  vscode.window
    .showWarningMessage(
      `Deploy-on-save skipped ${key}: Claude review found ${describeCounts(findings)} optimization(s) that must be fixed first. ` +
        `First: [${findings[0].severity.toUpperCase()}] ${findings[0].title}.`,
      "Show Findings",
      "Re-review"
    )
    .then((pick) => {
      if (pick === "Show Findings") showBlocked(context, doc.uri);
      else if (pick === "Re-review") reviewAndDeploy(context, doc.uri);
    });
}

// --- Terminal deploys ------------------------------------------------------
//
// A deploy typed in a VS Code terminal can't be stopped without the sf plugin, but the blocked
// components are already excluded through .forceignore. sf then reports a misleading
// "NothingToDeploy" (or deploys the rest without comment), so tell the user what was held back and why.

// `project generate manifest` is included because .forceignore makes it silently drop blocked
// components, leaving an empty package.xml that later fails with "NothingToDeploy".
const DEPLOY_CMD = /^\s*(?:&\s*)?["']?(?:sf|sfdx)(?:\.cmd|\.exe)?["']?\s+(?:project\s+deploy\s+(?:start|validate|preview)|project\s+generate\s+manifest|deploy\s+metadata|force:source:(?:deploy|push|convert))\b/i;

/** Split a command line into arguments, honouring single and double quotes. */
function splitArgs(line) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(line))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/** Collect the values of the given flags: `--flag a b`, `--flag=a`, `--flag a,b`. */
function flagValues(args, names) {
  const values = [];
  for (let i = 0; i < args.length; i++) {
    const eq = args[i].indexOf("=");
    const flag = eq > 0 ? args[i].slice(0, eq) : args[i];
    if (!names.includes(flag)) continue;
    if (eq > 0) values.push(args[i].slice(eq + 1));
    else while (i + 1 < args.length && !args[i + 1].startsWith("-")) values.push(args[++i]);
  }
  return values.flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
}

/** "ApexClass:Foo", "ApexClass" or "Foo" → does it name this gate entry? */
function metadataMatches(spec, entry) {
  const [type, member] = spec.includes(":") ? spec.split(":", 2) : [spec, undefined];
  const eq = (a, b) => a.toLowerCase() === b.toLowerCase();
  if (member === undefined) return eq(type, entry.type) || eq(type, entry.name);
  return eq(type, entry.type) && (member === "*" || eq(member, entry.name));
}

/** Members of a package.xml as "Type:Member" strings. */
function manifestSpecs(file) {
  const xml = fs.readFileSync(file, "utf8");
  const specs = [];
  for (const block of xml.match(/<types>[\s\S]*?<\/types>/g) || []) {
    const name = (block.match(/<name>\s*([^<]+?)\s*<\/name>/) || [])[1];
    if (!name) continue;
    for (const m of block.matchAll(/<members>\s*([^<]+?)\s*<\/members>/g)) specs.push(`${name}:${m[1]}`);
  }
  return specs;
}

/** Gate entries that the given deploy command would have included. */
function entriesForDeployCommand(root, cwd, commandLine) {
  const entries = gateEntries(root);
  if (!entries.length) return [];
  const args = splitArgs(commandLine);
  const abs = (p) => (path.isAbsolute(p) ? p : path.resolve(cwd, p));

  const sourceDirs = flagValues(args, ["--source-dir", "-d", "--sourcepath", "-p"]);
  const metadata = flagValues(args, ["--metadata", "-m"]);
  const manifests = flagValues(args, ["--manifest", "-x"]);
  if (!sourceDirs.length && !metadata.length && !manifests.length) return entries; // whole project

  const hits = new Set(blockedEntriesFor(root, sourceDirs.map(abs)));
  const specs = [...metadata];
  for (const m of manifests) {
    try {
      specs.push(...manifestSpecs(abs(m)));
    } catch {
      /* unreadable manifest: sf will report that itself */
    }
  }
  for (const e of entries) if (specs.some((s) => metadataMatches(s, e))) hits.add(e);
  return [...hits];
}

function explainTerminalDeploy(context, execution) {
  const root = workspaceRoot();
  const commandLine = execution && execution.commandLine && execution.commandLine.value;
  if (!root || !commandLine) return;
  // Pasted or chained input (`a; b`, `a && b`, several lines) arrives as one command line.
  const deploys = commandLine.split(/\r?\n|;|&&|\|\|/).filter((s) => DEPLOY_CMD.test(s));
  if (!deploys.length) return;
  const cwd = (execution.cwd && execution.cwd.fsPath) || root;
  if (!isInside(cwd, root)) return; // a different project: its .forceignore isn't ours

  // Read the gate after the command: with the sf CLI gate installed, it has already reviewed what it could.
  const entries = [...new Map(deploys.flatMap((s) => entriesForDeployCommand(root, cwd, s)).map((e) => [e.key, e])).values()];
  if (!entries.length) return;
  const reasons = entries.map((e) => `${e.name} (${entryReason(e)})`).join("; ");
  const onlyPending = entries.every((e) => e.pending);
  vscode.window
    .showErrorMessage(
      `Deploy blocked: left out of this sf command until reviewed by Claude: ${reasons}. ` +
        `Held-back components are excluded via .forceignore, so sf may only say "No local changes to deploy" ` +
        `or write an empty package.xml.` +
        (onlyPending ? " Install the sf CLI gate (Review & Deploy: Install sf CLI Deploy Gate) to review them automatically on deploy." : ""),
      "Show Why",
      onlyPending ? "Review Now" : "Re-review"
    )
    .then((pick) => {
      const target = vscode.Uri.file(path.join(root, entries[0].paths[0]));
      if (pick === "Show Why") showBlocked(context, target);
      else if (pick === "Review Now") reviewPendingNow(context, root, entries[0]);
      else if (pick === "Re-review") reviewAndDeploy(context, target);
    });
}

function refreshGateUi() {
  if (!gateStatusItem) return;
  const root = workspaceRoot();
  if (root) {
    vscode.commands.executeCommand("setContext", "reviewDeploy.blockedPaths", blockedResourcePaths(root));
    gateDecorationsChanged.fire(undefined);
  }
  const editor = vscode.window.activeTextEditor;
  const entries = root && editor && editor.document.uri.scheme === "file"
    ? blockedEntriesFor(root, [editor.document.uri.fsPath])
    : [];
  if (!entries.length) return gateStatusItem.hide();
  const blocked = entries.filter((e) => !e.pending);
  const names = entries.map((e) => e.name).join(", ");
  if (blocked.length) {
    gateStatusItem.text = `$(circle-slash) Deploy blocked: ${describeCounts(blocked.flatMap((e) => e.findings))}`;
    gateStatusItem.tooltip =
      `${names} has unresolved review findings, so every deploy of it is blocked ` +
      `(this extension, SFDX: Deploy, deploy-on-save, sf CLI). Click for details.`;
    gateStatusItem.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
  } else {
    gateStatusItem.text = "$(eye) Review required before deploy";
    gateStatusItem.tooltip =
      `${names} changed since its last Claude review, so deploys of it are held back until it's reviewed ` +
      `(deploy-on-save and the sf CLI gate review it automatically). Click to review it now.`;
    gateStatusItem.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
  }
  gateStatusItem.show();
}

async function showBlocked(context, uri) {
  const root = workspaceRoot();
  if (!root) return;
  const target = (uri && uri.fsPath) || (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri.fsPath);
  let entries = target ? blockedEntriesFor(root, [target]) : [];
  if (!entries.length) entries = gateEntries(root);
  if (!entries.length) return vscode.window.showInformationMessage("No components are blocked from deployment.");

  const items = [];
  for (const e of entries) {
    items.push({ label: e.name, kind: vscode.QuickPickItemKind.Separator });
    if (e.pending) {
      items.push({
        label: `$(eye) Review ${e.name} now`,
        description: "changed since its last review (or never reviewed); deploys are held back until it's reviewed",
        pendingEntry: e
      });
      continue;
    }
    items.push({
      label: `$(sync) Re-review ${e.name}`,
      description: e.changed ? "changed since this review" : "after fixing the findings",
      entry: e
    });
    for (const f of e.findings) {
      items.push({
        label: `$(error) [${f.severity.toUpperCase()}] ${f.title}`,
        description: `${f.file}${f.line > 0 ? `:${f.line}` : ""}`,
        finding: f
      });
    }
  }
  const pick = await vscode.window.showQuickPick(items, {
    title:
      "Deployment blocked by Claude review. (SFDX: Deploy reports this as \"Expected ComponentSet to be non-empty\".)",
    placeHolder: "Fix these findings, then Re-review, or dismiss the ones that don't apply. Pick one to open it."
  });
  if (!pick) return;
  if (pick.pendingEntry) return reviewPendingNow(context, root, pick.pendingEntry);
  if (pick.entry) return reviewAndDeploy(context, vscode.Uri.file(path.join(root, pick.entry.paths[0])));
  if (pick.finding) {
    const doc = await vscode.workspace.openTextDocument(path.join(root, pick.finding.file));
    const line = Math.max(0, (pick.finding.line || 1) - 1);
    vscode.window.showTextDocument(doc, { selection: new vscode.Range(line, 0, line, 0) });
  }
}

/** Copy the sf plugin to a stable folder (the extension folder changes per version) and link it. */
function installCliGate(context) {
  const src = path.join(context.extensionPath, "sf-deploy-gate");
  const dest = path.join(os.homedir(), ".review-deploy", "sf-deploy-gate");
  try {
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(src, dest, { recursive: true });
    // The hook runs the same review as the extension when a deploy includes unreviewed code.
    fs.copyFileSync(path.join(context.extensionPath, "review-core.js"), path.join(dest, "review-core.js"));
    // review-core.js looks for the standard rules next to itself.
    fs.cpSync(path.join(context.extensionPath, "rules"), path.join(dest, "rules"), { recursive: true });
    // oclif looks for TypeScript in every *linked* plugin and otherwise prints "Could not find
    // typescript" on every sf command. This plugin is plain JS with no tsconfig, so a placeholder
    // module is enough to keep sf output clean.
    // Don't add a package-lock.json: with one, `sf plugins link` runs `npm install`, which prunes
    // this placeholder. Without one, link only prints a one-time "No lockfile found" notice.
    const ts = path.join(dest, "node_modules", "typescript");
    fs.mkdirSync(ts, { recursive: true });
    fs.writeFileSync(path.join(ts, "package.json"), '{ "name": "typescript", "version": "0.0.0-placeholder", "main": "index.js" }\n');
    fs.writeFileSync(
      path.join(ts, "index.js"),
      "// Placeholder created by Claude Review & Deploy; see installCliGate in extension.js.\n" +
        "module.exports = { parseConfigFileTextToJson: () => ({ config: {} }) };\n"
    );
  } catch (err) {
    return vscode.window.showErrorMessage(`Could not prepare the sf CLI gate: ${err && err.message ? err.message : err}`);
  }
  const terminal =
    vscode.window.terminals.find((t) => t.name === "Claude Review & Deploy") ||
    vscode.window.createTerminal("Claude Review & Deploy");
  terminal.show();
  terminal.sendText(`sf plugins link "${dest}"`);
  context.globalState.update("cliGateOffered", true);
}

/** Keep an installed sf CLI gate in step with this version of the extension (no re-link needed). */
function refreshInstalledCliGate(context) {
  const dest = path.join(os.homedir(), ".review-deploy", "sf-deploy-gate");
  if (!fs.existsSync(path.join(dest, "package.json"))) return;
  const files = [
    [path.join(context.extensionPath, "sf-deploy-gate", "hooks", "prerun.js"), path.join(dest, "hooks", "prerun.js")],
    [path.join(context.extensionPath, "review-core.js"), path.join(dest, "review-core.js")],
    [
      path.join(context.extensionPath, "rules", "standard-rules.md"),
      path.join(dest, "rules", "standard-rules.md")
    ]
  ];
  try {
    for (const [from, to] of files) {
      const text = fs.readFileSync(from, "utf8");
      if (readIfExistsSafe(to) !== text) {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.writeFileSync(to, text, "utf8");
      }
    }
  } catch {
    /* reinstalling with "Install sf CLI Deploy Gate" fixes it */
  }
}

function readIfExistsSafe(p) {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
}

async function offerCliGateOnce(context) {
  if (context.globalState.get("cliGateOffered")) return;
  await context.globalState.update("cliGateOffered", true);
  const pick = await vscode.window.showInformationMessage(
    "Components with critical/high/medium findings are now blocked from every deploy (via .forceignore). " +
      "Install the sf CLI gate too, so `sf project deploy start` stops with a clear message?",
    "Install CLI Gate",
    "Not now"
  );
  if (pick === "Install CLI Gate") installCliGate(context);
}

// --- Results webview -------------------------------------------------------

function showResultsPanel(context, state) {
  const panel = vscode.window.createWebviewPanel(
    "reviewDeployResults",
    `Review: ${state.deployPaths.map((p) => path.basename(p)).join(", ")}`,
    vscode.ViewColumn.Beside,
    { enableScripts: true }
  );
  panel.webview.html = renderHtml(panel.webview, state);

  panel.webview.onDidReceiveMessage(async (msg) => {
    if (msg.type === "open") {
      const target = vscode.Uri.file(path.join(state.root, msg.file));
      try {
        const doc = await vscode.workspace.openTextDocument(target);
        const line = Math.max(0, (msg.line || 1) - 1);
        await vscode.window.showTextDocument(doc, {
          viewColumn: vscode.ViewColumn.One,
          selection: new vscode.Range(line, 0, line, 0)
        });
      } catch {
        vscode.window.showWarningMessage(`Could not open ${msg.file}`);
      }
    } else if (msg.type === "dismiss" || msg.type === "restore") {
      const [from, to] = msg.type === "dismiss"
        ? [state.review.findings, state.dismissed]
        : [state.dismissed, state.review.findings];
      const idx = from.findIndex((f) => f.id === msg.id);
      if (idx !== -1) to.push(...from.splice(idx, 1));
      updateGate(state); // dismissed findings no longer block deployment
      // Re-render, keeping the scroll position and which findings were expanded.
      panel.webview.html = renderHtml(panel.webview, state, { view: { scrollY: msg.scrollY, openIds: msg.openIds } });
    } else if (msg.type === "showdiff") {
      const f = state.review.findings.find((x) => x.id === msg.id);
      if (f) {
        await showFixInEditor(state.root, f, () => {
          // Swap the finding's button for an "applied" note without re-rendering (keeps scroll/expansion).
          panel.webview.postMessage({ type: "applied", id: f.id }).then(undefined, () => {});
        });
      }
    } else if (msg.type === "download") {
      await downloadReport(state);
    } else if (msg.type === "deploy") {
      const result = await deploy(state.root, state.deployPaths, state.snapshot);
      if (result === "changed") {
        // Code edited (or a fix applied) after this review: review the current code before deploying it.
        vscode.window.showInformationMessage("The code changed since this review, so Claude is reviewing it again before deploying.");
        panel.dispose();
        reviewAndDeploy(context, state.uri, state.uris, state.instructions, state.dismissed);
      } else if (result) panel.dispose();
    } else if (msg.type === "rereview") {
      panel.dispose();
      reviewAndDeploy(context, state.uri, state.uris, state.instructions, state.dismissed);
    } else if (msg.type === "cancel") {
      panel.dispose();
    }
  });
}

// --- Suggested fixes as diffs ----------------------------------------------

const FIX_SCHEME = "review-fix";
const fixDocs = new Map(); // uri -> { text, root, finding, onApplied }: virtual "suggested" documents for the diff
let nextFixDoc = 1;

function hasFix(f) {
  return f.fixStartLine > 0 && typeof f.originalCode === "string" && f.originalCode.trim() !== "" &&
    typeof f.replacementCode === "string";
}

function toLines(s) {
  const lines = String(s).replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop(); // trailing newline
  return lines;
}

/**
 * Find the finding's originalCode in the file as it is *now*. Tries the cited lines first, then
 * the nearest match elsewhere (code moved), ignoring trailing and then all surrounding whitespace.
 * Returns null if the code is no longer there (edited since the review, or Claude misquoted it).
 */
function locateFix(root, f) {
  if (!hasFix(f)) return null;
  const abs = path.join(root, f.file);
  let text;
  try {
    text = fs.readFileSync(abs, "utf8");
  } catch {
    return null;
  }
  const lines = toLines(text);
  const orig = toLines(f.originalCode);
  const wanted = f.fixStartLine - 1;

  let start = -1;
  for (const norm of [(s) => s.trimEnd(), (s) => s.trim()]) {
    const at = (s) => orig.every((l, k) => lines[s + k] !== undefined && norm(lines[s + k]) === norm(l));
    if (at(wanted)) {
      start = wanted;
      break;
    }
    let best = -1;
    for (let s = 0; s + orig.length <= lines.length; s++) {
      if (at(s) && (best < 0 || Math.abs(s - wanted) < Math.abs(best - wanted))) best = s;
    }
    if (best >= 0) {
      start = best;
      break;
    }
  }
  if (start < 0) return null;

  const after = f.replacementCode === "" ? [] : toLines(f.replacementCode);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const newLines = [...lines.slice(0, start), ...after, ...lines.slice(start + orig.length)];
  return {
    abs,
    start,
    before: lines.slice(start, start + orig.length),
    after,
    newText: newLines.join(eol) + (/\r?\n$/.test(text) ? eol : "")
  };
}

/** Line diff (LCS) of two short snippets: [{ type: "ctx" | "del" | "add", text, oldNo? }]. */
function lineDiff(a, b, firstLineNo) {
  const n = a.length;
  const m = b.length;
  const out = [];
  if (n * m > 250000) {
    a.forEach((text, i) => out.push({ type: "del", text, oldNo: firstLineNo + i }));
    b.forEach((text) => out.push({ type: "add", text }));
    return out;
  }
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) out.push({ type: "ctx", text: a[i], oldNo: firstLineNo + i++ }), j++;
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ type: "del", text: a[i], oldNo: firstLineNo + i++ });
    else out.push({ type: "add", text: b[j++] });
  }
  while (i < n) out.push({ type: "del", text: a[i], oldNo: firstLineNo + i++ });
  while (j < m) out.push({ type: "add", text: b[j++] });
  return out;
}

/** The diff to display for a finding, or null when it has no exact fix. */
function fixDiff(root, f) {
  if (!hasFix(f)) return null;
  const loc = locateFix(root, f);
  if (loc) return { stale: false, lines: lineDiff(loc.before, loc.after, loc.start + 1) };
  // Code changed since the review: still show the change as Claude proposed it.
  const after = f.replacementCode === "" ? [] : toLines(f.replacementCode);
  return { stale: true, lines: lineDiff(toLines(f.originalCode), after, f.fixStartLine) };
}

/** Open VS Code's side-by-side diff: current file (left) vs. file with the fix applied (right). */
async function showFixInEditor(root, f, onApplied) {
  const loc = locateFix(root, f);
  if (!loc) {
    return vscode.window.showWarningMessage(
      `The code this fix applies to has changed since the review (${f.file}:${f.fixStartLine}). Re-review to get an up-to-date fix.`
    );
  }
  const right = vscode.Uri.from({
    scheme: FIX_SCHEME,
    path: "/" + relPath(root, loc.abs),
    query: String(nextFixDoc++)
  });
  fixDocs.set(right.toString(), { text: loc.newText, root, finding: f, onApplied });
  await vscode.commands.executeCommand(
    "vscode.diff",
    vscode.Uri.file(loc.abs),
    right,
    `${path.basename(loc.abs)}: ${f.title} (current ↔ suggested)`,
    { viewColumn: vscode.ViewColumn.One, preview: true, selection: new vscode.Range(loc.start, 0, loc.start, 0) }
  );
  // Also offer the action as a labelled button: the title-bar action renders only as a ✓ icon.
  vscode.window
    .showInformationMessage(`Suggested fix: ${f.title}`, "Apply Changes")
    .then((choice) => {
      if (choice === "Apply Changes" && fixDocs.has(right.toString())) applyFix(right);
    });
}

/** The suggested-fix document shown in the active diff editor, if any. */
function activeFixUri() {
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  const input = tab && tab.input;
  if (input instanceof vscode.TabInputTextDiff && input.modified.scheme === FIX_SCHEME) return input.modified;
  const ed = vscode.window.activeTextEditor;
  return ed && ed.document.uri.scheme === FIX_SCHEME ? ed.document.uri : undefined;
}

/** Write a suggested fix into the real file (from the diff editor's "Apply Changes" button). */
async function applyFix(uri) {
  if (!(uri instanceof vscode.Uri) || uri.scheme !== FIX_SCHEME) uri = activeFixUri();
  const entry = uri && fixDocs.get(uri.toString());
  if (!entry) {
    return vscode.window.showWarningMessage("Open a suggested fix with \"Show changes in editor\" first.");
  }
  const { root, finding: f } = entry;
  const abs = path.join(root, f.file);
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));

  // The fix is located against the file on disk, so unsaved edits must be saved first.
  if (doc.isDirty) {
    const choice = await vscode.window.showWarningMessage(
      `${path.basename(abs)} has unsaved changes. Save it and apply the fix?`,
      { modal: true },
      "Save and Apply"
    );
    if (choice !== "Save and Apply") return;
    if (!(await doc.save())) return;
  }

  const loc = locateFix(root, f);
  if (!loc) {
    return vscode.window.showWarningMessage(
      `The code this fix applies to has changed (${f.file}:${f.fixStartLine}), or the fix was already applied. Re-review to get an up-to-date fix.`
    );
  }

  const edit = new vscode.WorkspaceEdit();
  edit.replace(doc.uri, new vscode.Range(new vscode.Position(0, 0), doc.lineAt(doc.lineCount - 1).range.end), loc.newText);
  if (!(await vscode.workspace.applyEdit(edit)) || !(await doc.save())) {
    return vscode.window.showErrorMessage(`Could not apply the fix to ${f.file}.`);
  }
  f.applied = true;
  fixDocs.delete(uri.toString());

  // Close the now-outdated diff and show the changed lines in the real file.
  const target = uri.toString();
  const diffTabs = vscode.window.tabGroups.all
    .flatMap((g) => g.tabs)
    .filter((t) => t.input instanceof vscode.TabInputTextDiff && t.input.modified.toString() === target);
  if (diffTabs.length) await vscode.window.tabGroups.close(diffTabs);
  const endLine = Math.max(loc.start, loc.start + loc.after.length - 1);
  await vscode.window.showTextDocument(doc, {
    viewColumn: vscode.ViewColumn.One,
    selection: new vscode.Range(loc.start, 0, endLine, doc.lineAt(Math.min(endLine, doc.lineCount - 1)).text.length)
  });

  if (entry.onApplied) entry.onApplied(f);
  vscode.window.showInformationMessage(`Fix applied to ${f.file}. Re-review to clear the finding before deploying.`);
}

// --- Report download -------------------------------------------------------

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };
const VERDICTS = {
  ready: ["Ready to deploy", "ok"],
  ready_with_warnings: ["Deployable — optimizations recommended", "warn"],
  not_ready: ["Not ready — fix before deploying", "bad"]
};

function sortedFindings(review) {
  return [...review.findings].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}

function severityCounts(findings) {
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  findings.forEach((f) => counts[f.severity]++);
  return counts;
}

function componentLabel(deployPaths) {
  return deployPaths.map((p) => path.basename(p)).join(", ");
}

function timestampForFile(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

async function downloadReport(state) {
  const base = componentLabel(state.deployPaths).replace(/[^\w.-]+/g, "_").slice(0, 80) || "component";
  const fileName = `${base}-review-${timestampForFile(state.reviewedAt)}.pdf`;

  // The first filter is the dialog's default type.
  const target = await vscode.window.showSaveDialog({
    title: "Download Review Report",
    saveLabel: "Download",
    defaultUri: vscode.Uri.file(path.join(state.root, fileName)),
    filters: {
      PDF: ["pdf"],
      HTML: ["html"],
      Markdown: ["md"],
      JSON: ["json"]
    }
  });
  if (!target) return;

  const ext = path.extname(target.fsPath).toLowerCase();
  try {
    if (ext === ".pdf") {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Creating PDF report…" },
        () => writePdfReport(state, target.fsPath)
      );
    } else {
      let content;
      if (ext === ".html" || ext === ".htm") content = renderHtml(null, state, { forExport: true });
      else if (ext === ".json") content = renderJsonReport(state);
      else content = renderMarkdownReport(state);
      await vscode.workspace.fs.writeFile(target, Buffer.from(content, "utf8"));
    }
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    if (msg === "PDF_BROWSER_NOT_FOUND") {
      const pick = await vscode.window.showErrorMessage(
        "Creating a PDF needs Microsoft Edge or Google Chrome, and neither was found. Set 'reviewDeploy.pdfBrowserPath', or save as HTML instead.",
        "Open Settings"
      );
      if (pick) vscode.commands.executeCommand("workbench.action.openSettings", "reviewDeploy.pdfBrowserPath");
      return;
    }
    return vscode.window.showErrorMessage(`Could not save report: ${msg}`);
  }

  const choice = await vscode.window.showInformationMessage(
    `Review report saved to ${path.basename(target.fsPath)}`,
    "Open",
    "Reveal in Explorer"
  );
  if (choice === "Open") {
    if ([".html", ".htm", ".pdf"].includes(ext)) vscode.env.openExternal(target);
    else vscode.window.showTextDocument(target, { viewColumn: vscode.ViewColumn.One });
  } else if (choice === "Reveal in Explorer") {
    vscode.commands.executeCommand("revealFileInOS", target);
  }
}

/** Edge or Chrome, used headless to print the HTML report to PDF (no npm dependencies needed). */
function pdfBrowserExecutable() {
  const configured = cfg().get("pdfBrowserPath");
  if (configured) return fs.existsSync(configured) ? configured : undefined;
  const env = process.env;
  const candidates = {
    win32: [
      path.join(env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(env.ProgramFiles || "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(env.ProgramFiles || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe")
    ],
    darwin: [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium"
    ],
    linux: ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"]
  }[process.platform] || [];
  return candidates.find((c) => c && fs.existsSync(c));
}

async function writePdfReport(state, outPath) {
  const browser = pdfBrowserExecutable();
  if (!browser) throw new Error("PDF_BROWSER_NOT_FOUND");

  const work = fs.mkdtempSync(path.join(os.tmpdir(), "review-deploy-pdf-"));
  const htmlPath = path.join(work, "report.html");
  const tmpPdf = path.join(work, "report.pdf");
  fs.writeFileSync(htmlPath, renderHtml(null, state, { forExport: true }), "utf8");

  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    `--user-data-dir=${path.join(work, "profile")}`, // separate profile so an open browser window isn't affected
    "--no-pdf-header-footer",
    "--print-to-pdf-no-header",                      // older Chrome name for the flag above
    `--print-to-pdf=${tmpPdf}`,
    vscode.Uri.file(htmlPath).toString()
  ];

  try {
    await new Promise((resolve, reject) => {
      const child = spawn(browser, args, { windowsHide: true });
      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d));
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("PDF creation timed out after 60 seconds."));
      }, 60000);
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", () => {
        clearTimeout(timer);
        if (fs.existsSync(tmpPdf) && fs.statSync(tmpPdf).size > 0) resolve();
        else reject(new Error(`The browser did not produce a PDF. ${stderr.trim().slice(0, 300)}`));
      });
    });
    fs.copyFileSync(tmpPdf, outPath);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function renderJsonReport({ review, files, root, instructions, deployPaths, reviewedAt, model, effort, dismissed, rulesUsed }) {
  const rel = (p) => path.relative(root, p).split(path.sep).join("/");
  return JSON.stringify(
    {
      component: componentLabel(deployPaths),
      reviewedAt: reviewedAt.toISOString(),
      model,
      effort,
      rules: rulesUsed || "",
      instructions: instructions || "",
      reviewedFiles: files.map(rel),
      deployRecommendation: review.deployRecommendation,
      counts: severityCounts(review.findings),
      findings: sortedFindings(review),
      dismissedFindings: dismissed || []
    },
    null,
    2
  );
}

const FENCE_LANG = {
  ".js": "javascript", ".ts": "typescript", ".html": "html", ".css": "css", ".xml": "xml",
  ".cls": "apex", ".trigger": "apex", ".apex": "apex", ".cmp": "html", ".page": "html",
  ".component": "html", ".json": "json", ".soql": "sql", ".yaml": "yaml", ".yml": "yaml"
};

/** A code fence longer than any backtick run inside the code, so the code can't break out of it. */
function fenced(code, file, langOverride) {
  const longest = Math.max(0, ...(code.match(/`+/g) || []).map((m) => m.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  const lang = langOverride || FENCE_LANG[path.extname(file || "").toLowerCase()] || "";
  return `${fence}${lang}\n${code}\n${fence}`;
}

function renderMarkdownReport({ review, files, root, instructions, deployPaths, reviewedAt, model, effort, dismissed = [], rulesUsed }) {
  const findings = sortedFindings(review);
  const counts = severityCounts(findings);
  const verdict = (VERDICTS[review.deployRecommendation] || ["Review complete"])[0];
  const oneLine = (s) => String(s || "").replace(/\r?\n/g, " ");

  const out = [
    `# Claude Review Report: ${componentLabel(deployPaths)}`,
    "",
    `- **Reviewed:** ${reviewedAt.toLocaleString()}`,
    `- **Model:** ${model} (effort: ${effort})`,
    `- **Rules:** ${rulesUsed || "Team rules only"}`,
    `- **Verdict:** ${verdict}`,
    `- **Deployment gate:** ${blockingFindings(review).length ? `BLOCKED (${describeCounts(blockingFindings(review))})` : "open"}`,
    "",
    "| Critical | High | Medium | Low |",
    "|---|---|---|---|",
    `| ${counts.critical} | ${counts.high} | ${counts.medium} | ${counts.low} |`,
    "",
    `## Required optimizations (${findings.length})`,
    ""
  ];

  if (!findings.length) out.push("No issues found.", "");
  findings.forEach((f, i) => {
    out.push(
      `### ${i + 1}. [${f.severity.toUpperCase()}] ${oneLine(f.title)}`,
      "",
      `- **Category:** ${f.category.replace(/_/g, " ")}`,
      `- **Location:** \`${f.file}${f.line > 0 ? `:${f.line}` : ""}\``,
      ...(f.ruleText ? [`- **Severity rule:** ${oneLine(f.ruleText)}`] : []),
      "",
      f.description,
      "",
      `**Optimization:** ${f.recommendation}`,
      ""
    );
    const diff = fixDiff(root, f);
    if (diff) {
      const sign = { del: "-", add: "+", ctx: " " };
      out.push(
        `**Changes** (\`-\` remove, \`+\` add${diff.stale ? "; this code has changed since the review" : ""}):`,
        "",
        fenced(diff.lines.map((l) => `${sign[l.type]} ${l.text}`).join("\n"), f.file, "diff"),
        ""
      );
    } else if (f.suggestedCode) out.push(fenced(f.suggestedCode, f.file), "");
  });

  if (dismissed.length) {
    out.push(
      `## Dismissed by developer (${dismissed.length})`,
      "",
      ...dismissed.map(
        (f) => `- [${f.severity.toUpperCase()}] ${oneLine(f.title)} (\`${f.file}${f.line > 0 ? `:${f.line}` : ""}\`)`
      ),
      ""
    );
  }

  out.push(
    "## Reviewed files",
    "",
    ...files.map((f) => `- \`${path.relative(root, f).split(path.sep).join("/")}\``),
    "",
    "## Instructions for this run",
    "",
    instructions ? instructions : "_(none)_",
    ""
  );
  return out.join("\n");
}

/** The code change for a finding: a red/green line diff, or the plain snippet when there's no exact fix. */
function renderDiffHtml(root, f, forExport) {
  if (f.applied && !forExport) {
    return `<div class="applied">✓ Fix applied to the code. Re-review to confirm and clear this finding.</div>`;
  }
  const diff = fixDiff(root, f);
  if (!diff) return f.suggestedCode ? `<pre><code>${esc(f.suggestedCode)}</code></pre>` : "";
  const sign = { del: "−", add: "+", ctx: "" };
  const rows = diff.lines
    .map(
      (l) => `<div class="ln ${l.type}"><span class="no">${l.oldNo || ""}</span><span class="sign">${sign[l.type]}</span><span class="code">${esc(l.text) || " "}</span></div>`
    )
    .join("");
  return `<div class="changes-label">Changes</div>
        <div class="legend"><span style="color:#d1242f">− red</span> = remove from the code · <span style="color:#1a7f37">+ green</span> = add to the code</div>
        ${diff.stale ? `<div class="stale">⚠ This code has changed since the review. The change is shown as proposed; re-review for an up-to-date fix.</div>` : ""}
        <div class="diff">${rows}</div>
        ${forExport || diff.stale ? "" : `<button class="showdiff" data-id="${f.id}">⇄ Show changes in editor</button>`}`;
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Render the results page. In the webview it uses VS Code theme variables and has
 * action buttons. With forExport it is a standalone file: fallback colors, no script.
 */
function renderHtml(webview, state, { forExport = false, view } = {}) {
  const { review, files, root, instructions, deployPaths, reviewedAt, model, effort } = state;
  const dismissed = state.dismissed || [];
  const nonce = crypto.randomBytes(16).toString("hex");
  const findings = sortedFindings(review);
  const counts = severityCounts(findings);
  const verdict = !findings.length && dismissed.length
    ? ["All findings dismissed by developer", "ok"]
    : VERDICTS[review.deployRecommendation] || ["Review complete", "warn"];

  // Exported reports (HTML/PDF) show every finding expanded. In the panel, a dismiss/restore
  // re-render keeps the same findings expanded; otherwise critical/high start expanded.
  const openIds = view && Array.isArray(view.openIds) ? new Set(view.openIds) : null;
  const isOpen = (f) =>
    forExport || (openIds ? openIds.has(f.id) : f.severity === "critical" || f.severity === "high");

  const items = findings
    .map(
      (f, i) => `
    <details class="finding" data-id="${f.id}" ${isOpen(f) ? "open" : ""}>
      <summary>
        <span class="sev ${f.severity}">${f.severity}</span>
        <span class="num">${i + 1}.</span>
        <span class="title">${esc(f.title)}</span>
        <span class="cat">${esc(f.category.replace(/_/g, " "))}</span>
        ${forExport ? "" : `<button class="dismiss" data-id="${f.id}" title="Not useful: remove from this review and from re-reviews">✕ Dismiss</button>`}
      </summary>
      <div class="body">
        ${forExport
          ? `<code class="loc">${esc(f.file)}${f.line > 0 ? `:${f.line}` : ""}</code>`
          : `<a href="#" class="loc" data-file="${esc(f.file)}" data-line="${f.line}">${esc(f.file)}${f.line > 0 ? `:${f.line}` : ""}</a>`}
        ${f.ruleText ? `<p class="rule-note">Severity set by rule: ${esc(f.ruleText)}</p>` : ""}
        <p>${esc(f.description)}</p>
        <p><strong>Optimization:</strong> ${esc(f.recommendation)}</p>
        ${renderDiffHtml(root, f, forExport)}
      </div>
    </details>`
    )
    .join("");

  const fileList = files.map((f) => esc(path.relative(root, f).split(path.sep).join("/"))).join("<br>");

  const blocking = blockingFindings(review);
  const gateBanner = blocking.length
    ? `<div class="gate">⛔ <b>Deployment blocked</b>: ${esc(describeCounts(blocking))} optimization(s) must be fixed.
    This applies to every deploy (this panel, SFDX: Deploy, deploy-on-save and the sf CLI).
    Fix them and Re-review, or dismiss findings that don't apply.</div>`
    : "";

  const dismissedSection = dismissed.length
    ? `<details class="dismissed"${forExport ? " open" : ""}>
    <summary>Dismissed by developer (${dismissed.length}). Not shown and not reported again on re-review</summary>
    <ul>${dismissed
      .map(
        (f) => `<li><span class="sev ${f.severity}">${f.severity}</span> ${esc(f.title)}
        <span class="where">${esc(f.file)}${f.line > 0 ? `:${f.line}` : ""}</span>
        ${forExport ? "" : `<button class="restore" data-id="${f.id}">↺ Restore</button>`}</li>`
      )
      .join("")}</ul>
  </details>`
    : "";

  const head = forExport
    ? `<title>Review: ${esc(componentLabel(deployPaths))}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">`
    : `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">`;

  const actions = forExport
    ? ""
    : `<div class="actions">
    <button class="primary" id="deploy">🚀 Deploy</button>
    <button id="download">⬇ Download Report</button>
    <button id="rereview">↻ Re-review</button>
    <button id="cancel">Cancel</button>
  </div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  document.getElementById("deploy").onclick = () => vscode.postMessage({ type: "deploy" });
  document.getElementById("download").onclick = () => vscode.postMessage({ type: "download" });
  document.getElementById("rereview").onclick = () => vscode.postMessage({ type: "rereview" });
  document.getElementById("cancel").onclick = () => vscode.postMessage({ type: "cancel" });
  document.querySelectorAll("a.loc").forEach((a) => a.addEventListener("click", (e) => {
    e.preventDefault();
    vscode.postMessage({ type: "open", file: a.dataset.file, line: Number(a.dataset.line) });
  }));
  const viewState = () => ({
    scrollY: window.scrollY,
    openIds: [...document.querySelectorAll("details.finding[open]")].map((d) => Number(d.dataset.id))
  });
  document.querySelectorAll("button.dismiss, button.restore").forEach((b) => b.addEventListener("click", (e) => {
    e.preventDefault();      // a button inside <summary> would otherwise toggle the finding
    e.stopPropagation();
    vscode.postMessage({ type: b.classList.contains("dismiss") ? "dismiss" : "restore", id: Number(b.dataset.id), ...viewState() });
  }));
  document.querySelectorAll("button.showdiff").forEach((b) => b.addEventListener("click", () =>
    vscode.postMessage({ type: "showdiff", id: Number(b.dataset.id) })
  ));
  window.addEventListener("message", (e) => {
    if (!e.data || e.data.type !== "applied") return;
    const b = document.querySelector('button.showdiff[data-id="' + Number(e.data.id) + '"]');
    if (!b) return;
    const note = document.createElement("div");
    note.className = "applied";
    note.textContent = "✓ Fix applied to the code. Re-review to confirm and clear this finding.";
    b.replaceWith(note);
  });
  ${view && view.scrollY ? `window.scrollTo(0, ${Number(view.scrollY) || 0});` : ""}
</script>`;

  const exportHeader = forExport
    ? `<h1>Claude Review Report: ${esc(componentLabel(deployPaths))}</h1>
  <p class="meta">Reviewed ${esc(reviewedAt.toLocaleString())} · ${esc(model)} (effort: ${esc(effort)})</p>`
    : "";

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
${head}
<style>
  body { font-family: var(--vscode-font-family, -apple-system, "Segoe UI", sans-serif); color: var(--vscode-foreground, #1f2328); background: var(--vscode-editor-background, #ffffff); padding: 12px 20px; line-height: 1.5; max-width: ${forExport ? "960px; margin: 0 auto" : "none"}; }
  code.loc { font-family: var(--vscode-editor-font-family, Consolas, monospace); }
  .verdict { padding: 10px 14px; border-radius: 6px; font-weight: 600; margin-bottom: 12px; }
  .verdict.ok { background: rgba(46,160,67,.18); border-left: 4px solid #2ea043; }
  .verdict.warn { background: rgba(210,153,34,.18); border-left: 4px solid #d29922; }
  .verdict.bad { background: rgba(248,81,73,.18); border-left: 4px solid #f85149; }
  .counts span { margin-right: 14px; }
  .changes-label { margin: 10px 0 4px; font-weight: 600; }
  .diff { font-family: var(--vscode-editor-font-family, Consolas, monospace); font-size: .9em; border: 1px solid var(--vscode-panel-border, #d0d7de); border-radius: 4px; overflow-x: auto; }
  .diff .ln { display: flex; min-width: max-content; }
  .diff .no { flex: none; width: 3.5em; padding-right: 6px; text-align: right; opacity: .55; user-select: none; }
  .diff .sign { flex: none; width: 1.4em; text-align: center; user-select: none; font-weight: 700; }
  .diff .code { white-space: pre; padding-right: 10px; }
  .diff .del { background: var(--vscode-diffEditor-removedLineBackground, rgba(248,81,73,.18)); }
  .diff .del .sign { color: #d1242f; }
  .diff .add { background: var(--vscode-diffEditor-insertedLineBackground, rgba(46,160,67,.18)); }
  .diff .add .sign { color: #1a7f37; }
  .legend { font-size: .85em; opacity: .75; margin: 4px 0; }
  .stale { font-size: .85em; color: var(--vscode-editorWarning-foreground, #9a6700); margin: 4px 0; }
  button.showdiff { margin-top: 6px; }
  .applied { margin-top: 6px; font-weight: 600; color: var(--vscode-testing-iconPassed, #1a7f37); }
  .gate { padding: 8px 14px; border-radius: 6px; margin-bottom: 12px; border: 1px solid #f85149; background: rgba(248,81,73,.10); }
  .finding { border: 1px solid var(--vscode-panel-border, #d0d7de); border-radius: 6px; margin: 8px 0; }
  .finding summary { cursor: pointer; padding: 8px 10px; display: flex; gap: 8px; align-items: center; }
  .finding .body { padding: 0 14px 10px; }
  .title { flex: 1; font-weight: 600; }
  .cat { opacity: .7; font-size: .85em; text-transform: capitalize; }
  .rule-note { font-size: .9em; opacity: .8; font-style: italic; }
  .sev { font-size: .75em; font-weight: 700; text-transform: uppercase; padding: 2px 6px; border-radius: 4px; color: #fff; }
  .sev.critical { background: #b62324; } .sev.high { background: #d1242f; }
  .sev.medium { background: #9a6700; } .sev.low { background: #57606a; }
  pre { background: var(--vscode-textCodeBlock-background, #f6f8fa); padding: 8px; overflow-x: auto; border-radius: 4px; }
  a.loc { color: var(--vscode-textLink-foreground); font-family: var(--vscode-editor-font-family); }
  .actions { position: sticky; bottom: 0; background: var(--vscode-editor-background); padding: 12px 0; display: flex; gap: 8px; border-top: 1px solid var(--vscode-panel-border); margin-top: 16px; }
  button { padding: 6px 14px; border: none; border-radius: 3px; cursor: pointer; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .meta { opacity: .7; font-size: .85em; }
  button.dismiss { padding: 2px 8px; font-size: .8em; background: transparent; color: var(--vscode-descriptionForeground, #57606a); border: 1px solid var(--vscode-panel-border, #d0d7de); }
  button.dismiss:hover { color: var(--vscode-errorForeground, #d1242f); border-color: currentColor; }
  button.restore { padding: 1px 8px; font-size: .8em; margin-left: 6px; }
  .dismissed { margin-top: 12px; opacity: .8; font-size: .9em; }
  .dismissed li { margin: 4px 0; }
  .where { opacity: .7; font-size: .85em; font-family: var(--vscode-editor-font-family, Consolas, monospace); }
  @page { size: A4; margin: 14mm 12mm; }
  @media print {
    body { max-width: none; padding: 0; font-size: 11pt; }
    * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .finding, .dismissed li { break-inside: avoid; }
    h1, h3 { break-after: avoid; }
    pre { white-space: pre-wrap; word-break: break-word; overflow: visible; }
    .diff { overflow: visible; }
    .diff .code { white-space: pre-wrap; word-break: break-word; }
    summary { list-style: none; }
    summary::-webkit-details-marker { display: none; }
  }
</style></head>
<body>
  ${exportHeader}
  <div class="verdict ${verdict[1]}">${verdict[0]}</div>
  ${gateBanner}
  <div class="counts">
    <span>🔴 Critical: <b>${counts.critical}</b></span><span>🟠 High: <b>${counts.high}</b></span>
    <span>🟡 Medium: <b>${counts.medium}</b></span><span>⚪ Low: <b>${counts.low}</b></span>
  </div>
  <h3>Required optimizations (${findings.length})</h3>
  ${items || (dismissed.length ? "<p>No remaining findings.</p>" : "<p>No issues found. 🎉</p>")}
  ${dismissedSection}
  <details class="meta"${forExport ? " open" : ""}><summary>Reviewed files, rules &amp; instructions</summary>
    <p>${fileList}</p><p><b>Rules:</b> ${esc(state.rulesUsed || "Team rules only")}</p><p><b>Instructions:</b> ${esc(instructions || "(none)")}</p>
  </details>
  ${actions}
</body></html>`;
}

module.exports = { activate, deactivate };
