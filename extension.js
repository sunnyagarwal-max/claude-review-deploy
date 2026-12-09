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
const prReview = require("./pr-review");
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
  extContext = context;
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
      refreshPanelModels();
      if (e.affectsConfiguration("reviewDeploy.requireReview")) {
        if (cfg().get("requireReview")) syncAllPending(context);
        else clearPending();
      }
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
    vscode.commands.registerCommand("reviewDeploy.markReviewed", () => markAllReviewed()),
    vscode.commands.registerCommand("reviewDeploy.showLastReview", (uri, uris) => showLastReview(context, uri, uris)),
    vscode.commands.registerCommand("reviewDeploy.changeModel", () => changeModel())
  );
  prReview.register(context, {
    cfg, workspaceRoot, reviewSettings, handleError, writePdfFromHtml, esc, lineDiff, toLines, fenced,
    // The PR chat uses the same model and effort as the review chat.
    chatSettings: () => {
      const c = chatModelSettings(workspaceRoot());
      return { ...reviewSettings(), model: c.model, effort: c.effort };
    }
  });
  refreshReviewedPaths();
  saveSettingsForCli();
  refreshInstalledCliGate(context);
  // Default-deny: code changed outside VS Code (git pull, another editor, a script) or never reviewed is
  // held back too, not only code saved in VS Code. Checked now and whenever source files change on disk.
  const codeWatcher = vscode.workspace.createFileSystemWatcher(
    "**/*.{cls,trigger,page,component,js,ts,html,css,cmp,app,evt,intf,design,auradoc,svg,tokens,xml,json}"
  );
  const onCodeChanged = (uri) => {
    const root = workspaceRoot();
    if (root && uri.scheme === "file" && inPackageDir(root, uri.fsPath)) scheduleSyncPending(context);
  };
  [codeWatcher.onDidCreate, codeWatcher.onDidChange, codeWatcher.onDidDelete].forEach((ev) =>
    context.subscriptions.push(ev(onCodeChanged))
  );
  context.subscriptions.push(codeWatcher);
  setTimeout(() => syncAllPending(context, { notify: true }), 1000);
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
    // The raw setting: it's resolved on each run, so updates of Claude Code (new folders) are picked up.
    claudePath: c.get("claudePath"),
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

/**
 * The "extra instructions" prompt before a review. It shows the model the review will use, with a
 * gear button to change it. Resolves with the text, or undefined if cancelled.
 */
function askInstructions() {
  return new Promise((resolve) => {
    const box = vscode.window.createInputBox();
    const gear = { iconPath: new vscode.ThemeIcon("settings-gear"), tooltip: "Change the Claude model for reviews" };
    const setTitle = () => {
      const r = reviewModelSettings();
      box.title = `Claude Review & Deploy · ${r.model} (effort: ${r.effort})`;
    };
    setTitle();
    box.prompt = "Extra review instructions for this run (optional) — press Enter to skip. ⚙ changes the model.";
    box.placeholder = "e.g. focus on performance for 10k records; check accessibility";
    box.ignoreFocusOut = true;
    box.buttons = [gear];
    let done = false;
    let changing = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      box.dispose();
      resolve(value);
    };
    box.onDidAccept(() => finish(box.value));
    box.onDidHide(() => { if (!changing) finish(undefined); });
    box.onDidTriggerButton(async () => {
      changing = true;
      const draft = box.value;
      box.hide();
      await changeModel("review");
      changing = false;
      setTitle();
      box.value = draft;
      box.show();
    });
    box.show();
  });
}

/**
 * opts.fresh: always run a new review (Re-review buttons). Otherwise, when this component already
 * has a saved review, offer to show it instead of spending tokens on a new one.
 */
async function reviewAndDeploy(context, uri, uris, presetInstructions, dismissed = [], opts = {}) {
  const root = workspaceRoot();
  if (!root) return vscode.window.showErrorMessage("Open your Salesforce DX project folder first.");

  const deployPaths = resolveDeployPaths(uri, uris);
  if (!deployPaths.length) return vscode.window.showErrorMessage("Select a component file or folder to review.");

  if (!opts.fresh) {
    const saved = savedReviewFor(root, deployPaths, true);
    if (saved) {
      const changed = changedSinceReview(root, saved.snapshot).length > 0;
      const pick = await vscode.window.showQuickPick(
        [
          {
            label: "$(history) Show last review",
            description: "no tokens used",
            detail: `${describeSavedReview(saved)}${changed ? " · ⚠ the code has changed since this review" : ""}`,
            show: true
          },
          {
            label: "$(sync) Review again",
            description: "runs a new Claude review",
            detail: changed ? "Recommended: the code has changed since the last review." : "Reviews the current code from scratch."
          }
        ],
        { title: `${componentLabel(deployPaths)} was already reviewed`, placeHolder: "Show the last review, or review again?" }
      );
      if (!pick) return;
      if (pick.show) return showResultsPanel(context, saved);
    }
  }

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
    instructions = await askInstructions();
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

  const reviewedBy = core.currentUser(root);
  const state = {
    root, deployPaths, files, instructions, review, uri, uris, dismissed, snapshot,
    rulesUsed: describeRules(rules),
    reviewedBy,
    overrides: core.overridesSnapshot(rules, reviewSettings(), reviewedBy),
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
  const reviewedBy = core.currentUser(root);
  const state = {
    root, deployPaths, files, instructions: "", review, uri, uris: undefined, dismissed, snapshot,
    rulesUsed: describeRules(rules),
    reviewedBy,
    overrides: core.overridesSnapshot(rules, reviewSettings(), reviewedBy),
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
    const pick = await vscode.window.showErrorMessage(core.claudeNotFoundMessage(), "Set Claude Path", "Install Claude Code");
    if (pick === "Set Claude Path") vscode.commands.executeCommand("workbench.action.openSettings", "reviewDeploy.claudePath");
    else if (pick === "Install Claude Code") vscode.env.openExternal(vscode.Uri.parse("https://claude.com/claude-code"));
    return;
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

/**
 * Deploy from the results panel. Returns true when it succeeded, "changed" if the code changed since
 * the review (re-review first), and false otherwise.
 * hooks: { onFailure(outcome), askClaude() } so the panel can show the errors and offer the chat.
 */
async function deploy(root, deployPaths, snapshot, hooks = {}) {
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
  const org = cfg().get("targetOrg");
  const args = [
    "project", "deploy", "start",
    ...deployPaths.flatMap((p) => ["--source-dir", p]),
    ...(org ? ["--target-org", org] : []),
    "--json"
  ];
  const names = componentLabel(deployPaths);
  const out = deployOutput();
  out.appendLine(`\n[${new Date().toLocaleString()}] sf ${args.map(shellQuote).join(" ")}`);

  const run = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Deploying ${names}${org ? ` to ${org}` : ""}…`,
      cancellable: true
    },
    (_progress, token) => runSf(root, args, token)
  );
  if (run.cancelled) {
    out.appendLine("Cancelled by the user.");
    vscode.window.showWarningMessage(
      "Deployment cancelled. If the org had already accepted it, it may still complete there: check Deployment Status in Setup."
    );
    return false;
  }

  const outcome = interpretDeploy(root, run, deployPaths);
  logDeployOutcome(out, outcome, run);
  if (outcome.ok) {
    vscode.window
      .showInformationMessage(
        `✓ Deployed ${names}${outcome.org ? ` to ${outcome.org}` : ""}` +
          `${outcome.count ? ` (${outcome.count} component${outcome.count === 1 ? "" : "s"})` : ""}.`,
        "Show Details"
      )
      .then((pick) => pick && out.show(true));
    return true;
  }
  showDeployFailure(root, names, outcome, hooks);
  return false;
}

// --- Deploy result -----------------------------------------------------------
//
// The deploy runs `sf project deploy start --json` in the background and reads its JSON result,
// so a failure is reported as a clear message (component errors with file and line, failing tests,
// or what to do about a missing org, expired login, ...) instead of only scrolling past in a terminal.

let deployChannel;
function deployOutput() {
  if (!deployChannel) deployChannel = vscode.window.createOutputChannel("Claude Review & Deploy");
  return deployChannel;
}

const shellQuote = (a) => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : `"${String(a).replace(/"/g, '\\"')}"`);

/** Run the sf CLI. Resolves { code, stdout, stderr, notFound?, cancelled? }. */
function runSf(root, args, token) {
  return new Promise((resolve) => {
    const win = process.platform === "win32";
    // sf is a .cmd script on Windows, which needs a shell; quote the arguments ourselves there.
    const child = win
      ? spawn(`sf ${args.map(shellQuote).join(" ")}`, { cwd: root, shell: true, windowsHide: true, env: sfEnv() })
      : spawn("sf", args, { cwd: root, windowsHide: true, env: sfEnv() });
    let stdout = "";
    let stderr = "";
    let cancelled = false;
    if (token) {
      token.onCancellationRequested(() => {
        cancelled = true;
        child.kill();
      });
    }
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => resolve({ code: -1, stdout, stderr: String(err.message), notFound: err.code === "ENOENT" }));
    child.on("close", (code) => {
      const notFound = (win && code === 9009) || code === 127 || /is not recognized as an internal or external command|sf: (command )?not found/i.test(stderr);
      resolve({ code, stdout, stderr, notFound, cancelled });
    });
  });
}

function sfEnv() {
  return { ...process.env, SF_JSON_TO_STDOUT: "true", FORCE_COLOR: "0", NO_COLOR: "1", SF_AUTOUPDATE_DISABLE: "true", SF_DISABLE_AUTOUPDATE: "true" };
}

/** The JSON object in sf's output (warnings can come before it). */
function parseSfJson(text) {
  const s = String(text || "");
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

const asArray = (v) => (Array.isArray(v) ? v : v ? [v] : []);

/** Where a failure's file is in the workspace, if it can be found. */
function failureFile(root, deployPaths, file) {
  if (!file) return undefined;
  const candidates = [file, path.join(root, file)];
  for (const c of candidates) if (path.isAbsolute(c) && fs.existsSync(c)) return relPath(root, c);
  // mdapi-style names ("classes/Foo.cls"): look for the file inside what was deployed.
  const base = path.basename(file);
  for (const f of collectFiles(deployPaths.filter((p) => fs.existsSync(p)), Infinity).files) {
    if (path.basename(f) === base) return relPath(root, f);
  }
  return undefined;
}

/** Turn sf's result into { ok, title, hint?, failures[], tests[], org?, count?, action? }. */
function interpretDeploy(root, run, deployPaths) {
  const raw = `${run.stderr}\n${run.stdout}`;
  if (run.notFound) {
    return {
      ok: false, failures: [], tests: [], action: "installSf",
      title: "the Salesforce CLI (sf) wasn't found",
      hint: "Install the Salesforce CLI (https://developer.salesforce.com/tools/salesforcecli) and restart VS Code, so that `sf` is on the PATH."
    };
  }
  const json = parseSfJson(run.stdout) || parseSfJson(run.stderr);
  if (!json) {
    const ok = run.code === 0;
    return ok
      ? { ok, failures: [], tests: [] }
      : { ok, failures: [], tests: [], title: `sf exited with code ${run.code}`, hint: raw.trim().split(/\r?\n/).slice(-15).join("\n") };
  }

  const r = json.result || (json.data && typeof json.data === "object" ? json.data : {}) || {};
  const details = r.details || {};
  const failures = [];
  const seen = new Set();
  const add = (f) => {
    const k = `${f.type}|${f.name}|${f.line}|${f.problem}`;
    if (seen.has(k)) return;
    seen.add(k);
    failures.push(f);
  };
  for (const f of asArray(details.componentFailures)) {
    add({
      type: f.componentType || "", name: f.fullName || "", problem: f.problem || "Failed",
      file: failureFile(root, deployPaths, f.fileName), line: Number(f.lineNumber) || 0, column: Number(f.columnNumber) || 0
    });
  }
  if (!failures.length) {
    for (const f of asArray(r.files).filter((x) => x.state === "Failed")) {
      add({
        type: f.type || "", name: f.fullName || "", problem: f.error || "Failed",
        file: failureFile(root, deployPaths, f.filePath), line: Number(f.lineNumber) || 0, column: Number(f.columnNumber) || 0
      });
    }
  }
  const testResult = details.runTestResult || {};
  const tests = asArray(testResult.failures).map((t) => ({
    name: `${t.name || ""}${t.methodName ? `.${t.methodName}` : ""}`,
    problem: t.message || "Failed",
    stack: t.stackTrace || ""
  }));
  const coverage = asArray(testResult.codeCoverageWarnings).map((w) => w.message).filter(Boolean);

  const ok = json.status === 0 && r.success !== false && r.status !== "Failed" && r.status !== "Canceled" && !failures.length && !tests.length;
  const org = r.username || r.targetOrg || (json.context && json.context.targetOrg) || "";
  if (ok) {
    const count = Number(r.numberComponentsDeployed) || asArray(r.files).filter((f) => f.state !== "Failed").length;
    return { ok, failures, tests, org, count };
  }

  const name = String(json.name || json.code || "");
  const message = String(json.message || r.errorMessage || "");
  const suggestions = asArray(json.actions).filter((a) => typeof a === "string");
  const out = { ok: false, failures, tests, org, title: "", hint: "" };
  const unknownOrg = /No authorization information found for (\S+?)\.?(\s|$)/i.exec(message);
  if (failures.length || tests.length) {
    const parts = [];
    if (failures.length) parts.push(`${failures.length} component error${failures.length === 1 ? "" : "s"}`);
    if (tests.length) parts.push(`${tests.length} failing test${tests.length === 1 ? "" : "s"}`);
    out.title = parts.join(" and ");
    if (coverage.length) out.hint = coverage.join("\n");
  } else if (r.status === "Canceled") {
    out.title = "the deployment was canceled in the org";
  } else if (unknownOrg || /NamedOrgNotFound/i.test(name)) {
    out.org = unknownOrg ? unknownOrg[1] : org;
    out.title = `the org "${out.org}" isn't logged in to the Salesforce CLI`;
    out.hint = `Log in to it (sf org login web --alias ${out.org}), or set reviewDeploy.targetOrg / the project's default org to an org you're logged in to.`;
    out.action = "login";
  } else if (/NoDefaultEnvError|NoOrgFound|No default (environment|org|username)|target-org/i.test(`${name} ${message}`)) {
    out.title = "no org to deploy to";
    out.hint = "Authorize an org (\"SFDX: Authorize an Org\", or `sf org login web --set-default`), " +
      "or set reviewDeploy.targetOrg to an org alias.";
    out.action = "setOrg";
  } else if (/expired|INVALID_SESSION_ID|invalid_grant|refresh token|AuthInfo|NamedOrgNotFound|No authorization information/i.test(`${name} ${message}`)) {
    out.title = "the login to the org has expired or isn't valid";
    out.hint = `Log in again: sf org login web${org ? ` --alias ${org}` : ""}`;
    out.action = "login";
  } else if (/NothingToDeploy|No local changes|ComponentSet to be non-empty|nothing to deploy/i.test(`${name} ${message}`)) {
    out.title = "nothing was deployed";
    out.hint = "sf found no files to deploy. The component may be held back by the deploy gate in .forceignore " +
      "(changed since its last review, or with unresolved findings). Re-review it, then deploy again.";
  } else if (/ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|network/i.test(`${message} ${raw}`)) {
    out.title = "the org couldn't be reached";
    out.hint = "Check your network connection (and proxy settings), then try again.";
  } else if (/prerun|deploy gate|claude/i.test(`${name} ${message}`) && /block/i.test(message)) {
    out.title = "the sf CLI deploy gate blocked it";
    out.hint = message;
  } else {
    out.title = message ? message.split(/\r?\n/)[0].slice(0, 300) : `sf exited with code ${run.code}`;
    out.hint = message.split(/\r?\n/).slice(1).join("\n").trim();
  }
  // sf's own suggestions, e.g. "Did you mean "MyOrg"?"
  if (suggestions.length) out.hint = [out.hint, ...suggestions].filter(Boolean).join("\n");
  return out;
}

function describeFailure(f) {
  const where = f.file ? `${f.file}${f.line > 0 ? `:${f.line}` : ""}` : [f.type, f.name].filter(Boolean).join(" ");
  return `${where ? `${where}: ` : ""}${f.problem}`;
}

function logDeployOutcome(out, outcome, run) {
  if (outcome.ok) {
    out.appendLine(`Succeeded${outcome.org ? ` (${outcome.org})` : ""}${outcome.count ? `: ${outcome.count} component(s)` : ""}.`);
    return;
  }
  out.appendLine(`FAILED: ${outcome.title}`);
  if (outcome.hint) out.appendLine(outcome.hint);
  outcome.failures.forEach((f) => out.appendLine(`  • ${describeFailure(f)}`));
  outcome.tests.forEach((t) => out.appendLine(`  • Test ${t.name}: ${t.problem}${t.stack ? `\n      ${t.stack.replace(/\n/g, "\n      ")}` : ""}`));
  out.appendLine("--- sf output ---");
  out.appendLine(`${run.stdout}${run.stderr ? `\n${run.stderr}` : ""}`.trim().slice(0, 20000));
}

/** The error notification for a failed deploy, with what to do next. */
function showDeployFailure(root, names, outcome, hooks = {}) {
  const first = outcome.failures[0] || (outcome.tests[0] && { problem: `Test ${outcome.tests[0].name}: ${outcome.tests[0].problem}` });
  const buttons = ["Show Details"];
  if (outcome.failures.some((f) => f.file)) buttons.push("Open Error");
  if (hooks.askClaude && (outcome.failures.length || outcome.tests.length)) buttons.push("Ask Claude to Fix");
  if (outcome.action === "setOrg") buttons.push("Set Target Org");
  if (outcome.action === "login") buttons.push("Log In");
  if (outcome.action === "installSf") buttons.push("Get the CLI");
  const msg =
    `Deployment of ${names} failed: ${outcome.title}.` +
    (first ? ` ${describeFailure(first)}` : outcome.hint ? ` ${outcome.hint.split("\n")[0]}` : "");
  if (hooks.onFailure) hooks.onFailure(outcome);
  vscode.window.showErrorMessage(msg.slice(0, 600), ...buttons).then(async (pick) => {
    if (pick === "Show Details") deployOutput().show(true);
    else if (pick === "Open Error") {
      const f = outcome.failures.find((x) => x.file);
      const doc = await vscode.workspace.openTextDocument(path.join(root, f.file));
      const line = Math.max(0, f.line - 1);
      vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, selection: new vscode.Range(line, 0, line, 0) });
    } else if (pick === "Ask Claude to Fix") hooks.askClaude();
    else if (pick === "Set Target Org") vscode.commands.executeCommand("workbench.action.openSettings", "reviewDeploy.targetOrg");
    else if (pick === "Log In") {
      const t = vscode.window.terminals.find((x) => x.name === "Claude Review & Deploy") || vscode.window.createTerminal("Claude Review & Deploy");
      t.show();
      t.sendText(`sf org login web${outcome.org ? ` --alias ${shellQuote(outcome.org)}` : ""}`);
    } else if (pick === "Get the CLI") vscode.env.openExternal(vscode.Uri.parse("https://developer.salesforce.com/tools/salesforcecli"));
  });
}

