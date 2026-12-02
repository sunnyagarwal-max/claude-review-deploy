# Changelog

## Unreleased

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
