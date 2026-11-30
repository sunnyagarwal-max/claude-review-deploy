# Claude Review & Deploy

Reviews a Salesforce component with Claude **before** you deploy it. Click the button, and Claude lists the required optimizations. Then you choose whether to deploy.

## How it works

1. Click **🚀 Review & Deploy with Claude**. You'll find it in the editor title bar, or by right-clicking a file or folder under `force-app`.
2. The extension works out what to review:
   - a file inside an LWC or Aura bundle → the whole bundle
   - an Apex class, trigger or VF page → the file plus its `-meta.xml`
   - any other folder → every source file inside it
3. You can type extra instructions for this run, for example "focus on bulk performance". Press Enter to skip.
4. Claude reviews the code against:
   - built-in Salesforce best practices (security, governor limits, performance, LWC/Apex patterns, accessibility)
   - the standard rules shipped with the extension in [`rules/standard-rules.md`](rules/standard-rules.md)
   - the project's rules in `.review-deploy/rules.md`, if the project has any. They override the standard rules. See [Standard rules and project rules](#standard-rules-and-project-rules).
   - your personal rule overrides, if you have any. See [Overriding team rules](#overriding-team-rules).
   - the instructions you typed
5. A results panel shows the verdict and each optimization: severity, file:line (click to jump there), and the fix. Click an optimization to expand it and see the exact code change:
   - **Changes:** a line diff using your file's line numbers. Red `−` lines are removed from the code, green `+` lines are added.
   - **⇄ Show changes in editor** opens VS Code's side-by-side diff: your current file on the left, the file with the fix applied on the right. Your file is not modified until you click **Apply Changes**, either in the notification that appears when the diff opens or as the ✓ icon in the diff editor's title bar (top right, shown as an icon only). That writes the fix into the file and saves it, closes the diff, and selects the changed lines. If the file has unsaved edits, you're asked to save first. The finding still counts toward the deploy gate until you **Re-review**.
   - The fix is matched against your file as it is now. If Claude cited the wrong line, the code is found where it really is. If you've changed that code since the review, the diff is marked as out of date and the editor button is hidden, so re-review.
   - When a fix can't be shown as a single change in that file (for example, it needs a new class), a code snippet is shown instead.
6. Choose **Deploy** to run `sf project deploy start --source-dir …` in a terminal, **Re-review**, or **Cancel**. If critical, high or medium findings remain, deployment is blocked. See [Deploy gate](#deploy-gate).
7. If a finding isn't useful, click **✕ Dismiss** on it. The finding is removed for this review session:
   - It disappears from the panel. It also no longer blocks deployment.
   - On **Re-review**, Claude is given the dismissed list and told not to report those findings again. If Claude reports one anyway (same file, category and title), it is filtered out.
   - Dismissed findings are listed in a collapsible **Dismissed by developer** section. Click **↺ Restore** to bring one back.
   - Starting a new review with the rocket button starts with an empty dismissed list.
8. Choose **⬇ Download Report** to save the review. In the save dialog, pick a format:
   - **PDF** (`.pdf`, the default): ready to attach, share or print. It is printed from the HTML report by the Microsoft Edge or Google Chrome already on your machine, running headless, so nothing extra is installed. If neither browser is found, set `reviewDeploy.pdfBrowserPath`.
   - **HTML** (`.html`): a standalone page you can open in any browser or email
   - **Markdown** (`.md`): good for pull requests, wikis or Jira
   - **JSON** (`.json`): the raw findings, for scripts or CI

   The default file name is `<component>-review-<yyyymmdd-hhmm>.pdf`, saved in the workspace root. In PDF and HTML reports, every finding is shown expanded. Each report includes the date, model, verdict, deploy-gate status and severity counts, then the list of findings with their fixes and sample code, the dismissed findings, the files reviewed, and your instructions for that run.

## Standard rules and project rules

Rules come in three layers. Each layer overrides the one before it:

| Layer | File | Who it applies to |
|---|---|---|
| 1. Standard rules | `rules/standard-rules.md`, shipped inside the extension | Every project |
| 2. Project rules | `.review-deploy/rules.md` in the Salesforce project (commit it) | Everyone working on that project |
| 3. Personal overrides | `.review-deploy/rules.local.md` (not committed) | Only you |

A project with no `rules.md` is reviewed against the standard rules as they are. To customise them for a project:

1. Run **Review & Deploy: View Standard Rules** to see the standard rules and their section headings.
2. Run **Review & Deploy: Edit Project Review Rules**. This creates `.review-deploy/rules.md` with instructions.
3. Add only what differs from the standard rules. Overriding works the same way as personal overrides (below):
   - a section with the same heading as a standard section replaces it, and an empty one removes it
   - other rules are added, and win over conflicting standard rules
   - a `## Severity rules` section sets severities. Project severity rules win over standard ones.

To skip the standard rules in a project and use only its own rules file, set `reviewDeploy.useStandardRules` to `false` in the workspace settings.

To change the standard rules for every project, edit `rules/standard-rules.md` in the extension repo and release a new version.

## Overriding team rules

Each developer can override team rules, such as naming conventions, for their own reviews only. The team rules file is not changed, and nobody else's reviews are affected.

1. Run **Review & Deploy: Edit My Rule Overrides** from the Command Palette. This creates `.review-deploy/rules.local.md` with instructions and an example. The file is in `.gitignore`, so it stays on your machine.
2. Add your rules. There are two ways to override:
   - **Replace a whole section.** Use the same heading as a section in the team rules. Numbers and punctuation are ignored, so `## Naming & structure` replaces `## Part 3 — Naming & structure`. Everything under your heading replaces that section. A heading with nothing under it removes the section.
   - **Add or change individual rules.** Write them above your first section heading, or under a heading that doesn't match a team section, such as `## Other overrides`. When one conflicts with a team rule, yours wins, and Claude won't report violations of the team rule it replaces.

   Anything below a matching heading belongs to that section, up to the next heading.

```markdown
- System.debug is allowed in test classes.

## Naming & structure
- Apex classes use PascalCase with a functional suffix: AccountService, AccountSelector.
- LWC folders use camelCase with no namespace prefix.
```

### Setting your own severity and category

To decide for yourself how serious an issue is, add a `## Severity rules` section, one rule per line:

```markdown
## Severity rules
- [high] System.debug statement left in Apex code
- [critical | security] Hard-coded password, token or API key
- [low | naming] Variable name that doesn't follow camelCase
```

- The format is `- [severity] what to look for` or `- [severity | category] what to look for`. Severity is `critical`, `high`, `medium` or `low`. Category is any word you choose, for example `logging` or `naming`. If you leave it out, Claude picks one.
- Claude checks every rule and reports each place the code matches it. The extension then sets your severity and category on that finding, so Claude can't rate it lower or higher. Under the finding, the panel and reports show **Severity set by rule**.
- The severity drives the [deploy gate](#deploy-gate). With the default `blockingSeverities`, a `[high]` rule blocks deployment until the issue is fixed or dismissed.
- Your other rules can still limit where a severity rule applies. For example, `- System.debug is allowed in test classes.` together with `- [high] System.debug statement` reports debug statements as high everywhere except test classes.
- The team can add the same section to `rules.md`. When a team severity rule and one of yours cover the same issue, yours wins.
- A line that isn't in this format is ignored, and you're warned when the review starts.

When rules conflict, this order applies, highest first: the instructions you type for a run, your overrides, the project rules, the standard rules, then built-in best practices.

The results panel and downloaded reports list which overrides a review used, under **Rules**.

To use the same overrides in every project, set `reviewDeploy.overrideRulesFile` in your **User** settings to an absolute path or a `~/` path, for example `~/.review-deploy/my-rules.md`.

## Deploy gate

A component with unresolved **critical, high or medium** findings can't be deployed until it is fixed and re-reviewed. Dismissing those findings also unblocks it. Low findings never block. To change which severities block, use `reviewDeploy.blockingSeverities`.

The gate applies to every way of deploying:

| Deploy route | How it's blocked | What the developer sees |
|---|---|---|
| **Deploy** in the review panel | The extension refuses to deploy | A dialog listing each blocking finding |
| **SFDX: Deploy This Source to Org**, deploy-on-save, manifest deploys (Salesforce Extensions) | The component is listed in a managed section of `.forceignore` | The Salesforce Extensions report the generic error *"Expected ComponentSet to be non-empty, but got size 0"*, which this extension can't change. The full information is shown here instead: a **⛔ badge** on the component in the Explorer, a **⛔ Deploy Blocked: Show Why** item in the right-click menu (next to SFDX: Deploy), a **⛔ Deploy blocked** status bar item while a file of the component is open, and a warning with the findings when deploy-on-save skips it |
| `sf project deploy start` / `validate` in a terminal | The **sf CLI gate** plugin | The deploy stops with the list of findings. A whole-project deploy goes ahead without the blocked components, with a warning |
| `sf project deploy start` / `generate manifest` in a VS Code terminal, **without** the sf CLI gate | The managed `.forceignore` section | sf prints a misleading *"NothingToDeploy: No local changes to deploy"* (or writes an empty `package.xml`). Once the command finishes, the extension shows a **Deploy blocked** notification naming the component and its findings, with **Show Findings** and **Re-review** buttons. This needs VS Code 1.93+ with terminal shell integration (on by default) and doesn't apply to terminals outside VS Code |

### Review required before deploy

Apex classes and triggers, LWC, Aura and Visualforce can only be deployed once Claude has reviewed their **current** code. A component that was never reviewed, or that changed since its last review, is reviewed automatically when you deploy it:

| Deploy route | What happens to a component without an up-to-date review |
|---|---|
| **sf CLI** (`sf project deploy start` / `validate`, with the sf CLI gate installed) | The gate runs the Claude review before sf deploys, printing *"Claude is reviewing AccountService…"*. If the review finds critical, high or medium issues, the deploy stops and lists them. If the review passes, the deploy continues. With `--source-dir`, `--metadata` or `--manifest`, only the components in the deploy are checked. A whole-project deploy checks every component. |
| **Deploy-on-save** | When you save, the component is held back from the automatic deploy, and Claude reviews it. If the review passes, the extension deploys it (**SFDX: Deploy This Source to Org**). If it fails, you get a *"Deploy-on-save blocked"* message with **Show Findings**. |
| **SFDX: Deploy This Source to Org** (right-click) | The Salesforce Extensions give this extension no way to run code before their deploy, so the review can't run here automatically. Instead, a component you edit is held back (via `.forceignore`) until it's reviewed. It gets a **⚠ badge** in the Explorer, a **Review required before deploy** status bar item, and a **⛔ Deploy Blocked: Show Why → Review now** item in the right-click menu. |
| **Deploy** in the review panel | If you've edited the code (or applied a fix) since the review, Claude reviews it again before deploying. |

- Only edits matter. Line-ending differences, for example from a git checkout on another OS, don't count as a change.
- Findings you dismissed are remembered for that component, so automatic re-reviews don't report them again.
- If the review can't run, for example because Claude Code isn't signed in, the sf CLI gate blocks the deploy rather than letting unreviewed code through.
- The sf CLI gate reviews at most `maxAutoReviewComponents` components (10 by default) per deploy. A deploy that needs more reviews is blocked, with a list of the components.
- **Starting to use this on an existing project:** run **Review & Deploy: Mark Current Code as Reviewed** once. Every component is then recorded as reviewed in its current state, and is only reviewed again when it changes. Otherwise, the first whole-project deploy would need to review everything.
- To turn this off and only block components with known findings, set `reviewDeploy.requireReview` to `false`.

How it works:

- Review results are recorded in `.review-deploy/deploy-gate.json`. It holds blocked components and their findings, a fingerprint of each component's code at its last review, and the components edited since then. The extension keeps the `.forceignore` section in sync with it; don't edit that section by hand.
- A component is blocked when its review finishes with blocking findings. It is unblocked when a re-review finds none, or when those findings are dismissed.
- Install the **sf CLI gate** once per machine. You'll be offered it the first time a component is blocked, or you can run **Review & Deploy: Install sf CLI Deploy Gate** from the Command Palette. It runs `sf plugins link` on a copy kept in `~/.review-deploy/sf-deploy-gate`. When the extension is updated, it updates that copy too. It also saves your review settings in `~/.review-deploy/settings.json` for the gate. To remove it, run `sf plugins unlink review-deploy-gate`.
- If you commit `.review-deploy/deploy-gate.json` and `.forceignore`, the block also applies to teammates and CI. If you want the gate to stay on your machine only, keep both files out of commits.
- While a component is blocked, it is also skipped by retrieves, because they read `.forceignore` too.
- **Review & Deploy: Show Deployment-Blocking Findings** lists everything that is blocked. You can jump to a finding or start a re-review from there.

## Setup

**No API key is needed.** The review runs through the Claude Code CLI (`claude -p`) and uses your existing Claude Code sign-in. Usage counts against your Claude plan. Each developer needs Claude Code installed and signed in: run `claude` once in a terminal to sign in.

The extension has no npm dependencies, so there is nothing to install.

- **Run in development:** in the Salesforce project, open *Run and Debug*, choose **Run Claude Review & Deploy**, and press **F5**.
- **Install permanently:** in `review-deploy-extension`, run `npx @vscode/vsce package --allow-missing-repository`, then use *Extensions → … → Install from VSIX*.

If the extension can't find `claude`, set `reviewDeploy.claudePath` to the full path, for example `C:\Users\<you>\.local\bin\claude.exe`.

## Settings (`reviewDeploy.*`)

| Setting | Default | Purpose |
|---|---|---|
| `claudePath` | `claude` | Path to the Claude Code CLI (found automatically in `~/.local/bin`) |
| `model` | `claude-opus-5-5` | Claude model |
| `effort` | `high` | Review depth (`low` … `max`) |
| `rulesFile` | `.review-deploy/rules.md` | Project rules, which override the standard rules |
| `useStandardRules` | `true` | Apply the standard rules shipped with the extension underneath the project rules |
| `overrideRulesFile` | `.review-deploy/rules.local.md` | Your personal overrides of the team rules (see [Overriding team rules](#overriding-team-rules)) |
| `askForInstructions` | `true` | Ask for one-off instructions on each click |
| `blockingSeverities` | `["critical","high","medium"]` | Finding severities that block deployment (see [Deploy gate](#deploy-gate)) |
| `requireReview` | `true` | Code must have an up-to-date review to deploy. Unreviewed code is reviewed automatically on deploy (see [Review required before deploy](#review-required-before-deploy)) |
| `maxAutoReviewComponents` | `10` | Most components the sf CLI gate reviews automatically for one deploy |
| `targetOrg` | *(empty)* | `--target-org` alias (empty means the project default) |
| `maxFiles` | `60` | Most files sent per review |
| `pdfBrowserPath` | *(empty)* | Edge or Chrome executable used to create PDF reports (found automatically when empty) |