/** The failed deploy shown at the top of the results panel. */
function renderDeployFailureHtml(outcome) {
  if (!outcome) return "";
  const items = [
    ...outcome.failures.map((f) => {
      const where = f.file
        ? `<a href="#" class="loc" data-file="${esc(f.file)}" data-line="${f.line}">${esc(f.file)}${f.line > 0 ? `:${f.line}` : ""}</a>`
        : `<code>${esc([f.type, f.name].filter(Boolean).join(" "))}</code>`;
      return `<li>${where} ${esc(f.problem)}</li>`;
    }),
    ...outcome.tests.map((t) => `<li>Test <code>${esc(t.name)}</code>: ${esc(t.problem)}</li>`)
  ];
  const canAsk = outcome.failures.length || outcome.tests.length;
  return `<div class="deploy-failed">
    <div class="df-title">✖ Deployment failed: ${esc(outcome.title)}</div>
    ${outcome.hint ? `<div class="df-hint">${esc(outcome.hint)}</div>` : ""}
    ${items.length ? `<ul>${items.slice(0, 30).join("")}</ul>${items.length > 30 ? `<div class="df-hint">…and ${items.length - 30} more (Show Details).</div>` : ""}` : ""}
    <div class="df-actions">
      ${canAsk ? `<button class="primary" id="dfAsk">💬 Ask Claude to fix</button>` : ""}
      <button id="dfDetails">Show details</button>
      <button id="dfClose">Hide</button>
    </div>
  </div>`;
}

/** The chat message sent when the developer asks Claude to fix a failed deploy. */
function deployFixPrompt(outcome) {
  const lines = [
    `The deployment to Salesforce failed: ${outcome.title}.`,
    ...outcome.failures.map((f) => `- ${describeFailure(f)}`),
    ...outcome.tests.map((t) => `- Test ${t.name}: ${t.problem}${t.stack ? ` (${t.stack.split("\n")[0]})` : ""}`),
    "Explain the cause briefly and propose the changes that fix it."
  ];
  return lines.join("\n");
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
  persistReview(state); // so it can be shown again later without another review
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
  if (e.pending) return e.neverReviewed ? "never reviewed by Claude" : "not reviewed since it last changed";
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

let syncTimer;
function scheduleSyncPending(context) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => syncAllPending(context), 1500);
}

/**
 * With requireReview, hold back every code component that has no up-to-date Claude review (see
 * core.syncPending), so SFDX: Deploy, deploy-on-save and sf can't deploy unreviewed code.
 * notify: tell the developer once per VS Code session if unreviewed components were found.
 */
function syncAllPending(context, { notify = false } = {}) {
  const root = workspaceRoot();
  if (!root || !cfg().get("requireReview")) return;
  let held = [];
  try {
    const gate = readGate(root);
    const { changed, newlyHeld } = core.syncPending(root, gate);
    if (changed) {
      core.writeGate(root, gate);
      refreshGateUi();
    }
    held = newlyHeld;
  } catch {
    return; /* never get in the way of the editor; the next file change retries */
  }
  if (!notify || !held.length || context.workspaceState.get("hidePendingNotice")) return;
  const gate = readGate(root);
  const never = held.filter((k) => gate.pending[k] && gate.pending[k].neverReviewed).length;
  vscode.window
    .showWarningMessage(
      `${held.length} Apex/LWC/Aura/Visualforce component(s) have no up-to-date Claude review` +
        `${never ? ` (${never} never reviewed)` : ""} and are now held back from every deploy until they're reviewed.`,
      "Show List",
      "Mark Current Code as Reviewed",
      "Don't Show Again"
    )
    .then((pick) => {
      if (pick === "Show List") showBlocked(context);
      else if (pick === "Mark Current Code as Reviewed") markAllReviewed();
      else if (pick === "Don't Show Again") context.workspaceState.update("hidePendingNotice", true);
    });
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
      else if (pick === "Re-review") reviewAndDeploy(context, doc.uri, undefined, undefined, [], { fresh: true });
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
      else if (pick === "Re-review") reviewAndDeploy(context, target, undefined, undefined, [], { fresh: true });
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
      `${names} ${entries.every((e) => e.neverReviewed) ? "has never been reviewed by Claude" : "changed since its last Claude review"}, so deploys of it are held back until it's reviewed ` +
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
        description: `${e.neverReviewed ? "never reviewed by Claude" : "changed since its last review"}; deploys are held back until it's reviewed`,
        pendingEntry: e
      });
      continue;
    }
    const saved = savedReviewFor(root, e.paths.map((p) => path.join(root, p)), false);
    if (saved) {
      items.push({
        label: `$(history) Open last review of ${e.name}`,
        description: "findings, fixes and chat — no tokens used",
        saved
      });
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
  if (pick.saved) return showResultsPanel(context, pick.saved);
  if (pick.entry) return reviewAndDeploy(context, vscode.Uri.file(path.join(root, pick.entry.paths[0])), undefined, undefined, [], { fresh: true });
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

// --- Saved reviews ---------------------------------------------------------
//
// Every review (with its dismissed findings, applied fixes and chats) is saved in this workspace's
// extension storage, so it can be shown again later, even after VS Code restarts, without running
// Claude again. Only the latest review of each component is kept.

const SAVED_REVIEWS_KEY = "savedReviews";
const MAX_SAVED_REVIEWS = 50;
const openPanels = new Map(); // review key -> { panel, state }
let extContext;

const reviewKey = (root, deployPaths) => deployPaths.map((p) => relPath(root, p)).sort().join("|");

function savedReviews() {
  return (extContext && extContext.workspaceState.get(SAVED_REVIEWS_KEY)) || {};
}

/** The parts of a review state that are worth keeping (no panel/job bookkeeping). */
function serializeReview(state) {
  return {
    root: state.root,
    deployPaths: state.deployPaths,
    files: state.files,
    instructions: state.instructions || "",
    review: state.review,
    dismissed: state.dismissed || [],
    snapshot: state.snapshot || {},
    rulesUsed: state.rulesUsed,
    reviewedBy: state.reviewedBy,
    overrides: state.overrides,
    reviewedAt: new Date(state.reviewedAt).toISOString(),
    model: state.model,
    effort: state.effort,
    uri: state.uri && state.uri.fsPath,
    uris: Array.isArray(state.uris) ? state.uris.map((u) => u.fsPath) : undefined,
    chats: state.chats || {}
  };
}

function deserializeReview(data) {
  const state = {
    ...data,
    reviewedAt: new Date(data.reviewedAt),
    uri: data.uri ? vscode.Uri.file(data.uri) : vscode.Uri.file(data.deployPaths[0]),
    uris: data.uris ? data.uris.map((p) => vscode.Uri.file(p)) : undefined,
    chats: data.chats || {},
    restored: true
  };
  // New chat messages and edits must not reuse ids from the saved chats.
  for (const thread of Object.values(state.chats)) {
    for (const m of thread) {
      nextChatMsgId = Math.max(nextChatMsgId, (m.id || 0) + 1);
      for (const e of m.edits || []) nextEditId = Math.max(nextEditId, (e.id || 0) + 1);
    }
  }
  return state;
}

const pendingSaves = new Map();

/** Save a review (debounced; chats and dismissals save it often). */
function persistReview(state) {
  if (!extContext || !state || !state.root || !state.review) return;
  const key = reviewKey(state.root, state.deployPaths);
  // Debounced per review (not per component), so saving an older review never cancels a newer one's save.
  clearTimeout(pendingSaves.get(state));
  pendingSaves.set(
    state,
    setTimeout(() => {
      pendingSaves.delete(state);
      const current = savedReviews()[key];
      // An older panel still open (e.g. after deploy-on-save reviewed the code again) must not overwrite a newer review.
      if (current && new Date(current.reviewedAt) > new Date(state.reviewedAt)) return;
      const all = { ...savedReviews(), [key]: serializeReview(state) };
      // Keep the most recent reviews only.
      const keys = Object.keys(all).sort((a, b) => String(all[b].reviewedAt).localeCompare(String(all[a].reviewedAt)));
      for (const k of keys.slice(MAX_SAVED_REVIEWS)) delete all[k];
      extContext.workspaceState.update(SAVED_REVIEWS_KEY, all).then(() => refreshReviewedPaths(), () => {});
    }, 300)
  );
}

/**
 * The latest review covering these paths: an open panel's live review first, then a saved one.
 * With exact, only a review of exactly these paths; otherwise also one whose component contains them.
 */
function savedReviewFor(root, deployPaths, exact) {
  const key = reviewKey(root, deployPaths);
  const all = savedReviews();
  const live = openPanels.get(key);
  if (live && !(all[key] && new Date(all[key].reviewedAt) > new Date(live.state.reviewedAt))) return live.state;
  let data = all[key];
  if (!data && !exact) {
    data = Object.values(all)
      .filter((r) => r.root === root && deployPaths.some((p) => r.deployPaths.some((d) => isInside(p, d) || isInside(d, p))))
      .sort((a, b) => String(b.reviewedAt).localeCompare(String(a.reviewedAt)))[0];
    const liveMatch = data && openPanels.get(reviewKey(root, data.deployPaths));
    if (liveMatch && !(new Date(data.reviewedAt) > new Date(liveMatch.state.reviewedAt))) return liveMatch.state;
  }
  return data ? deserializeReview(data) : undefined;
}

function describeSavedReview(state) {
  const findings = state.review.findings;
  const when = new Date(state.reviewedAt).toLocaleString();
  const bypasses = bypassCount(state);
  return `Reviewed ${when} · ${findings.length ? `${describeCounts(findings)} finding(s)` : "no open findings"}` +
    `${(state.dismissed || []).length ? ` · ${state.dismissed.length} dismissed` : ""}` +
    `${bypasses ? ` · ⚠ ${bypasses} override(s)/bypass(es)` : ""}`;
}

/** Files and folders that have a saved review, for the "Show Last Claude Review" menu condition. */
function refreshReviewedPaths() {
  const root = workspaceRoot();
  if (!root) return;
  const out = new Set();
  const add = (p) => {
    out.add(p);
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
      /* removed since */
    }
  };
  const reviews = [...Object.values(savedReviews()), ...[...openPanels.values()].map((o) => o.state)];
  for (const r of reviews) if (r.root === root) r.deployPaths.forEach(walk);
  vscode.commands.executeCommand("setContext", "reviewDeploy.reviewedPaths", [...out]);
}

