# Changelog

## 0.4.1

- **PR reviews and the PR chat judge only what the pull request changes.** The unchanged lines shown around each change (`prContextLines`) are only there so Claude understands the change. Claude no longer says the functionality breaks, or suggests review points, because of problems that were already in that unchanged code. A change with no functional effect (a debug line, a comment, formatting) is answered with "No functional change". Claude is also told exactly how many lines the pull request adds and removes in each file.
- Claude findings about unchanged code (more than 2 lines from any changed line) start unticked, tagged **unchanged code**. Tick one to include it in the report.
- Files in `.review-deploy/` (the extension's own records, such as `deploy-gate.json`) are no longer reviewed as part of a pull request.
- **Save Report saves one file**, in the format you pick (PDF, HTML, Markdown or JSON), instead of always adding a `.json` copy. **Send to Developer → Email the developer** still saves the `.json` copy too, so the developer can open the report in VS Code with **Open PR Review Report**.

## 0.4.0

- **Source → target in the status bar**: the last source and target branches you picked (or `prSourceBranch` / `prTargetBranch` from the settings) are always shown in the status bar, e.g. `dev → qa #42`. Click it to review a pull request. In steps 1/2 and 2/2 the default branch is already typed in the input box and selected, so Enter takes it (clear the text to see every branch). Step 1/2 also offers the last source → target pair first, so you can review the same branches again in one click.
- **Several pull requests for the same branches**: when you start a PR review and you're signed in to GitHub, the open pull requests from the source into the target branch are looked up. If there is more than one, you're asked which one the review is for. Comments and the report are then posted on that pull request, and the panel and report header link to it (**PR #42**). The next question, whether to continue the last review or start a new one, is then only about earlier reviews of that pull request, never about reviews of other pull requests between the same branches. A re-review keeps its pull request.
- **Chat summary in the report**: **📝 Add chat summary to report** under the PR review chat lets you choose which questions and answers to include (all are ticked; untick the ones to leave out). Claude summarises only those for the developer, and the summary goes into the report under **Chat summary**, with the questions it covers, in the PDF/HTML/Markdown report, the `.json` and the report posted on the pull request. You can edit its title and text, or remove it, in the panel. Summaries stay when you start a new chat, so each chat can add its own.
- **↻ New chat** in the PR review chat (beside the title and under the input) clears the earlier questions and answers. Comments already added to the report stay.

## 0.3.0

- **User stories from Jira or Asana**: link the story a pull request implements, from Jira Cloud, Jira Server / Data Center or Asana, and pick the project it's in. Claude checks the changes against the story's description, acceptance criteria, subtasks and comments, criterion by criterion, and treats later comments as changes to the requirement. Jira keys in the branch name and commits are suggested. Stories stay linked for re-reviews and are read again then, and reports link to them. Tokens are kept in your OS keychain. With several stories linked, **Check the changes against all stories** gives one answer: a section per story, the overall result, conflicts between the stories and changes that belong to none of them. Checking against a story starts a new chat, so a re-check isn't mixed with the earlier answers. The panel shows the connected Jira / Asana account and its project beside the **Link user story** button. New command: **Connect Jira or Asana**.

## 0.2.1

- **Re-review shows unfixed items in full**: items sent last time that are still not fixed are shown again with all their details (description, what to change, suggested code, your earlier note) and a **✗ Not fixed** tag with Claude's note on what is still wrong. They stay in the developer's report and are checked again in the next round. The follow-up section lists the fixed items.
- **Review links open at the line**: clicking a location highlights only that line and keeps it in view, instead of the diff jumping to the file's first change. Added or deleted files open as the file itself, not as a diff where every line is marked. The code opens next to the PR review panel instead of on top of it, and the panel stays on the item you clicked (marked) instead of going back to the header, also after switching tabs.

## 0.2.0

- **Pull request review** (e.g. dev → QA): Claude reviews only the changes between two branches: the developer's branch (e.g. dev) and the branch it merges into (e.g. QA). One developer per branch is assumed, so the report goes to the branch's main author. The reviewer includes or excludes findings, changes severities, adds notes and their own line comments (also from the editor's right-click menu), and picks a decision. Then **Send to Developer** saves a PDF/HTML/Markdown report plus a `.json` copy and opens an email draft to the developers, or copies the report as Markdown for the pull request. Re-reviews check whether the items sent last time were fixed. Each new review of a branch pair starts fresh and is saved separately, because the same branches (e.g. dev → QA) carry many unrelated pull requests over time. You're asked whether it continues an earlier review only when that review touched the same files. The panel's **Re-review** button always continues its own review.
- **Ask Claude about a pull request**: a chat in the PR review panel. Claude sees only the pull request's changes, like the review. The reviewer can paste a requirement or acceptance criteria and ask whether the changes implement it, criterion by criterion, or ask about the functional impact, unused code and QA tests. Review points Claude suggests can be added to the developer's report with one click. Each answer says whether the functionality will work with the changes. When Claude thinks it will break, the chat asks **"Do you want to post the chat summary as a comment on this change?"**. **Yes** adds Claude's summary for the developer (what breaks, where, how to fix it) to the report and shares it on the reviewed commit, so the developer sees it at once in the status bar and in **Show Pull Request Decisions**.
- **Comments on the GitHub pull request**: **↗ Post on PR** posts any reviewer comment, including chat summaries, on the pull request on GitHub or GitHub Enterprise. It uses VS Code's GitHub sign-in. A comment on a changed line goes on that line in *Files changed*, and others go in the conversation. When Claude's chat says the changes break the functionality, **Yes, post comment** posts the summary there directly. Any other chat answer can be posted with **↗ Post summary on PR**. **↗ Post Report on PR** (also in Send to Developer) posts the whole review report as a comment and updates it if you post it again in the same round. Annotations such as `@AuraEnabled` are no longer turned into GitHub @mentions.
- **Unused and broken methods**: PR reviews check where each added or removed Apex method, LWC function and Aura function is used in the whole source branch, and report methods nothing calls (for example `@AuraEnabled` methods the LWC never imports) and removed methods that are still called.
- **Pull request decisions**: the reviewer's decision (Approved, Approved with comments, Changes requested) is recorded on the reviewed commit with **Record Decision** or **Send to Developer**, and shared through the git remote as a git note (no branch or file changes). The reviewer and the developer see it in the status bar for their branch, including commits pushed since, and in **Show Pull Request Decisions**, which lists the decision history of every branch.
- **Open PR Review Report**: the developer opens the `.json` report in VS Code, jumps to each line and ticks items off as they're fixed.

## 0.1.2

- Fix: "Claude Code CLI not found" when Claude Code was installed. The CLI is now also found when it comes with the Claude Code VS Code extension (newest version), when it was installed with npm (Windows `claude.cmd` is now run correctly), and when it was installed after VS Code was started (the user PATH is re-read). The error now lists where it looked, with buttons to set the path or install Claude Code. A configured `claudePath` that no longer exists falls back to the automatic search.

## 0.1.1

- Review panel: finding cards no longer squeeze the title or overflow sideways when the panel is narrow. The category and buttons wrap below the title.

## 0.1.0

First Marketplace release.

- Review an Apex class, trigger, Visualforce page, LWC or Aura bundle with Claude Code before deploying it, against built-in Salesforce best practices, the standard rules shipped with the extension, your project's rules and your personal overrides.
- Findings with severity, file and line, and exact code changes shown as diffs that can be applied from the editor.
- Chat with Claude about the review and have it propose changes.
- Deploy gate: components with critical, high or medium findings are blocked from every deploy route (review panel, SFDX: Deploy, deploy-on-save and, with the sf CLI gate, `sf project deploy start`).
- Review required before deploy: code that was never reviewed, or changed since its review (including outside VS Code), is held back until it is reviewed.
- Reports as PDF, HTML, Markdown or JSON, including who ran the review and a section listing every override and bypass: hidden or downgraded findings, dismissed findings, weakened gate settings and one-off instructions.