/** "Show Last Claude Review": reopen a component's last review without running Claude. */
async function showLastReview(context, uri, uris) {
  const root = workspaceRoot();
  if (!root) return;
  const hasTarget = (uri && uri.fsPath) || (Array.isArray(uris) && uris.length);
  if (hasTarget) {
    const saved = savedReviewFor(root, resolveDeployPaths(uri, uris), false);
    if (saved) return showResultsPanel(context, saved);
    const pick = await vscode.window.showInformationMessage(
      "This component hasn't been reviewed yet (or its review is no longer saved).",
      "Review Now"
    );
    if (pick) reviewAndDeploy(context, uri, uris, undefined, [], { fresh: true });
    return;
  }
  // From the command palette: choose from every saved review.
  const all = Object.values(savedReviews())
    .filter((r) => r.root === root)
    .sort((a, b) => String(b.reviewedAt).localeCompare(String(a.reviewedAt)));
  if (!all.length) return vscode.window.showInformationMessage("No saved reviews yet. Run Review & Deploy with Claude on a component first.");
  const pick = await vscode.window.showQuickPick(
    all.map((r) => ({
      label: componentLabel(r.deployPaths),
      description: r.deployPaths.map((p) => relPath(root, path.dirname(p))).filter((v, i, a) => a.indexOf(v) === i).join(", "),
      detail: describeSavedReview(r),
      data: r
    })),
    { title: "Show a saved Claude review (no tokens used)", matchOnDescription: true }
  );
  if (pick) showResultsPanel(context, savedReviewFor(root, pick.data.deployPaths, true));
}

// --- Results webview -------------------------------------------------------

function showResultsPanel(context, state) {
  const key = reviewKey(state.root, state.deployPaths);
  const open = openPanels.get(key);
  if (open && open.state === state) {
    open.panel.reveal(undefined, false);
    return;
  }
  // A newer review (or another copy of it) replaces the panel already showing this component.
  if (open) open.panel.dispose();

  const panel = vscode.window.createWebviewPanel(
    "reviewDeployResults",
    `Review: ${state.deployPaths.map((p) => path.basename(p)).join(", ")}`,
    vscode.ViewColumn.Beside,
    // Keep the chat (and fixes marked applied) when the panel goes to a background tab.
    { enableScripts: true, retainContextWhenHidden: true }
  );
  state.chats = state.chats || {};
  state.chatAutoApply = Boolean(context.globalState.get("chatAutoApply"));
  state.chatHeight = Number(context.globalState.get("chatHeight")) || CHAT_DEFAULT_HEIGHT;
  state.panelDisposed = false;
  panel.webview.html = renderHtml(panel.webview, state);
  openPanels.set(key, { panel, state });
  persistReview(state);
  panel.onDidDispose(() => {
    state.panelDisposed = true;
    if (state.chatJob && state.chatJob.cancel) state.chatJob.cancel();
    if (openPanels.get(key) && openPanels.get(key).panel === panel) openPanels.delete(key);
    persistReview(state);
  });

  panel.webview.onDidReceiveMessage(async (msg) => {
    if (/^(chat|chatStop|chatAutoApply|chatResize|applyEdit|applyAll|showEdit)$/.test(msg.type)) {
      return handleChatMessage(context, panel, state, msg);
    }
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
      if (idx !== -1) {
        const [f] = from.splice(idx, 1);
        if (msg.type === "dismiss") {
          // A dismissal bypasses the review: record who did it, when, and whether it was blocking deployment.
          f.dismissedBy = core.currentUser(state.root);
          f.dismissedAt = new Date().toISOString();
          f.wasBlocking = blockingFindings({ findings: [f] }).length > 0;
        } else {
          delete f.dismissedBy;
          delete f.dismissedAt;
          delete f.wasBlocking;
        }
        to.push(f);
      }
      updateGate(state); // dismissed findings no longer block deployment
      // Re-render, keeping the scroll position, which findings were expanded, and the chat.
      panel.webview.html = renderHtml(panel.webview, state, {
        view: { scrollY: msg.scrollY, openIds: msg.openIds, chat: msg.chat }
      });
    } else if (msg.type === "showdiff") {
      const f = state.review.findings.find((x) => x.id === msg.id);
      if (f) {
        await showFixInEditor(state.root, f, () => {
          // Swap the finding's button for an "applied" note without re-rendering (keeps scroll/expansion).
          postToPanel(panel, state, { type: "applied", id: f.id });
          persistReview(state);
        });
      }
    } else if (msg.type === "download") {
      await downloadReport(state);
    } else if (msg.type === "deploy") {
      if (state.deploying) return;
      state.deploying = true;
      postToPanel(panel, state, { type: "deploying", busy: true });
      const askClaude = () => {
        if (!state.lastDeployFailure || state.panelDisposed) return;
        panel.reveal(undefined, false);
        postToPanel(panel, state, { type: "openChat", thread: "all" });
        sendChat(panel, state, "all", deployFixPrompt(state.lastDeployFailure));
      };
      let result;
      try {
        result = await deploy(state.root, state.deployPaths, state.snapshot, {
          askClaude,
          onFailure: (outcome) => {
            state.lastDeployFailure = outcome;
            postToPanel(panel, state, { type: "deployResult", html: renderDeployFailureHtml(outcome) });
          }
        });
      } finally {
        state.deploying = false;
        postToPanel(panel, state, { type: "deploying", busy: false });
      }
      if (result === true) {
        state.lastDeployFailure = undefined;
        postToPanel(panel, state, { type: "deployResult", html: "" });
      }
      if (result === "changed") {
        // Code edited (or a fix applied) after this review: review the current code before deploying it.
        vscode.window.showInformationMessage("The code changed since this review, so Claude is reviewing it again before deploying.");
        panel.dispose();
        reviewAndDeploy(context, state.uri, state.uris, state.instructions, state.dismissed, { fresh: true });
      } else if (result) panel.dispose();
    } else if (msg.type === "deployAsk") {
      if (state.lastDeployFailure && !state.chatJob) sendChat(panel, state, "all", deployFixPrompt(state.lastDeployFailure));
    } else if (msg.type === "deployDetails") {
      deployOutput().show(true);
    } else if (msg.type === "deployHide") {
      state.lastDeployFailure = undefined;
    } else if (msg.type === "changeModel") {
      await changeModel(msg.target === "chat" ? "chat" : "review");
    } else if (msg.type === "rereview") {
      panel.dispose();
      reviewAndDeploy(context, state.uri, state.uris, state.instructions, state.dismissed, { fresh: true });
    } else if (msg.type === "cancel") {
      panel.dispose();
    }
  });
}

// --- Chat about the review -------------------------------------------------
//
// The results panel has a chat: one thread for the whole review ("all") and one per finding
// (keyed by finding id), opened from the 💬 button on the finding. Claude answers questions and
// proposes code changes as exact edits, shown as diffs with Apply / Show in editor buttons (or
// applied straight away with "Apply changes automatically"). Edits are limited to the reviewed files.

let nextChatMsgId = 1;
let nextEditId = 1;

function postToPanel(panel, state, message) {
  if (state.panelDisposed) return;
  try {
    panel.webview.postMessage(message).then(undefined, () => {});
  } catch {
    /* disposed */
  }
}

function chatThread(state, key) {
  return (state.chats[key] = state.chats[key] || []);
}

/** Open findings in panel order, with the number the panel shows. */
function numberedFindings(state) {
  return sortedFindings(state.review);
}

/** "#3" for an open finding, or a description for a dismissed one. */
function findingLabel(state, id) {
  const n = numberedFindings(state).findIndex((f) => f.id === id);
  if (n !== -1) return `#${n + 1}`;
  return (state.dismissed || []).some((f) => f.id === id) ? "a dismissed finding" : "";
}

function findingById(state, id) {
  return state.review.findings.find((f) => f.id === id) || (state.dismissed || []).find((f) => f.id === id);
}

/** A chat thread key the panel can show: "all", or the id of an open or dismissed finding. */
function validThread(state, key) {
  return key !== "all" && findingById(state, Number(key)) ? String(Number(key)) : "all";
}

function userMessageCount(state, key) {
  return ((state.chats || {})[key] || []).filter((m) => m.role === "user").length;
}

/** A chat edit in the shape locateFix / showFixInEditor / writeFix use. */
function editAsFix(e) {
  return {
    file: e.file,
    fixStartLine: e.startLine,
    fixEndLine: e.endLine,
    originalCode: e.originalCode,
    replacementCode: e.replacementCode,
    suggestedCode: "",
    title: e.description || "Change from chat"
  };
}

/** Check an edit Claude proposed: it must quote existing code in one of the reviewed files. */
function normalizeEdit(state, raw, numbering) {
  const file = String(raw.file || "").replace(/\\/g, "/").replace(/^\.?\//, "");
  const same = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
  const reviewed = state.files.map((f) => relPath(state.root, f)).find((r) => same(r, file));
  const finding = numbering[Number(raw.findingNumber) - 1];
  const e = {
    id: nextEditId++,
    file: reviewed || file,
    startLine: Number(raw.startLine) || 0,
    endLine: Number(raw.endLine) || Number(raw.startLine) || 0,
    originalCode: String(raw.originalCode || ""),
    replacementCode: String(raw.replacementCode == null ? "" : raw.replacementCode),
    description: String(raw.description || ""),
    findingId: finding ? finding.id : 0,
    findingNumber: finding ? Number(raw.findingNumber) : 0,
    status: "pending",
    note: ""
  };
  if (!reviewed) {
    e.status = "invalid";
    e.note = `${file || "This file"} isn't part of this review, so the change can't be applied from here.`;
  } else if (!hasFix(editAsFix(e))) {
    e.status = "invalid";
    e.note = "Claude didn't quote the exact code to replace, so this change can't be applied automatically.";
  }
  return e;
}

function findEdit(state, id) {
  for (const thread of Object.values(state.chats)) {
    for (const m of thread) {
      const e = (m.edits || []).find((x) => x.id === id);
      if (e) return { e, m };
    }
  }
  return {};
}

function findChatMessage(state, id) {
  for (const thread of Object.values(state.chats)) {
    const m = thread.find((x) => x.id === id);
    if (m) return m;
  }
  return undefined;
}

/** A chat edit was written to its file: mark it, and the finding it addresses, as applied. */
function markEditApplied(panel, state, e) {
  e.status = "applied";
  e.note = "";
  const f = state.review.findings.find((x) => x.id === e.findingId);
  if (f && !f.applied) {
    f.applied = true;
    postToPanel(panel, state, { type: "applied", id: f.id });
  }
}

/** Apply a chat message's pending edits one after another. Returns how many were applied. */
async function applyChatEdits(panel, state, edits) {
  let applied = 0;
  for (const e of edits) {
    if (e.status !== "pending") continue;
    const result = await writeFix(state.root, editAsFix(e));
    if (result.cancelled) break;
    if (result.error) {
      e.status = "failed";
      e.note = result.error;
      continue;
    }
    markEditApplied(panel, state, e);
    applied++;
  }
  if (applied) vscode.window.setStatusBarMessage(`$(check) Applied ${applied} change(s) from the Claude chat`, 5000);
  return applied;
}

function refreshChatMessage(panel, state, m) {
  postToPanel(panel, state, { type: "chatMessageUpdate", id: m.id, html: renderChatMessage(state, m) });
  persistReview(state);
}

/** A setting's value only if someone set it (folder, workspace or user settings), not the extension default. */
function explicitSetting(key) {
  const i = cfg().inspect(key);
  if (!i) return undefined;
  const v = [i.workspaceFolderValue, i.workspaceValue, i.globalValue].find((x) => x !== undefined && x !== "");
  return v === undefined ? undefined : v;
}

/**
 * Claude Code's own model / effort for this project: .claude/settings.local.json, then
 * .claude/settings.json, then ~/.claude/settings.json (the first file that sets it wins).
 */
function claudeCodeSetting(root, pick) {
  const files = [
    root && path.join(root, ".claude", "settings.local.json"),
    root && path.join(root, ".claude", "settings.json"),
    path.join(os.homedir(), ".claude", "settings.json")
  ].filter(Boolean);
  for (const file of files) {
    try {
      const value = pick(JSON.parse(fs.readFileSync(file, "utf8")) || {});
      if (typeof value === "string" && value.trim()) return { value: value.trim(), file };
    } catch {
      /* missing or unreadable */
    }
  }
  return undefined;
}

const shortPath = (root, file) =>
  root && isInside(file, root) ? relPath(root, file) : file.replace(os.homedir(), "~").split(path.sep).join("/");

/**
 * Model and effort for the chat, from the first place that sets them:
 *   1. reviewDeploy.chatModel / reviewDeploy.chatEffort
 *   2. reviewDeploy.model / reviewDeploy.effort, as set for this project (workspace) or by you (user settings)
 *   3. Claude Code's settings for this project (.claude/settings*.json, then ~/.claude/settings.json)
 *   4. the extension's defaults
 */
function chatModelSettings(root) {
  let model, modelSource;
  const chatModel = explicitSetting("chatModel");
  const reviewModel = explicitSetting("model");
  const ccModel = claudeCodeSetting(root, (s) => s.model);
  if (chatModel) [model, modelSource] = [chatModel, "reviewDeploy.chatModel setting"];
  else if (reviewModel) [model, modelSource] = [reviewModel, "reviewDeploy.model setting (same as the review)"];
  else if (ccModel) [model, modelSource] = [ccModel.value, `Claude Code settings in ${shortPath(root, ccModel.file)}`];
  else [model, modelSource] = [cfg().get("model") || core.DEFAULT_SETTINGS.model, "extension default (same as the review)"];

  let effort, effortSource;
  const chatEffort = explicitSetting("chatEffort");
  const reviewEffort = explicitSetting("effort");
  const ccEffort = claudeCodeSetting(root, (s) => (s.modelSettings && s.modelSettings[model] && s.modelSettings[model].effortLevel) || s.effortLevel);
  if (chatEffort) [effort, effortSource] = [chatEffort, "reviewDeploy.chatEffort setting"];
  else if (reviewEffort) [effort, effortSource] = [reviewEffort, "reviewDeploy.effort setting (same as the review)"];
  else if (ccEffort) [effort, effortSource] = [ccEffort.value, `Claude Code settings in ${shortPath(root, ccEffort.file)}`];
  else [effort, effortSource] = [cfg().get("effort") || core.DEFAULT_SETTINGS.effort, "extension default (same as the review)"];

  return { model, effort, modelSource, effortSource };
}

// --- Choosing the Claude model ------------------------------------------------

const MODEL_CHOICES = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", detail: "Most thorough: best for reviews of complex or security-sensitive code" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", detail: "Balanced speed, depth and cost" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", detail: "Fastest and lowest cost: good for quick questions in the chat" },
  { id: "claude-fable-5-2", label: "Claude Fable 5.2", detail: "" }
];
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** The model and effort the next review will use. */
function reviewModelSettings() {
  return { model: cfg().get("model") || core.DEFAULT_SETTINGS.model, effort: cfg().get("effort") || core.DEFAULT_SETTINGS.effort };
}

/**
 * Let the developer pick the Claude model (and effort) for reviews or for the chat.
 * Saved in this project's workspace settings (.vscode/settings.json).
 * target: "review" | "chat" | undefined (ask which)
 */
async function changeModel(target) {
  const root = workspaceRoot();
  if (!target) {
    const r = reviewModelSettings();
    const c = chatModelSettings(root);
    const pick = await vscode.window.showQuickPick(
      [
        { label: "$(checklist) Model for reviews", description: `${r.model} · ${r.effort}`, target: "review" },
        { label: "$(comment-discussion) Model for the chat", description: `${c.model} · ${c.effort}`, target: "chat" }
      ],
      { title: "Change the Claude model" }
    );
    if (!pick) return;
    target = pick.target;
  }

  const current = target === "chat" ? chatModelSettings(root) : reviewModelSettings();
  const chatOwn = target === "chat" && explicitSetting("chatModel");
  const items = [];
  if (target === "chat") {
    items.push({
      label: `${chatOwn ? "" : "$(check) "}Same as the project`,
      description: "reviewDeploy.model, else Claude Code's project settings",
      inherit: true
    });
    items.push({ label: "", kind: vscode.QuickPickItemKind.Separator });
  }
  for (const m of MODEL_CHOICES) {
    const isCurrent = current.model === m.id && (target !== "chat" || chatOwn);
    items.push({ label: `${isCurrent ? "$(check) " : ""}${m.label}`, description: m.id, detail: m.detail || undefined, id: m.id });
  }
  const known = MODEL_CHOICES.some((m) => m.id === current.model);
  if (!known && (target !== "chat" || chatOwn)) {
    items.push({ label: `$(check) ${current.model}`, description: "current", id: current.model });
  }
  items.push({ label: "$(edit) Other model ID…", other: true });

  const pick = await vscode.window.showQuickPick(items, {
    title: target === "chat" ? "Claude model for the chat" : "Claude model for reviews",
    placeHolder: `Now: ${current.model} · effort ${current.effort}. Saved for this project.`
  });
  if (!pick) return;
  let model = pick.id;
  if (pick.other) {
    model = await vscode.window.showInputBox({
      title: "Claude model ID",
      prompt: "A model ID or alias that Claude Code accepts, for example claude-opus-5-5 or sonnet",
      value: current.model,
      ignoreFocusOut: true,
      validateInput: (v) => (/^[\w.:@\-[\]]+$/.test(v.trim()) ? undefined : "Enter a model ID without spaces")
    });
    if (!model) return;
    model = model.trim();
  }

  const effortItems = [
    { label: `$(arrow-right) Keep effort: ${current.effort}`, keep: true },
    ...(target === "chat" ? [{ label: "Same as the project", inherit: true }] : []),
    ...EFFORTS.map((e) => ({
      label: `${e === current.effort ? "$(check) " : ""}${e}`,
      description: { low: "fastest", medium: "", high: "thorough", xhigh: "very thorough", max: "slowest, most tokens" }[e],
      effort: e
    }))
  ];
  const effortPick = await vscode.window.showQuickPick(effortItems, {
    title: "Effort: how deeply Claude thinks",
    placeHolder: "Higher effort is more thorough but slower and uses more tokens. Esc keeps the current effort."
  });

  const target_ = vscode.ConfigurationTarget.Workspace;
  const modelKey = target === "chat" ? "chatModel" : "model";
  const effortKey = target === "chat" ? "chatEffort" : "effort";
  try {
    await cfg().update(modelKey, pick.inherit ? undefined : model, target_);
    if (effortPick && !effortPick.keep) await cfg().update(effortKey, effortPick.inherit ? undefined : effortPick.effort, target_);
  } catch (err) {
    return vscode.window.showErrorMessage(`Could not save the model setting: ${err && err.message ? err.message : err}`);
  }
  const now = target === "chat" ? chatModelSettings(root) : reviewModelSettings();
  vscode.window.showInformationMessage(
    target === "chat"
      ? `The chat now uses ${now.model} (effort ${now.effort}) in this project.`
      : `Reviews now use ${now.model} (effort ${now.effort}) in this project. Click Re-review to review again with it.`
  );
}

/** Update the model shown in open results panels after a settings change. */
function refreshPanelModels() {
  for (const { panel, state } of openPanels.values()) {
    postToPanel(panel, state, { type: "models", review: reviewModelChipHtml(), chat: chatModelChipHtml(state.root) });
  }
}

/** "Next review: model · effort" at the top of the results panel; click to change it. */
function reviewModelChipHtml() {
  const r = reviewModelSettings();
  return `<button class="model-chip" data-target="review" title="Change the Claude model for reviews (saved for this project)">⚙ Next review: ${esc(r.model)} · ${esc(r.effort)}</button>`;
}

function chatModelChipHtml(root) {
  const m = chatModelSettings(root);
  // Short name ("Opus 5.5") so it fits on the header line; the full ID is in the tooltip.
  const known = MODEL_CHOICES.find((c) => c.id === m.model);
  const short = known ? known.label.replace(/^Claude /, "") : m.model.replace(/^claude-/, "");
  return `<button class="chat-model model-chip" data-target="chat" title="${esc(`Chat model: ${m.model} (${m.modelSource}).\nEffort: ${m.effort} (${m.effortSource}).\nClick to change.`)}">${esc(short)} · ${esc(m.effort)} ▾</button>`;
}

function chatErrorText(err) {
  const msg = String(err && err.message ? err.message : err);
  if (msg === "CLAUDE_NOT_FOUND") {
    return core.claudeNotFoundMessage();
  }
  if (/log ?in|not logged|authenticat|\/login/i.test(msg)) {
    return "Claude Code is not signed in. Run `claude` in a terminal and sign in, then try again.";
  }
  return `Claude couldn't answer: ${msg}`;
}

async function handleChatMessage(context, panel, state, msg) {
  if (msg.type === "chat") return sendChat(panel, state, msg.thread, msg.text);
  if (msg.type === "chatStop") {
    if (state.chatJob && state.chatJob.cancel) state.chatJob.cancel();
    return;
  }
  if (msg.type === "chatAutoApply") {
    state.chatAutoApply = Boolean(msg.value);
    return context.globalState.update("chatAutoApply", state.chatAutoApply);
  }
  if (msg.type === "chatResize") {
    const h = Number(msg.height);
    if (!(h > 0)) return;
    state.chatHeight = Math.min(CHAT_MAX_HEIGHT, Math.max(CHAT_MIN_HEIGHT, h));
    return context.globalState.update("chatHeight", state.chatHeight);
  }
  if (msg.type === "applyEdit" || msg.type === "applyAll") {
    const m = msg.type === "applyAll" ? findChatMessage(state, Number(msg.id)) : findEdit(state, Number(msg.id)).m;
    if (!m) return;
    const edits = msg.type === "applyAll" ? m.edits || [] : [findEdit(state, Number(msg.id)).e];
    await applyChatEdits(panel, state, edits);
    return refreshChatMessage(panel, state, m);
  }
  if (msg.type === "showEdit") {
    const { e, m } = findEdit(state, Number(msg.id));
    if (!e || e.status !== "pending") return;
    await showFixInEditor(state.root, editAsFix(e), () => {
      markEditApplied(panel, state, e);
      refreshChatMessage(panel, state, m);
    });
  }
}

/** Send one chat message to Claude and show the reply (and its proposed edits) in the thread. */
async function sendChat(panel, state, thread, text) {
  text = String(text || "").trim();
  if (!text || state.chatJob) return;
  const key = validThread(state, thread);
  const history = chatThread(state, key).slice();

  const userMsg = { id: nextChatMsgId++, role: "user", text };
  chatThread(state, key).push(userMsg);
  const append = (m) =>
    postToPanel(panel, state, {
      type: "chatMessage",
      thread: key,
      html: renderChatMessage(state, m),
      count: userMessageCount(state, key)
    });
  append(userMsg);

  const job = (state.chatJob = {});
  postToPanel(panel, state, { type: "chatBusy", busy: true });

  // Number findings as the panel shows them, so "finding 3" means the same thing to both.
  const numbering = numberedFindings(state);
  const findings = numbering.map((f, i) => ({
    ...f,
    number: i + 1,
    status: f.applied ? "fix applied, not re-reviewed yet" : "open"
  }));
  const focusFinding = key === "all" ? undefined : findingById(state, Number(key));
  const focusNumber = focusFinding ? numbering.indexOf(focusFinding) + 1 : 0;
  const focus = !focusFinding ? null : focusNumber ? { number: focusNumber } : { title: focusFinding.title, dismissed: true };
  const withNumbers = history.map((m) =>
    m.edits ? { ...m, edits: m.edits.map((e) => ({ ...e, findingNumber: Number(findingLabel(state, e.findingId).slice(1)) || 0 })) } : m
  );

  try {
    const result = await core.runChat(
      state.root,
      {
        files: state.files,
        rules: loadRules(state.root),
        instructions: state.instructions,
        findings,
        dismissed: state.dismissed || [],
        focus,
        history: withNumbers,
        message: text
      },
      (() => {
        const { model, effort } = chatModelSettings(state.root);
        return { ...reviewSettings(), model, effort, onCancel: (fn) => (job.cancel = fn) };
      })()
    );
    const reply = {
      id: nextChatMsgId++,
      role: "assistant",
      text: String(result.reply || ""),
      edits: (result.edits || []).map((e) => normalizeEdit(state, e, numbering))
    };
    chatThread(state, key).push(reply);
    if (state.chatAutoApply && !state.panelDisposed) await applyChatEdits(panel, state, reply.edits);
    append(reply);
  } catch (err) {
    const note = { id: nextChatMsgId++, role: "error", text: err instanceof CancelledError ? "Stopped." : chatErrorText(err) };
    chatThread(state, key).push(note);
    append(note);
  } finally {
    state.chatJob = undefined;
    postToPanel(panel, state, { type: "chatBusy", busy: false });
    persistReview(state);
  }
}

/** Claude's reply as HTML: escaped text with fenced code blocks, `inline code` and **bold**. */
function chatTextHtml(s) {
  return String(s || "")
    .split(/```[^\n`]*\n?([\s\S]*?)```/g)
    .map((part, i) =>
      i % 2
        ? `<pre><code>${esc(part.replace(/\n$/, ""))}</code></pre>`
        : esc(part.replace(/^\n+|\n+$/g, ""))
            .replace(/`([^`\n]+)`/g, "<code>$1</code>")
            .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
            .replace(/\n/g, "<br>")
    )
    .join("");
}

const codeLines = (s) => (s === "" ? [] : toLines(s));

function renderEditHtml(state, e) {
  const live = e.status === "pending" || e.status === "failed" ? fixDiff(state.root, editAsFix(e)) : null;
  const lines = live ? live.lines : lineDiff(codeLines(e.originalCode), codeLines(e.replacementCode), e.startLine || 1);
  const range = e.startLine > 0 ? `:${e.startLine}${e.endLine > e.startLine ? `-${e.endLine}` : ""}` : "";
  const label = e.findingId ? findingLabel(state, e.findingId) : "";
  let footer;
  if (e.status === "pending") {
    footer = `<button class="applyEdit primary" data-edit="${e.id}">✓ Apply</button>
      <button class="showEdit" data-edit="${e.id}">⇄ Show in editor</button>`;
  } else if (e.status === "applied") {
    footer = `<span class="applied">✓ Applied to ${esc(path.basename(e.file))}</span>`;
  } else {
    footer = `<span class="stale">⚠ ${esc(e.note)}</span>`;
  }
  return `<div class="edit" data-edit="${e.id}">
      <div class="edit-head"><code>${esc(e.file)}${range}</code>${label ? ` <span class="for">${esc(label)}</span>` : ""}
        ${e.description ? `<div>${esc(e.description)}</div>` : ""}</div>
      ${live && live.stale && e.status === "pending" ? `<div class="stale">⚠ This code has changed since Claude proposed the edit. Ask again for an up-to-date change.</div>` : ""}
      <div class="diff">${diffRowsHtml(lines)}</div>
      <div class="edit-actions">${footer}</div>
    </div>`;
}

function renderChatMessage(state, m) {
  if (m.role === "user") {
    return `<div class="msg user" data-msg="${m.id}"><div class="who">You</div><div class="text plain">${esc(m.text)}</div></div>`;
  }
  if (m.role === "error") {
    return `<div class="msg error" data-msg="${m.id}"><div class="text">${esc(m.text)}</div></div>`;
  }
  const pending = (m.edits || []).filter((e) => e.status === "pending");
  return `<div class="msg claude" data-msg="${m.id}"><div class="who">Claude</div>
    ${m.text ? `<div class="text">${chatTextHtml(m.text)}</div>` : ""}
    ${(m.edits || []).map((e) => renderEditHtml(state, e)).join("")}
    ${pending.length > 1 ? `<button class="applyAll primary" data-msg="${m.id}">✓ Apply all ${pending.length} changes</button>` : ""}
  </div>`;
}

const CHAT_HINTS = {
  all: "Chat about the whole review. For example: “Fix all the high findings”, “Explain the security findings”, " +
    "“Don't use a custom label for this, keep the string”.",
  finding: "Chat about this finding. For example: “Why is this a problem?”, “I don't want that change, use a Map instead”, " +
    "“Apply it, but keep the debug log”."
};

// Chat pane height, as a share of the results panel's height.
const CHAT_DEFAULT_HEIGHT = 0.6;
const CHAT_MIN_HEIGHT = 0.2;
const CHAT_MAX_HEIGHT = 0.96;

/** Short name of what a review covers: "Foo.cls", "myComponent", … (without -meta.xml files). */
function reviewName(state) {
  const names = state.deployPaths.filter((p) => !p.endsWith("-meta.xml")).map((p) => path.basename(p));
  return (names.length ? names : state.deployPaths.map((p) => path.basename(p))).join(", ");
}

/** The chat pane of the results panel: every thread is rendered, the active one is shown. */
function renderChatPane(state, view) {
  const findings = numberedFindings(state);
  const dismissed = state.dismissed || [];
  const chatView = (view && view.chat) || {};
  const active = validThread(state, chatView.thread || "all");
  const short = (s) => (s.length > 70 ? s.slice(0, 67) + "…" : s);

  // The full title and location go in each option's tooltip (shown on the dropdown when hovered).
  const where = (f) => `${f.file}${f.line > 0 ? `:${f.line}` : ""}`;
  const tip = (f, label) => esc(`${label} ${f.title}\n${where(f)}`);
  const options = [
    `<option value="all" data-tip="${esc(`Whole review: all findings in ${reviewName(state)}`)}">Whole review</option>`,
    ...findings.map(
      (f, i) => `<option value="${f.id}" data-tip="${tip(f, `#${i + 1} [${f.severity.toUpperCase()}]`)}">#${i + 1} [${f.severity.toUpperCase()}] ${esc(short(f.title))}</option>`
    ),
    ...dismissed.map((f) => `<option value="${f.id}" data-tip="${tip(f, "(dismissed)")}">(dismissed) ${esc(short(f.title))}</option>`)
  ].join("");

  const threads = ["all", ...findings.map((f) => String(f.id)), ...dismissed.map((f) => String(f.id))]
    .map((key) => {
      const msgs = state.chats[key] || [];
      const body = msgs.length
        ? msgs.map((m) => renderChatMessage(state, m)).join("")
        : `<div class="hint">${esc(key === "all" ? CHAT_HINTS.all : CHAT_HINTS.finding)}</div>`;
      return `<div class="thread" data-thread="${key}"${key === active ? "" : " hidden"}>${body}</div>`;
    })
    .join("");

  // Height as a share of the panel, so it scales when the panel is resized; remembered across panels.
  const height = Math.min(CHAT_MAX_HEIGHT, Math.max(CHAT_MIN_HEIGHT, Number(state.chatHeight) || CHAT_DEFAULT_HEIGHT));
  return `<div id="chat"${chatView.open ? "" : " hidden"} data-active="${active}" style="height: ${(height * 100).toFixed(1)}vh">
    <div id="chatResizer" title="Drag to resize the chat. Double-click to maximize or restore."><span class="grip"></span></div>
    <div class="chat-head">
      <label class="chat-title" for="chatCtx">💬 Chat about</label>
      <select id="chatCtx">${options.replace(`value="${active}"`, `value="${active}" selected`)}</select>
      <span id="chatModelChip">${chatModelChipHtml(state.root)}</span>
      <button id="chatMax" class="icon" title="Maximize chat">⤢</button>
      <button id="chatClose" class="icon" title="Close chat">✕</button>
    </div>
    <div class="chat-log" id="chatLog">${threads}</div>
    <div class="chat-busy" id="chatBusy"${state.chatJob ? "" : " hidden"}><span class="spinner"></span> Claude is thinking… <button id="chatStop">Stop</button></div>
    <div class="chat-form">
      <div class="chat-input-row">
        <textarea id="chatInput" rows="2" placeholder="Ask about the findings, or tell Claude what to change… (Enter to send, Shift+Enter for a new line)">${esc(chatView.draft || "")}</textarea>
        <button class="primary send" id="chatSend" title="Send (Enter)" aria-label="Send"${state.chatJob ? " disabled" : ""}>
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M8 1.5 13.5 7l-1.4 1.4L9 5.3V14.5H7V5.3L3.9 8.4 2.5 7z"/></svg>
        </button>
      </div>
      <div class="chat-form-row">
        <label title="On: Claude's proposed changes are written to the files and saved as soon as it replies. Off: they're shown as diffs and nothing changes until you click Apply."><input type="checkbox" id="autoApply"${state.chatAutoApply ? " checked" : ""}> Apply changes automatically</label>
      </div>
    </div>
  </div>`;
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

/**
 * Write a fix (a finding's or a chat edit's) into its file and save it.
 * Returns { doc, loc }, or { error, stale? } if it can't be applied, or { cancelled } if the user declined.
 */
async function writeFix(root, f) {
  const abs = path.join(root, f.file);
  let doc;
  try {
    doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
  } catch {
    return { error: `Could not open ${f.file}.` };
  }

  // The fix is located against the file on disk, so unsaved edits must be saved first.
  if (doc.isDirty) {
    const choice = await vscode.window.showWarningMessage(
      `${path.basename(abs)} has unsaved changes. Save it and apply the fix?`,
      { modal: true },
      "Save and Apply"
    );
    if (choice !== "Save and Apply" || !(await doc.save())) return { cancelled: true };
  }

  const loc = locateFix(root, f);
  if (!loc) {
    return {
      stale: true,
      error: `The code this change applies to has changed (${f.file}:${f.fixStartLine}), or the change was already applied.`
    };
  }

  const edit = new vscode.WorkspaceEdit();
  edit.replace(doc.uri, new vscode.Range(new vscode.Position(0, 0), doc.lineAt(doc.lineCount - 1).range.end), loc.newText);
  if (!(await vscode.workspace.applyEdit(edit)) || !(await doc.save())) {
    return { error: `Could not apply the change to ${f.file}.` };
  }
  return { doc, loc };
}

/** Write a suggested fix into the real file (from the diff editor's "Apply Changes" button). */
async function applyFix(uri) {
  if (!(uri instanceof vscode.Uri) || uri.scheme !== FIX_SCHEME) uri = activeFixUri();
  const entry = uri && fixDocs.get(uri.toString());
  if (!entry) {
    return vscode.window.showWarningMessage("Open a suggested fix with \"Show changes in editor\" first.");
  }
  const { root, finding: f } = entry;
  const result = await writeFix(root, f);
  if (result.cancelled) return;
  if (result.error) {
    return vscode.window.showWarningMessage(`${result.error}${result.stale ? " Re-review to get an up-to-date fix." : ""}`);
  }
  const { doc, loc } = result;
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

// --- Overrides & bypasses ----------------------------------------------------
//
// Shown in the panel and in every downloaded report, so anyone reading a review can see what was
// overridden or bypassed, by whom and when. Two sections:
//   - "Findings bypassed by overrides": the review findings the overrides affected: hidden or
//     downgraded by personal rules / instructions (reported by Claude), no longer blocking because
//     of weakened gate settings, and dismissed by a developer.
//   - "Override details": the overrides themselves: personal rules, gate settings, instructions.

const OVERRIDDEN_BY = {
  personal_rule: "Personal rule override",
  personal_severity_rule: "Personal severity rule",
  instructions: "One-off instructions"
};

/** Was this dismissed finding blocking deployment? Older dismissals didn't record it, so work it out. */
function wasBlocking(f) {
  if (typeof f.wasBlocking === "boolean") return f.wasBlocking;
  return Boolean(f.severity) && blockingFindings({ findings: [f] }).length > 0;
}

function bypassInfo(state) {
  const o = state.overrides || {};
  const dismissed = state.dismissed || [];
  const findings = (state.review && state.review.findings) || [];
  // Findings that would block deployment with the default gate, but didn't with this review's settings.
  const blocking = Array.isArray(o.blockingSeverities) ? o.blockingSeverities : cfg().get("blockingSeverities") || [];
  const defaults = core.DEFAULT_SETTINGS.blockingSeverities;
  const gateAffected = sortedFindings({ findings }).filter(
    (f) => defaults.includes(f.severity) && !blocking.includes(f.severity)
  );
  const overridden = ((state.review && state.review.overriddenFindings) || [])
    .slice()
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  return {
    dismissed,
    blockingDismissed: dismissed.filter(wasBlocking),
    overridden,
    // Whether Claude was asked for overridden findings (reviews from before this feature weren't).
    overriddenChecked: Boolean(state.review && Array.isArray(state.review.overriddenFindings)),
    gateAffected,
    personal: o.personalRules,
    settings: o.settings || [],
    instructions: String(state.instructions || "").trim()
  };
}

function affectedCount(b) {
  return b.overridden.length + b.gateAffected.length + b.dismissed.length;
}

function detailCount(b) {
  return (b.personal ? 1 : 0) + b.settings.length + (b.instructions ? 1 : 0);
}

function bypassCount(state) {
  const b = bypassInfo(state);
  return affectedCount(b) + detailCount(b);
}

/** One line for the banner at the top of the review. */
function bypassSummaryText(b) {
  const findings = [
    b.overridden.length && `${b.overridden.length} hidden or downgraded by overrides`,
    b.gateAffected.length && `${b.gateAffected.length} not blocking because of gate settings`,
    b.dismissed.length && `${b.dismissed.length} dismissed${b.blockingDismissed.length ? ` (${b.blockingDismissed.length} of them blocking deployment)` : ""}`
  ].filter(Boolean);
  const overrides = [
    b.personal && "personal rule overrides",
    b.settings.length && "gate settings below the defaults",
    b.instructions && "one-off instructions"
  ].filter(Boolean);
  return [
    findings.length && `${affectedCount(b)} finding(s) bypassed: ${findings.join(", ")}`,
    overrides.length && `Overrides applied: ${overrides.join(", ")}`
  ].filter(Boolean).join(". ");
}

/** Plain-text lines describing the personal rule overrides. */
function personalOverrideLines(p) {
  const lines = [];
  if (p.replaced.length) lines.push(`Replaced team/standard rule sections: ${p.replaced.join(", ")}`);
  if (p.removed.length) lines.push(`Removed team/standard rule sections: ${p.removed.join(", ")}`);
  if (p.added) lines.push("Added personal rules that win over conflicting team rules");
  for (const r of p.severityRules) {
    lines.push(`Personal severity rule [${r.id}] ${r.severity}${r.category ? ` (${r.category.replace(/_/g, " ")})` : ""}: ${r.text}`);
  }
  if (!lines.length) lines.push("Personal rules file applied");
  return lines;
}

function dismissedByText(f) {
  if (!f.dismissedBy && !f.dismissedAt) return "dismissed (who and when not recorded)";
  return `dismissed${f.dismissedBy ? ` by ${f.dismissedBy}` : ""}${f.dismissedAt ? ` on ${new Date(f.dismissedAt).toLocaleString()}` : ""}`;
}

const sevOf = (f) => (SEVERITY_ORDER[f.severity] === undefined ? "unknown" : f.severity);
const whereOf = (f) => `${f.file}${f.line > 0 ? `:${f.line}` : ""}`;
const reportedAs = (f) =>
  f.reportedSeverity === "not_reported" ? "not reported in this review" : `reported as ${f.reportedSeverity} instead`;

function locHtml(f, forExport) {
  return forExport
    ? `<code class="loc">${esc(whereOf(f))}</code>`
    : `<a href="#" class="loc" data-file="${esc(f.file)}" data-line="${f.line}">${esc(whereOf(f))}</a>`;
}

/** Section 1: the review findings the overrides affected. */
function bypassedFindingsHtml(state, forExport) {
  const b = bypassInfo(state);
  const total = affectedCount(b);
  const canHide = b.personal || b.instructions;
  if (!total && !(canHide && b.overriddenChecked)) return "";
  const parts = [];

  if (b.overridden.length) {
    parts.push(`<h4>Hidden or downgraded by overrides (${b.overridden.length})</h4>
    <p class="bp-note">Issues the team's rules would have reported (or reported higher), but which this review left out or lowered because of a personal rule or one-off instructions.</p>
    ${b.overridden
      .map(
        (f) => `<div class="bp-finding">
        <div class="bp-head"><span class="sev ${sevOf(f)}">${esc(sevOf(f))}</span>
          <span class="title">${esc(f.title)}</span>
          <span class="bp-tag">${esc(reportedAs(f))}</span></div>
        ${locHtml(f, forExport)}
        <p>${esc(f.description)}</p>
        <table class="bp-why">
          <tr><th>Bypassed by</th><td>${esc(OVERRIDDEN_BY[f.overriddenBy] || f.overriddenBy)}: ${esc(f.override)}</td></tr>
          <tr><th>Team rule bypassed</th><td>${esc(f.teamRule)}</td></tr>
        </table>
      </div>`
      )
      .join("")}`);
  } else if (canHide && b.overriddenChecked) {
    parts.push(`<h4>Hidden or downgraded by overrides (0)</h4>
    <p class="bp-note">Claude found no issues that the personal rules or instructions hid or downgraded in this review.</p>`);
  }

  if (b.gateAffected.length) {
    parts.push(`<h4>Not blocking deployment because of gate settings (${b.gateAffected.length})</h4>
    <p class="bp-note">These findings are listed above and would block deployment with the default gate (${esc(core.DEFAULT_SETTINGS.blockingSeverities.join(", "))}).</p>
    <ul class="bp-list">${b.gateAffected
      .map((f) => `<li><span class="sev ${sevOf(f)}">${esc(sevOf(f))}</span> ${esc(f.title)} <span class="where">${esc(whereOf(f))}</span></li>`)
      .join("")}</ul>`);
  }

  if (b.dismissed.length) {
    parts.push(`<h4>Dismissed by developer (${b.dismissed.length}${b.blockingDismissed.length ? `, ${b.blockingDismissed.length} of them blocking deployment` : ""})</h4>
    <p class="bp-note">Dismissed findings no longer block deployment and are not reported again on re-review.</p>
    <ul class="bp-list">${b.dismissed
      .map(
        (f) => `<li><span class="sev ${sevOf(f)}">${esc(sevOf(f))}</span>
        ${wasBlocking(f) ? `<span class="bp-tag">⛔ was blocking deploy</span>` : ""}
        ${esc(f.title)}
        <span class="where">${esc(whereOf(f))}</span>
        <div class="bp-who">${esc(dismissedByText(f))}</div>
        ${forExport || f.id === undefined ? "" : `<button class="restore" data-id="${f.id}">↺ Restore</button>`}</li>`
      )
      .join("")}</ul>`);
  }

  const by = (state.overrides && state.overrides.by) || state.reviewedBy;
  return `<section class="bypass" id="bypasses">
    <h3>⚠ Findings bypassed by overrides (${total})</h3>
    <p class="bp-note">Review findings that were hidden, downgraded, unblocked or dismissed${by ? ` (review run by ${esc(by)})` : ""}. See "Override details" below for the overrides themselves.</p>
    ${parts.join("\n")}
  </section>`;
}

/** Section 2: the overrides themselves (personal rules, gate settings, instructions). */
function overrideDetailsHtml(state, forExport) {
  const b = bypassInfo(state);
  if (!detailCount(b)) return "";
  const parts = [];
  if (b.personal) {
    parts.push(`<h4>Personal rule overrides</h4>
    <p class="bp-note">These rules from ${esc(path.basename(b.personal.file))} applied to this review only and take precedence over the team's rules.</p>
    <ul class="bp-list">${personalOverrideLines(b.personal).map((l) => `<li>${esc(l)}</li>`).join("")}</ul>
    ${b.personal.text ? `<details${forExport ? " open" : ""}><summary>Personal rules as applied</summary><pre><code>${esc(b.personal.text)}</code></pre></details>` : ""}`);
  }
  if (b.settings.length) {
    parts.push(`<h4>Deployment gate settings</h4>
    <ul class="bp-list">${b.settings.map((s) => `<li>${esc(s)}</li>`).join("")}</ul>`);
  }
  if (b.instructions) {
    parts.push(`<h4>One-off instructions</h4>
    <p class="bp-note">Given for this review only; they take precedence over all rules.</p>
    <pre><code>${esc(b.instructions)}</code></pre>`);
  }
  return `<section class="bypass details" id="override-details">
    <h3>Override details (${detailCount(b)})</h3>
    ${parts.join("\n")}
  </section>`;
}

function bypassMarkdown(state) {
  const b = bypassInfo(state);
  const oneLine = (s) => String(s || "").replace(/\r?\n/g, " ");
  const by = (state.overrides && state.overrides.by) || state.reviewedBy;
  const canHide = b.personal || b.instructions;
  const out = [];

  if (affectedCount(b) || (canHide && b.overriddenChecked)) {
    out.push(
      `## ⚠ Findings bypassed by overrides (${affectedCount(b)})`,
      "",
      `Review findings that were hidden, downgraded, unblocked or dismissed${by ? ` (review run by ${by})` : ""}. See "Override details" below for the overrides themselves.`,
      ""
    );
    if (b.overridden.length) {
      out.push(
        `### Hidden or downgraded by overrides (${b.overridden.length})`,
        "",
        "Issues the team's rules would have reported (or reported higher), but which this review left out or lowered because of a personal rule or one-off instructions.",
        ""
      );
      b.overridden.forEach((f, i) => {
        out.push(
          `#### ${i + 1}. [${sevOf(f).toUpperCase()}] ${oneLine(f.title)} (${reportedAs(f)})`,
          "",
          `- **Location:** \`${whereOf(f)}\``,
          `- **Bypassed by:** ${OVERRIDDEN_BY[f.overriddenBy] || f.overriddenBy}: ${oneLine(f.override)}`,
          `- **Team rule bypassed:** ${oneLine(f.teamRule)}`,
          "",
          f.description,
          ""
        );
      });
    } else if (canHide && b.overriddenChecked) {
      out.push("### Hidden or downgraded by overrides (0)", "", "Claude found no issues that the personal rules or instructions hid or downgraded in this review.", "");
    }
    if (b.gateAffected.length) {
      out.push(
        `### Not blocking deployment because of gate settings (${b.gateAffected.length})`,
        "",
        `These findings are listed above and would block deployment with the default gate (${core.DEFAULT_SETTINGS.blockingSeverities.join(", ")}).`,
        "",
        ...b.gateAffected.map((f) => `- [${sevOf(f).toUpperCase()}] ${oneLine(f.title)} (\`${whereOf(f)}\`)`),
        ""
      );
    }
    if (b.dismissed.length) {
      out.push(
        `### Dismissed by developer (${b.dismissed.length}${b.blockingDismissed.length ? `, ${b.blockingDismissed.length} of them blocking deployment` : ""})`,
        "",
        "Dismissed findings no longer block deployment and are not reported again on re-review.",
        "",
        ...b.dismissed.map(
          (f) =>
            `- [${sevOf(f).toUpperCase()}]${wasBlocking(f) ? " ⛔ **was blocking deploy**" : ""} ${oneLine(f.title)} ` +
            `(\`${whereOf(f)}\`): ${dismissedByText(f)}`
        ),
        ""
      );
    }
  }

  if (detailCount(b)) {
    out.push(`## Override details (${detailCount(b)})`, "");
    if (b.personal) {
      out.push(
        "### Personal rule overrides",
        "",
        `These rules from \`${path.basename(b.personal.file)}\` applied to this review only and take precedence over the team's rules.`,
        "",
        ...personalOverrideLines(b.personal).map((l) => `- ${oneLine(l)}`),
        ""
      );
      if (b.personal.text) out.push("Personal rules as applied:", "", fenced(b.personal.text, "", "markdown"), "");
    }
    if (b.settings.length) out.push("### Deployment gate settings", "", ...b.settings.map((s) => `- ${s}`), "");
    if (b.instructions) {
      out.push("### One-off instructions", "", "Given for this review only; they take precedence over all rules.", "", fenced(b.instructions, "", "text"), "");
    }
  }
  return out;
}

function bypassJson(state) {
  const b = bypassInfo(state);
  return {
    count: bypassCount(state),
    bypassedFindings: {
      hiddenOrDowngradedByOverrides: b.overridden,
      notBlockingBecauseOfGateSettings: b.gateAffected.map((f) => ({
        severity: f.severity, title: f.title, file: f.file, line: f.line, category: f.category
      })),
      dismissed: b.dismissed.map((f) => ({
        severity: f.severity, title: f.title, file: f.file, line: f.line, category: f.category,
        wasBlocking: wasBlocking(f), dismissedBy: f.dismissedBy || null, dismissedAt: f.dismissedAt || null
      }))
    },
    overrideDetails: {
      personalRuleOverrides: b.personal || null,
      gateSettings: b.settings,
      oneOffInstructions: b.instructions || null
    }
  };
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

/** Wait until a file exists and has stopped growing (or the deadline passes). */
async function waitForFile(file, deadline) {
  let lastSize = -1;
  while (Date.now() < deadline) {
    let size = -1;
    try {
      size = fs.statSync(file).size;
    } catch {
      /* not there yet */
    }
    if (size > 0 && size === lastSize) return;
    lastSize = size;
    await new Promise((r) => setTimeout(r, 300));
  }
}

/** Delete a temp folder; a background browser process may still hold it for a moment, so retry quietly. */
function removeWhenFree(dir, attempt = 0) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    if (attempt < 10) setTimeout(() => removeWhenFree(dir, attempt + 1), 3000);
  }
}

function writePdfReport(state, outPath) {
  return writePdfFromHtml(renderHtml(null, state, { forExport: true }), outPath);
}

/** Print a standalone HTML page to PDF with headless Edge/Chrome (also used by PR review reports). */
async function writePdfFromHtml(html, outPath) {
  const browser = pdfBrowserExecutable();
  if (!browser) throw new Error("PDF_BROWSER_NOT_FOUND");

  const work = fs.mkdtempSync(path.join(os.tmpdir(), "review-deploy-pdf-"));
  const htmlPath = path.join(work, "report.html");
  const tmpPdf = path.join(work, "report.pdf");
  fs.writeFileSync(htmlPath, html, "utf8");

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

  const deadline = Date.now() + 60000;
  try {
    let stderr = "";
    await new Promise((resolve, reject) => {
      const child = spawn(browser, args, { windowsHide: true });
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
        resolve();
      });
    });
    // msedge.exe (and sometimes chrome.exe) exits at once and hands the printing to a background
    // browser process, so the PDF can appear a few seconds after the launcher has exited.
    await waitForFile(tmpPdf, deadline);
    if (!fs.existsSync(tmpPdf) || fs.statSync(tmpPdf).size === 0) {
      throw new Error(`The browser did not produce a PDF within 60 seconds. ${stderr.trim().slice(0, 300)}`);
    }
    fs.copyFileSync(tmpPdf, outPath);
  } finally {
    removeWhenFree(work);
  }
}

function renderJsonReport(state) {
  const { review, files, root, instructions, deployPaths, reviewedAt, model, effort, dismissed, rulesUsed } = state;
  const rel = (p) => path.relative(root, p).split(path.sep).join("/");
  return JSON.stringify(
    {
      component: componentLabel(deployPaths),
      reviewedAt: reviewedAt.toISOString(),
      reviewedBy: state.reviewedBy || null,
      model,
      effort,
      rules: rulesUsed || "",
      instructions: instructions || "",
      reviewedFiles: files.map(rel),
      deployRecommendation: review.deployRecommendation,
      counts: severityCounts(review.findings),
      findings: sortedFindings(review),
      dismissedFindings: dismissed || [],
      overridesAndBypasses: bypassJson(state)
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

function renderMarkdownReport(state) {
  const { review, files, root, instructions, deployPaths, reviewedAt, model, effort, rulesUsed } = state;
  const bypasses = bypassCount(state);
  const findings = sortedFindings(review);
  const counts = severityCounts(findings);
  const verdict = (VERDICTS[review.deployRecommendation] || ["Review complete"])[0];
  const oneLine = (s) => String(s || "").replace(/\r?\n/g, " ");

  const out = [
    `# Claude Review Report: ${componentLabel(deployPaths)}`,
    "",
    `- **Reviewed:** ${reviewedAt.toLocaleString()}${state.reviewedBy ? ` by ${state.reviewedBy}` : ""}`,
    `- **Model:** ${model} (effort: ${effort})`,
    `- **Rules:** ${rulesUsed || "Team rules only"}`,
    `- **Verdict:** ${verdict}`,
    `- **Deployment gate:** ${blockingFindings(review).length ? `BLOCKED (${describeCounts(blockingFindings(review))})` : "open"}`,
    ...(bypasses ? [`- **⚠ This review was overridden:** ${bypassSummaryText(bypassInfo(state))} (see "Findings bypassed by overrides" below)`] : []),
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

  out.push(...bypassMarkdown(state));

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

function diffRowsHtml(lines) {
  const sign = { del: "−", add: "+", ctx: "" };
  return lines
    .map(
      (l) => `<div class="ln ${l.type}"><span class="no">${l.oldNo || ""}</span><span class="sign">${sign[l.type]}</span><span class="code">${esc(l.text) || " "}</span></div>`
    )
    .join("");
}

/** The code change for a finding: a red/green line diff, or the plain snippet when there's no exact fix. */
function renderDiffHtml(root, f, forExport) {
  if (f.applied && !forExport) {
    return `<div class="applied">✓ Fix applied to the code. Re-review to confirm and clear this finding.</div>`;
  }
  const diff = fixDiff(root, f);
  if (!diff) return f.suggestedCode ? `<pre><code>${esc(f.suggestedCode)}</code></pre>` : "";
  const rows = diffRowsHtml(diff.lines);
  return `<div class="changes-label">Changes</div>
        <div class="legend"><span style="color:#d1242f">− red</span> = remove from the code · <span style="color:#1a7f37">+ green</span> = add to the code</div>
        ${diff.stale ? `<div class="stale">⚠ This code has changed since the review. The change is shown as proposed; re-review for an up-to-date fix.</div>` : ""}
        <div class="diff">${rows}</div>
        ${forExport || diff.stale ? "" : `<button class="showdiff" data-id="${f.id}">⇄ Show changes in editor</button>`}`;
}

/** When the review ran, and whether the code has changed since (e.g. a saved review shown again). */
function reviewInfoHtml(state) {
  const when = new Date(state.reviewedAt).toLocaleString();
  let changed = [];
  try {
    changed = changedSinceReview(state.root, state.snapshot);
  } catch {
    /* files removed */
  }
  const line = `<div class="reviewed-at"><span>${state.restored ? "🕘 Saved review from" : "Reviewed"} ${esc(when)}${state.reviewedBy ? ` by ${esc(state.reviewedBy)}` : ""} with ${esc(state.model || "")}${state.effort ? ` (effort: ${esc(state.effort)})` : ""}</span>
    <span id="reviewModelChip">${reviewModelChipHtml()}</span></div>
    <div id="deployResult">${renderDeployFailureHtml(state.lastDeployFailure)}</div>`;
  if (!changed.length) return line;
  const applied = state.review.findings.some((f) => f.applied) ? " (including fixes applied from this panel)" : "";
  return `${line}<div class="changed-note">⚠ ${esc(changed.map((c) => c.name).join(", "))} changed since this review${applied}. ` +
    `Findings and line numbers may be out of date: click <b>↻ Re-review</b> for an up-to-date review.</div>`;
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
        ${forExport ? "" : (() => {
          const n = userMessageCount(state, String(f.id));
          return `<button class="chat" data-id="${f.id}" title="Chat with Claude about this finding: ask questions, or ask for a different change">💬<span class="n">${n || ""}</span></button>`;
        })()}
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

  // Overrides & bypasses: a banner at the top, details after the findings.
  const bypassSection = bypassedFindingsHtml(state, forExport) + overrideDetailsHtml(state, forExport);
  const bypassBanner = bypassCount(state)
    ? `<div class="bypass-banner">⚠ <b>This review was overridden</b>: ${esc(bypassSummaryText(bypassInfo(state)))}.
          <a href="#bypasses" class="bypass-link">See details</a></div>`
    : "";

  const head = forExport
    ? `<title>Review: ${esc(componentLabel(deployPaths))}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">`
    : `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">`;

  const actions = forExport
    ? ""
    : `${renderChatPane(state, view)}
  <div class="actions">
    <button class="primary" id="deploy"${state.deploying ? " disabled" : ""}>${state.deploying ? "⏳ Deploying…" : "🚀 Deploy"}</button>
    <button id="download">⬇ Download Report</button>
    <button id="rereview">↻ Re-review</button>
    <button id="chatToggle" title="Chat with Claude about the review and have it make changes">💬 Chat</button>
    <button id="cancel">Cancel</button>
  </div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const main = document.getElementById("main");
  const chat = document.getElementById("chat");
  const chatLog = document.getElementById("chatLog");
  const chatCtx = document.getElementById("chatCtx");
  const chatInput = document.getElementById("chatInput");
  const chatSend = document.getElementById("chatSend");
  let activeThread = chat.dataset.active;
  let busy = !document.getElementById("chatBusy").hidden;

  const threadEl = (key) => chatLog.querySelector('.thread[data-thread="' + key + '"]');
  const toBottom = () => { chatLog.scrollTop = chatLog.scrollHeight; };
  // Hovering the dropdown shows the selected finding's full title and file:line.
  function ctxTooltip() {
    const opt = chatCtx.selectedOptions[0];
    chatCtx.title = (opt ? opt.dataset.tip + "\\n\\n" : "") + "Each finding, and the whole review, has its own conversation.";
  }
  ctxTooltip();
  function showThread(key) {
    if (!threadEl(key)) key = "all";
    activeThread = String(key);
    chatLog.querySelectorAll(".thread").forEach((t) => { t.hidden = t.dataset.thread !== activeThread; });
    chatCtx.value = activeThread;
    ctxTooltip();
    toBottom();
  }
  function openChat(key) {
    chat.hidden = false;
    if (key !== undefined) showThread(key); else toBottom();
    chatInput.focus();
  }
  function send() {
    const text = chatInput.value.trim();
    if (!text || busy) return;
    vscode.postMessage({ type: "chat", thread: activeThread, text });
    chatInput.value = "";
  }
  chatCtx.onchange = () => { showThread(chatCtx.value); chatInput.focus(); };
  document.getElementById("chatToggle").onclick = () => (chat.hidden ? openChat() : (chat.hidden = true));
  document.getElementById("chatClose").onclick = () => { chat.hidden = true; };

  // Buttons that can be re-rendered later (model chips, deploy errors, file links): listen on the document.
  document.addEventListener("click", (e) => {
    const chip = e.target.closest("button.model-chip");
    if (chip) return vscode.postMessage({ type: "changeModel", target: chip.dataset.target });
    const loc = e.target.closest("a.loc");
    if (loc) {
      e.preventDefault();
      return vscode.postMessage({ type: "open", file: loc.dataset.file, line: Number(loc.dataset.line) });
    }
    const show = e.target.closest("a.ctx-show");
    if (show) {
      e.preventDefault();
      const d = document.querySelector('details.finding[data-id="' + show.dataset.id + '"]');
      if (d) {
        d.open = true;
        d.scrollIntoView({ block: "start", behavior: "smooth" });
        d.classList.remove("flash");
        void d.offsetWidth; // restart the highlight animation
        d.classList.add("flash");
      }
      return;
    }
    const bp = e.target.closest("a.bypass-link");
    if (bp) {
      e.preventDefault();
      const sec = document.getElementById("bypasses") || document.getElementById("override-details");
      if (sec) sec.scrollIntoView({ block: "start", behavior: "smooth" });
      return;
    }
    const id = e.target.id;
    if (id === "dfAsk") { openChat("all"); vscode.postMessage({ type: "deployAsk" }); }
    else if (id === "dfDetails") vscode.postMessage({ type: "deployDetails" });
    else if (id === "dfClose") { document.getElementById("deployResult").innerHTML = ""; vscode.postMessage({ type: "deployHide" }); }
  });

  // Resize: drag the top edge of the chat; double-click it (or ⤢) to maximize / restore.
  const MIN_H = ${CHAT_MIN_HEIGHT}, MAX_H = ${CHAT_MAX_HEIGHT};
  const resizer = document.getElementById("chatResizer");
  const chatMax = document.getElementById("chatMax");
  const share = () => chat.getBoundingClientRect().height / window.innerHeight;
  let restoreTo = null;
  // Largest size that still leaves the action buttons and a strip of findings visible.
  const maxShare = () => {
    const actions = document.querySelector(".actions");
    const room = window.innerHeight - (actions ? actions.offsetHeight : 30) - 40;
    return Math.max(MIN_H, Math.min(MAX_H, room / window.innerHeight));
  };
  let maxed = false;
  function setShare(s, save) {
    s = Math.min(maxShare(), Math.max(MIN_H, s));
    chat.style.height = (s * 100).toFixed(1) + "vh";
    maxed = s >= maxShare() - 0.01;
    chatMax.textContent = maxed ? "⤡" : "⤢";
    chatMax.title = maxed ? "Restore chat size" : "Maximize chat";
    if (save) vscode.postMessage({ type: "chatResize", height: s });
  }
  function toggleMax() {
    if (maxed) setShare(restoreTo || ${CHAT_DEFAULT_HEIGHT}, true);
    else { restoreTo = share(); setShare(MAX_H, true); }
  }
  chatMax.onclick = toggleMax;
  resizer.addEventListener("dblclick", toggleMax);
  resizer.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startY = e.clientY;
    const startH = chat.getBoundingClientRect().height;
    document.body.classList.add("resizing");
    // Listen on the whole window so the drag keeps working when the mouse moves off the bar.
    const move = (ev) => {
      ev.preventDefault();
      setShare((startH + startY - ev.clientY) / window.innerHeight, false);
    };
    const up = () => {
      window.removeEventListener("mousemove", move, true);
      window.removeEventListener("mouseup", up, true);
      window.removeEventListener("blur", up);
      document.body.classList.remove("resizing");
      setShare(share(), true);
    };
    window.addEventListener("mousemove", move, true);
    window.addEventListener("mouseup", up, true);
    window.addEventListener("blur", up);
  });
  setShare(parseFloat(chat.style.height) / 100 || ${CHAT_DEFAULT_HEIGHT}, false);
  // Keep the chat inside the panel when the panel itself gets smaller.
  window.addEventListener("resize", () => { if (!chat.hidden) setShare(share(), false); });
  document.getElementById("chatStop").onclick = () => vscode.postMessage({ type: "chatStop" });
  document.getElementById("autoApply").onchange = (e) => vscode.postMessage({ type: "chatAutoApply", value: e.target.checked });
  chatSend.onclick = send;
  chatInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  document.querySelectorAll("button.chat").forEach((b) => b.addEventListener("click", (e) => {
    e.preventDefault();      // a button inside <summary> would otherwise toggle the finding
    e.stopPropagation();
    openChat(b.dataset.id);
  }));
  // Buttons inside chat messages are added after load, so listen on the log.
  chatLog.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b || b.disabled) return;
    let type;
    if (b.classList.contains("applyEdit")) type = "applyEdit";
    else if (b.classList.contains("showEdit")) type = "showEdit";
    else if (b.classList.contains("applyAll")) type = "applyAll";
    else return;
    if (type !== "showEdit") b.disabled = true;
    vscode.postMessage({ type, id: Number(type === "applyAll" ? b.dataset.msg : b.dataset.edit) });
  });
  if (!chat.hidden) toBottom();
  document.getElementById("deploy").onclick = () => vscode.postMessage({ type: "deploy" });
  document.getElementById("download").onclick = () => vscode.postMessage({ type: "download" });
  document.getElementById("rereview").onclick = () => vscode.postMessage({ type: "rereview" });
  document.getElementById("cancel").onclick = () => vscode.postMessage({ type: "cancel" });
  const viewState = () => ({
    scrollY: main.scrollTop,
    openIds: [...document.querySelectorAll("details.finding[open]")].map((d) => Number(d.dataset.id)),
    chat: { open: !chat.hidden, thread: activeThread, draft: chatInput.value }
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
    const m = e.data;
    if (!m) return;
    if (m.type === "chatMessage") {
      const t = threadEl(m.thread);
      if (!t) return;
      const hint = t.querySelector(".hint");
      if (hint) hint.remove();
      t.insertAdjacentHTML("beforeend", m.html);
      const badge = document.querySelector('button.chat[data-id="' + m.thread + '"] .n');
      if (badge) badge.textContent = m.count || "";
      if (m.thread === activeThread) toBottom();
    } else if (m.type === "chatMessageUpdate") {
      const el = chatLog.querySelector('.msg[data-msg="' + Number(m.id) + '"]');
      if (el) el.outerHTML = m.html;
    } else if (m.type === "deploying") {
      const b = document.getElementById("deploy");
      b.disabled = m.busy;
      b.textContent = m.busy ? "⏳ Deploying…" : "🚀 Deploy";
    } else if (m.type === "deployResult") {
      document.getElementById("deployResult").innerHTML = m.html;
      if (m.html) main.scrollTop = 0;
    } else if (m.type === "openChat") {
      openChat(m.thread);
    } else if (m.type === "models") {
      document.getElementById("reviewModelChip").innerHTML = m.review;
      document.getElementById("chatModelChip").innerHTML = m.chat;
    } else if (m.type === "chatBusy") {
      busy = m.busy;
      document.getElementById("chatBusy").hidden = !busy;
      chatSend.disabled = busy;
      if (busy) toBottom();
    } else if (m.type === "applied") {
      const b = document.querySelector('button.showdiff[data-id="' + Number(m.id) + '"]');
      if (!b) return;
      const note = document.createElement("div");
      note.className = "applied";
      note.textContent = "✓ Fix applied to the code. Re-review to confirm and clear this finding.";
      b.replaceWith(note);
    }
  });
  ${view && view.scrollY ? `main.scrollTop = ${Number(view.scrollY) || 0};` : ""}
</script>`;

  const exportHeader = forExport
    ? `<h1>Claude Review Report: ${esc(componentLabel(deployPaths))}</h1>
  <p class="meta">Reviewed ${esc(reviewedAt.toLocaleString())}${state.reviewedBy ? ` by ${esc(state.reviewedBy)}` : ""} · ${esc(model)} (effort: ${esc(effort)})</p>`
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
  .finding summary { cursor: pointer; padding: 8px 10px; display: flex; flex-wrap: wrap; gap: 6px 8px; align-items: center; }
  .finding summary > .sev, .finding summary > .num, .finding summary > button, .cat { flex: none; white-space: nowrap; }
  .finding .body { padding: 0 14px 10px; min-width: 0; overflow-wrap: anywhere; }
  .finding .body pre, .finding .body .diff { overflow-wrap: normal; }
  .title { flex: 1 1 14em; min-width: 0; font-weight: 600; overflow-wrap: anywhere; }
  .finding summary > .cat { margin-left: auto; }
  .cat { opacity: .7; font-size: .85em; text-transform: capitalize; }
  .bp-finding { overflow-wrap: anywhere; }
  .finding, .bp-finding { min-width: 0; max-width: 100%; box-sizing: border-box; }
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
  .bypass-banner { padding: 8px 14px; border-radius: 6px; margin-bottom: 12px; border: 1px solid #d29922; background: rgba(210,153,34,.14); }
  .bypass-banner a { color: var(--vscode-textLink-foreground, #0969da); margin-left: 4px; }
  .bypass { margin-top: 16px; padding: 4px 14px 10px; border-radius: 6px; border: 1px solid #d29922; border-left-width: 4px; background: rgba(210,153,34,.06); }
  .bypass h3 { margin: 8px 0 4px; }
  .bypass h4 { margin: 12px 0 2px; }
  .bp-note { font-size: .88em; opacity: .8; margin: 2px 0 6px; }
  .bp-list { margin: 4px 0; padding-left: 20px; font-size: .92em; }
  .bp-list li { margin: 6px 0; }
  .bp-tag { font-size: .75em; font-weight: 700; padding: 1px 6px; border-radius: 4px; border: 1px solid #d1242f; color: #d1242f; margin-right: 4px; }
  .bp-who { font-size: .85em; opacity: .75; }
  .bypass.details { border-color: var(--vscode-panel-border, #d0d7de); border-left-color: #d29922; background: transparent; }
  .bp-finding { border: 1px solid var(--vscode-panel-border, #d0d7de); border-radius: 6px; margin: 8px 0; padding: 8px 12px; background: var(--vscode-editor-background, #fff); }
  .bp-head { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 4px; }
  .bp-finding p { margin: 6px 0; }
  .bp-why { border-collapse: collapse; font-size: .9em; width: 100%; }
  .bp-why th { width: 1%; text-align: left; white-space: nowrap; vertical-align: top; padding: 2px 10px 2px 0; opacity: .8; font-weight: 600; }
  .bp-why td { padding: 2px 0; }
  .sev.unknown { background: #57606a; }
  .where { opacity: .7; font-size: .85em; font-family: var(--vscode-editor-font-family, Consolas, monospace); }
  /* Panel layout: findings scroll on top, the chat (when open) and the actions stay at the bottom. */
  html:has(body.app) { height: 100%; }
  body.app { height: 100vh; margin: 0; padding: 0; display: flex; flex-direction: column; overflow: hidden; box-sizing: border-box; }
  /* flex-basis 0: the findings take only the space left over, so they never squeeze the chat to its minimum. */
  body.app #main { flex: 1 1 0; box-sizing: border-box; min-height: 40px; overflow-y: auto; padding: 12px 20px; }
  /* Compact footer, so the chat can use as much of the panel as possible. */
  body.app .actions { position: static; flex: none; margin: 0; padding: 6px 16px; gap: 6px; flex-wrap: wrap; }
  body.app .actions button { padding: 4px 12px; font-size: .92em; line-height: 1.5; }
  [hidden] { display: none !important; }
  button.chat { padding: 2px 8px; font-size: .8em; background: transparent; color: var(--vscode-descriptionForeground, #57606a); border: 1px solid var(--vscode-panel-border, #d0d7de); }
  button.chat:hover { color: var(--vscode-textLink-foreground); border-color: currentColor; }
  button.chat .n:not(:empty) { margin-left: 3px; font-weight: 700; }
  button:disabled { opacity: .5; cursor: default; }
  #chat { flex: none; height: 60vh; min-height: 160px; max-height: calc(100vh - 70px); overflow: hidden; display: flex; flex-direction: column; background: var(--vscode-sideBar-background, var(--vscode-editor-background)); }
  #chatResizer { flex: none; height: 10px; cursor: ns-resize; display: flex; align-items: center; justify-content: center; border-top: 2px solid var(--vscode-focusBorder, #0969da); background: var(--vscode-editorWidget-background, rgba(127,127,127,.08)); user-select: none; }
  #chatResizer .grip { width: 48px; height: 4px; border-radius: 2px; background: var(--vscode-descriptionForeground, #57606a); opacity: .6; pointer-events: none; }
  #chatResizer:hover { background: var(--vscode-list-hoverBackground, rgba(127,127,127,.18)); }
  #chatResizer:hover .grip, body.resizing #chatResizer .grip { opacity: 1; background: var(--vscode-focusBorder, #0969da); }
  body.resizing, body.resizing * { cursor: ns-resize !important; user-select: none !important; }
  .reviewed-at { font-size: .85em; margin-bottom: 6px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px; }
  .reviewed-at > span:first-child { opacity: .7; }
  button.model-chip { padding: 1px 8px; font-size: .9em; border-radius: 10px; background: transparent; color: var(--vscode-textLink-foreground, #0969da); border: 1px solid var(--vscode-panel-border, #d0d7de); font-family: inherit; }
  button.model-chip:hover { border-color: currentColor; }
  .chat-head button.chat-model { font-size: .8em; font-family: var(--vscode-editor-font-family, Consolas, monospace); white-space: nowrap; }
  .deploy-failed { padding: 8px 12px; border-radius: 6px; margin-bottom: 10px; border: 1px solid var(--vscode-errorForeground, #d1242f); background: rgba(248,81,73,.10); }
  .deploy-failed .df-title { font-weight: 700; color: var(--vscode-errorForeground, #d1242f); }
  .deploy-failed .df-hint { font-size: .9em; margin-top: 4px; white-space: pre-wrap; }
  .deploy-failed ul { margin: 6px 0; padding-left: 20px; font-size: .9em; }
  .deploy-failed li { margin: 2px 0; word-break: break-word; }
  .df-actions { display: flex; gap: 6px; margin-top: 6px; }
  .df-actions button { padding: 3px 10px; font-size: .9em; }
  .changed-note { padding: 6px 12px; border-radius: 6px; margin-bottom: 10px; font-size: .9em; border: 1px solid var(--vscode-editorWarning-foreground, #9a6700); background: rgba(210,153,34,.12); }
  .chat-model { flex: none; font-size: .8em; opacity: .7; white-space: nowrap; font-family: var(--vscode-editor-font-family, Consolas, monospace); }
  .chat-head button.icon { padding: 2px 6px; background: transparent; color: var(--vscode-foreground); }
  /* One header line: "Chat about [dropdown] model ⤢ ✕". The dropdown gets the free space; the model chip shrinks first. */
  .chat-head { flex: none; display: flex; align-items: center; gap: 6px; padding: 4px 12px; border-bottom: 1px solid var(--vscode-panel-border, #d0d7de); }
  .chat-title { flex: none; font-weight: 600; font-size: .9em; white-space: nowrap; }
  #chatCtx { flex: 1 1 0; min-width: 90px; height: 24px; padding: 1px 4px; font-size: .85em; background: var(--vscode-dropdown-background); color: var(--vscode-dropdown-foreground); border: 1px solid var(--vscode-dropdown-border, var(--vscode-panel-border, #d0d7de)); border-radius: 3px; text-overflow: ellipsis; }
  .chat-head #chatModelChip { flex: none; }
  .chat-head #chatModelChip button { max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
  .chat-head button.icon { flex: none; }
  details.finding.flash { animation: flash 1.6s ease-out; }
  @keyframes flash { 0%, 30% { box-shadow: 0 0 0 2px var(--vscode-focusBorder, #0969da); } 100% { box-shadow: 0 0 0 2px transparent; } }
  .chat-input-row { display: flex; gap: 6px; align-items: flex-end; }
  .chat-input-row #chatInput { flex: 1; }
  button.send { flex: none; width: 34px; height: 34px; padding: 0; border-radius: 50%; display: flex; align-items: center; justify-content: center; background: var(--vscode-button-background, #0969da); color: var(--vscode-button-foreground, #fff); }
  button.send:hover:not(:disabled) { background: var(--vscode-button-hoverBackground, #0858b9); }
  #chatClose { padding: 2px 8px; background: transparent; color: var(--vscode-foreground); }
  .chat-log { flex: 1 1 auto; overflow-y: auto; padding: 8px 20px; }
  .chat-log .hint { opacity: .7; font-style: italic; padding: 8px 0; }
  .msg { margin: 8px 0; padding: 8px 10px; border-radius: 6px; }
  .msg .who { font-size: .8em; font-weight: 700; opacity: .7; margin-bottom: 2px; }
  .msg.user { background: var(--vscode-input-background, rgba(127,127,127,.1)); margin-left: 15%; }
  .msg.claude { border: 1px solid var(--vscode-panel-border, #d0d7de); margin-right: 5%; }
  .msg.error { color: var(--vscode-errorForeground, #d1242f); border: 1px dashed currentColor; }
  .msg .text.plain { white-space: pre-wrap; word-break: break-word; }
  .msg .text code { font-family: var(--vscode-editor-font-family, Consolas, monospace); background: var(--vscode-textCodeBlock-background, rgba(127,127,127,.15)); padding: 0 3px; border-radius: 3px; }
  .msg .text pre code { background: none; padding: 0; }
  .edit { margin-top: 8px; }
  .edit-head { font-size: .9em; margin-bottom: 4px; }
  .edit-head code { font-family: var(--vscode-editor-font-family, Consolas, monospace); opacity: .85; }
  .edit-head .for { font-size: .85em; opacity: .75; }
  .edit-actions { margin-top: 6px; display: flex; gap: 6px; align-items: center; }
  .edit-actions .applied { margin: 0; }
  button.applyAll { margin-top: 8px; }
  .chat-busy { flex: none; padding: 4px 20px; font-size: .9em; opacity: .85; display: flex; align-items: center; gap: 8px; }
  .chat-busy button { padding: 1px 8px; font-size: .9em; }
  .spinner { width: 10px; height: 10px; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: spin .8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .chat-form { flex: none; padding: 6px 20px 8px; border-top: 1px solid var(--vscode-panel-border, #d0d7de); }
  #chatInput { width: 100%; box-sizing: border-box; resize: none; font-family: inherit; font-size: inherit; padding: 6px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border, #d0d7de)); border-radius: 3px; }
  #chatInput:focus { outline: 1px solid var(--vscode-focusBorder); }
  .chat-form-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-top: 4px; font-size: .9em; }
  @page { size: A4; margin: 14mm 12mm; }
  @media print {
    body { max-width: none; padding: 0; font-size: 11pt; }
    * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .finding, .bp-list li, .bp-finding { break-inside: avoid; }
    h1, h3 { break-after: avoid; }
    pre { white-space: pre-wrap; word-break: break-word; overflow: visible; }
    .diff { overflow: visible; }
    .diff .code { white-space: pre-wrap; word-break: break-word; }
    summary { list-style: none; }
    summary::-webkit-details-marker { display: none; }
  }
</style></head>
<body${forExport ? "" : ` class="app"`}>
  ${forExport ? "" : `<div id="main">`}
  ${exportHeader}
  ${forExport ? "" : reviewInfoHtml(state)}
  <div class="verdict ${verdict[1]}">${verdict[0]}</div>
  ${gateBanner}
  ${bypassBanner}
  <div class="counts">
    <span>🔴 Critical: <b>${counts.critical}</b></span><span>🟠 High: <b>${counts.high}</b></span>
    <span>🟡 Medium: <b>${counts.medium}</b></span><span>⚪ Low: <b>${counts.low}</b></span>
  </div>
  <h3>Required optimizations (${findings.length})</h3>
  ${items || (dismissed.length ? "<p>No remaining findings.</p>" : "<p>No issues found. 🎉</p>")}
  ${bypassSection}
  <details class="meta"${forExport ? " open" : ""}><summary>Reviewed files, rules &amp; instructions</summary>
    <p>${fileList}</p><p><b>Rules:</b> ${esc(state.rulesUsed || "Team rules only")}</p><p><b>Instructions:</b> ${esc(instructions || "(none)")}</p>
  </details>
  ${forExport ? "" : `</div>`}
  ${actions}
</body></html>`;
}

module.exports = { activate, deactivate };
