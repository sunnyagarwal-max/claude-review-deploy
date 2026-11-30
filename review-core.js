// Claude Review & Deploy — review engine shared by the VS Code extension and the sf CLI gate
// (sf-deploy-gate/hooks/prerun.js). No VS Code dependency: settings are passed in.

const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const { spawn } = require("child_process");

class CancelledError extends Error {}
const TEXT_EXTENSIONS = new Set([
  ".js", ".ts", ".html", ".css", ".xml", ".cls", ".trigger", ".cmp", ".app",
  ".evt", ".intf", ".design", ".auradoc", ".svg", ".page", ".component",
  ".json", ".md", ".soql", ".apex", ".tokens", ".flow", ".yaml", ".yml"
]);
const MAX_FILE_BYTES = 200 * 1024;

const SYSTEM_PROMPT = `You are a senior Salesforce technical architect performing a pre-deployment code review.
You review Lightning Web Components, Aura components, Apex classes/triggers, Visualforce and metadata.

Review for, in priority order:
1. Security: CRUD/FLS enforcement (WITH USER_MODE / Security.stripInaccessible), sharing keywords, SOQL injection, XSS (lwc:dom="manual", innerHTML), hardcoded IDs/credentials/URLs.
2. Governor limits & performance: SOQL/DML inside loops, non-bulkified triggers, unselective queries, missing LIMIT, heavy loops, unnecessary @wire re-fetches, missing cacheable=true, excessive re-renders, large payloads.
3. Correctness & error handling: unhandled promise rejections, missing null checks, swallowed exceptions, missing toast/error UI.
4. LWC/Aura best practices: reactive properties, lifecycle hook misuse, event naming, querySelector misuse, disconnectedCallback cleanup, SLDS / design-token usage, accessibility (labels, aria, keyboard).
5. Apex best practices: trigger handler pattern, separation of concerns, magic numbers, test coverage concerns, async usage.
6. Maintainability: dead code, console.log/System.debug left in, duplication, naming.

Rules:
- Only report issues you can point to in the provided code. Cite the exact file path and line number (lines are prefixed "N|").
- Every finding must include a concrete recommendation.
- Whenever the fix is a code change inside the cited file, give it as an exact replacement so it can be shown as a diff:
  - fixStartLine / fixEndLine: the first and last line numbers (1-based, inclusive) that the fix replaces.
  - originalCode: those lines copied exactly from the file, without the "N|" prefixes, keeping their indentation.
  - replacementCode: the complete new text for those lines, with correct indentation. Use "" to delete the lines.
  - To add new code, include one or more neighbouring lines in originalCode and repeat them in replacementCode around the added code.
  - Keep the range as small as possible. One contiguous range per finding.
  - In this case leave suggestedCode "".
- If the fix can't be expressed that way (it needs a new file, or changes in several places), set fixStartLine and fixEndLine to 0 and originalCode and replacementCode to "", and put a short corrected snippet in suggestedCode if it helps.
- The project's own rules and the user's instructions take precedence over general best practices. Tag findings that come from them with category "user_rule".
- <rule_overrides> holds this developer's personal rules. They take precedence over <project_rules> and general best practices: where one conflicts with a project rule, follow the override and do not report violations of the project rule it replaces. Tag findings that come from an override with category "user_rule".
- Order of precedence, highest first: <user_instructions>, <rule_overrides>, <project_rules>, general best practices.
- Severity: critical = will break, leak data or hit limits in production; high = serious risk; medium = should fix soon; low = polish.
- <severity_rules> lists checks the team or developer has given a fixed severity, each with an id in brackets such as [L1] or [T2]. Treat each one as a rule to check: report every place the code matches it, and set that finding's ruleId to the rule's id. The severity and category written next to the rule are applied automatically, so don't re-judge them. Other rules can still limit where a severity rule applies (for example "System.debug is allowed in test classes"). If more than one severity rule matches, use the L (developer) rule over the T (project) rule, and either over the S (standard) rule. For findings that don't come from a severity rule, set ruleId to "".
- If the component is clean, return an empty findings list. Do not invent issues.
- <dismissed_findings> lists findings the developer has already reviewed and rejected as not useful. Never report them again, nor the same issue reworded or at a shifted line number, and do not let them affect deployRecommendation.`;

const REVIEW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["deployRecommendation", "findings"],
  properties: {
    deployRecommendation: { type: "string", enum: ["ready", "ready_with_warnings", "not_ready"] },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "severity", "category", "file", "line", "title", "description", "recommendation",
          "fixStartLine", "fixEndLine", "originalCode", "replacementCode", "suggestedCode", "ruleId"
        ],
        properties: {
          severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
          category: {
            type: "string",
            enum: ["security", "governor_limits", "performance", "correctness", "best_practice", "accessibility", "maintainability", "testing", "user_rule"]
          },
          file: { type: "string" },
          line: { type: "integer" },
          title: { type: "string" },
          description: { type: "string" },
          recommendation: { type: "string" },
          fixStartLine: { type: "integer" },
          fixEndLine: { type: "integer" },
          originalCode: { type: "string" },
          replacementCode: { type: "string" },
          suggestedCode: { type: "string" },
          ruleId: { type: "string" }
        }
      }
    }
  }
};

// --- Severity rules ----------------------------------------------------------

const SEVERITIES = ["critical", "high", "medium", "low"];
const SEVERITY_SECTION_KEY = "severity rules";
const SEVERITY_LINE = /^\s*[-*+]\s*\[\s*([a-z]+)\s*(?:[|/,:]\s*([^\]]*?))?\s*\]\s*(.+?)\s*$/i;

/**
 * Take the "## Severity rules" sections out of a rules file.
 * Returns the text without them, the parsed rules (ids prefixed with idPrefix), and lines that couldn't be parsed.
 */
function extractSeverityRules(text, idPrefix) {
  const { lines, heads } = parseSections(stripComments(text || ""));
  const rules = [];
  const invalid = [];
  const drop = new Array(lines.length).fill(false);
  for (const h of heads) {
    if (h.key !== SEVERITY_SECTION_KEY || drop[h.line]) continue;
    for (let i = h.line; i < h.end; i++) {
      drop[i] = true;
      const line = lines[i];
      if (i === h.line || /^#{1,6}\s/.test(line) || !line.trim()) continue;
      const m = SEVERITY_LINE.exec(line);
      const severity = m && m[1].toLowerCase();
      if (!m || !SEVERITIES.includes(severity)) {
        invalid.push(line.trim());
        continue;
      }
      const category = (m[2] || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
      rules.push({ id: `${idPrefix}${rules.length + 1}`, severity, category, text: m[3] });
    }
  }
  return { text: lines.filter((_, i) => !drop[i]).join("\n"), rules, invalid };
}

/** Force the severity/category of findings Claude matched to a severity rule. */
function applySeverityRules(findings, severityRules) {
  const byId = new Map((severityRules || []).map((r) => [r.id.toUpperCase(), r]));
  return findings.map((f) => {
    const rule = byId.get(String(f.ruleId || "").trim().replace(/^\[|\]$/g, "").toUpperCase());
    if (!rule) return { ...f, ruleId: "" };
    return {
      ...f,
      ruleId: rule.id,
      ruleText: rule.text,
      severity: rule.severity,
      category: rule.category || f.category
    };
  });
}

/** Workspace-relative, absolute or ~-relative path to a rules file. */
function resolveRulesPath(root, p) {
  if (!p || !String(p).trim()) return undefined;
  p = String(p).trim();
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) p = path.join(os.homedir(), p.slice(1));
  return path.isAbsolute(p) ? p : path.join(root, p);
}

function readIfExists(p) {
  try {
    return p && fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  } catch {
    return "";
  }
}

/** Heading text normalized for matching: "Part 3 — Naming & Structure" and "naming & structure" match. */
function headingKey(title) {
  return title
    .toLowerCase()
    .replace(/^\s*(part\s+)?\d+(\.\d+)*\s*[.):—–-]*\s*/, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Markdown headings outside code fences, each with the line range of its section (up to the next heading of the same or higher level). */
function parseSections(text) {
  const lines = text.split(/\r?\n/);
  const heads = [];
  let inFence = false;
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const m = !inFence && /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) heads.push({ level: m[1].length, title: m[2].trim(), key: headingKey(m[2]), line: i });
  });
  heads.forEach((h, idx) => {
    const next = heads.slice(idx + 1).find((n) => n.level <= h.level);
    h.end = next ? next.line : lines.length;
  });
  return { lines, heads };
}

const stripComments = (s) => s.replace(/<!--[\s\S]*?-->/g, "");
const isBlank = (lines) => !lines.some((l) => l.trim());

/**
 * Merge the team rules with a developer's personal overrides.
 * - An override section whose heading matches a team section replaces that section (an empty one removes it).
 * - Everything else in the override file is sent as free-form overrides that win over conflicting team rules.
 */
function mergeRules(teamText, overrideText, replacedBy = "the developer's personal rules") {
  const result = { rules: teamText, overrides: "", replaced: [], removed: [] };
  const override = parseSections(stripComments(overrideText || ""));
  if (isBlank(override.lines)) return result;

  const team = parseSections(teamText);
  const consumed = new Array(override.lines.length).fill(false);
  const replacements = []; // { start, end, lines } over team lines

  for (const oh of override.heads) {
    if (consumed[oh.line] || !oh.key) continue; // nested inside a section already used as a replacement
    const targets = team.heads.filter((th) => th.key === oh.key);
    if (!targets.length) continue;
    const body = override.lines.slice(oh.line + 1, oh.end);
    for (let i = oh.line; i < oh.end; i++) consumed[i] = true;
    for (const th of targets) {
      replacements.push({
        start: th.line,
        end: th.end,
        title: th.title,
        lines: isBlank(body)
          ? []
          : [team.lines[th.line], "", `(This section has been replaced by ${replacedBy}.)`, ...body]
      });
    }
  }

  // Apply bottom-up; skip a team range already covered by a larger replaced range.
  replacements.sort((a, b) => a.start - b.start || b.end - a.end);
  const chosen = [];
  for (const r of replacements) {
    if (!chosen.some((c) => r.start >= c.start && r.end <= c.end)) chosen.push(r);
  }
  const teamLines = team.lines.slice();
  for (const r of chosen.slice().reverse()) {
    teamLines.splice(r.start, r.end - r.start, ...r.lines);
    (r.lines.length ? result.replaced : result.removed).push(r.title);
  }
  result.replaced.reverse();
  result.removed.reverse();
  result.rules = teamLines.join("\n");

  // Leftover override text; drop it if only headings remain (e.g. the file's title).
  const leftover = override.lines.filter((_, i) => !consumed[i]);
  if (leftover.some((l) => l.trim() && !/^#{1,6}\s/.test(l))) result.overrides = leftover.join("\n").trim();
  return result;
}

/** Standard rules shipped with the extension (also copied next to review-core.js for the sf CLI gate). */
const STANDARD_RULES_FILE = path.join(__dirname, "rules", "standard-rules.md");

/**
 * The rules for a review, in three layers (later layers win):
 *   1. the standard rules shipped with the extension (rules/standard-rules.md)
 *   2. the project's rules file (.review-deploy/rules.md), which overrides the standard rules
 *   3. the current developer's personal overrides (.review-deploy/rules.local.md)
 * Layers 2 and 3 override the same way: a section with a matching heading replaces that section
 * (an empty one removes it); other text is added and wins over conflicting rules.
 */
function loadRules(root, { rulesFile, overrideRulesFile, useStandardRules = true } = {}) {
  const teamPath = resolveRulesPath(root, rulesFile);
  const overridePath = resolveRulesPath(root, overrideRulesFile);
  // Severity rules are pulled out of every file and enforced by the extension, not merged as prose.
  const std = extractSeverityRules(useStandardRules ? readIfExists(STANDARD_RULES_FILE) : "", "S");
  const team = extractSeverityRules(readIfExists(teamPath), "T");
  const mine = extractSeverityRules(readIfExists(overridePath), "L");

  // Project rules on top of the standard rules.
  let projectRules = team.text;
  let project = { replaced: [], removed: [], overrides: "" };
  const hasStandard = !isBlank(std.text.split(/\r?\n/)) || std.rules.length > 0;
  if (hasStandard) {
    project = mergeRules(std.text, team.text, "this project's rules");
    projectRules = project.rules;
    if (project.overrides) {
      projectRules +=
        "\n\n## Project-specific rules\n\n" +
        "(From this project's rules file. Where one of these conflicts with a standard rule above, this one wins.)\n\n" +
        project.overrides;
    }
  }

  // Personal overrides on top of both.
  const merged = mergeRules(projectRules, mine.text);
  merged.severityRules = [...mine.rules, ...team.rules, ...std.rules];
  merged.invalidSeverityRules = [...mine.invalid, ...team.invalid, ...std.invalid];
  merged.overridePath =
    merged.overrides || merged.replaced.length || merged.removed.length || mine.rules.length ? overridePath : undefined;
  merged.standard = hasStandard;
  merged.projectPath = teamPath && fs.existsSync(teamPath) ? teamPath : undefined;
  merged.project = {
    replaced: project.replaced,
    removed: project.removed,
    added: Boolean(project.overrides),
    severityRules: team.rules.length
  };
  return merged;
}

/** The <severity_rules> block sent to Claude. */
function severityRulesBlock(severityRules) {
  if (!severityRules || !severityRules.length) return "(none)";
  return severityRules
    .map((r) => `- [${r.id}] severity ${r.severity}${r.category ? `, category ${r.category}` : ""}: ${r.text}`)
    .join("\n");
}

/** One line describing which rule layers (and which overrides) a review used. */
function describeRules(rules) {
  if (!rules) return "Team rules only";
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const layers = [];

  if (rules.standard) layers.push("Standard rules");
  if (rules.projectPath) {
    const p = rules.project || {};
    const parts = [];
    if (rules.standard) {
      if (p.replaced && p.replaced.length) parts.push(`replaced sections: ${p.replaced.join(", ")}`);
      if (p.removed && p.removed.length) parts.push(`removed sections: ${p.removed.join(", ")}`);
      if (p.added) parts.push("additional project rules");
    }
    if (p.severityRules) parts.push(plural(p.severityRules, "severity rule"));
    const label = rules.standard ? "project overrides" : "Project rules";
    layers.push(`${label} from ${path.basename(rules.projectPath)}${parts.length ? ` (${parts.join("; ")})` : ""}`);
  }
  if (rules.overridePath) {
    const parts = [];
    if (rules.replaced.length) parts.push(`replaced sections: ${rules.replaced.join(", ")}`);
    if (rules.removed.length) parts.push(`removed sections: ${rules.removed.join(", ")}`);
    if (rules.overrides) parts.push("additional personal rules");
    const mySeverity = (rules.severityRules || []).filter((r) => r.id.startsWith("L")).length;
    if (mySeverity) parts.push(plural(mySeverity, "severity rule"));
    layers.push(`personal overrides from ${path.basename(rules.overridePath)} (${parts.join("; ")})`);
  }
  return layers.length ? layers.join(" + ") : "No rules files (built-in best practices only)";
}


const TYPE_BY_EXT = {
  ".cls": "ApexClass", ".trigger": "ApexTrigger", ".page": "ApexPage", ".component": "ApexComponent"
};

/**
 * The deployable component a path belongs to:
 * - a file or folder inside an LWC / Aura bundle -> the whole bundle
 * - an Apex / VF / trigger file -> the source file plus its -meta.xml
 * - any other folder -> the folder itself
 */
function componentOf(target) {
  const parts = target.split(path.sep);
  const bundleIdx = parts.findIndex((p) => p === "lwc" || p === "aura");
  if (bundleIdx !== -1 && parts.length > bundleIdx + 1 && parts[bundleIdx + 1] !== "__tests__") {
    return {
      name: parts[bundleIdx + 1],
      type: parts[bundleIdx] === "lwc" ? "LightningComponentBundle" : "AuraDefinitionBundle",
      paths: [parts.slice(0, bundleIdx + 2).join(path.sep)]
    };
  }
  if (fs.existsSync(target) && fs.statSync(target).isFile()) {
    const base = target.endsWith("-meta.xml") ? target.slice(0, -"-meta.xml".length) : target;
    const ext = path.extname(base).toLowerCase();
    return {
      name: path.basename(base, ext),
      type: TYPE_BY_EXT[ext] || "",
      paths: fs.existsSync(base + "-meta.xml") ? [base, base + "-meta.xml"] : [base]
    };
  }
  return { name: path.basename(target), type: "", paths: [target] };
}

function collectFiles(deployPaths, maxFiles) {
  const files = [];
  const skipped = [];
  const walk = (p) => {
    const stat = fs.statSync(p);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(p)) {
        if (entry === "node_modules" || entry.startsWith(".")) continue;
        walk(path.join(p, entry));
      }
      return;
    }
    if (!TEXT_EXTENSIONS.has(path.extname(p).toLowerCase())) return;
    if (stat.size > MAX_FILE_BYTES) return skipped.push(`${p} (too large: ${Math.round(stat.size / 1024)} KB)`);
    if (files.length >= maxFiles) return skipped.push(`${p} (over maxFiles limit)`);
    files.push(p);
  };
  deployPaths.forEach(walk);
  return { files: [...new Set(files)], skipped };
}


// --- Claude review ---------------------------------------------------------

/** Find the Claude Code CLI. VS Code's PATH may not include ~/.local/bin. */
function claudeExecutable(configured) {
  if (configured && configured !== "claude") return configured;
  const candidates = [
    path.join(os.homedir(), ".local", "bin", process.platform === "win32" ? "claude.exe" : "claude"),
    path.join(os.homedir(), ".claude", "local", process.platform === "win32" ? "claude.exe" : "claude")
  ];
  return candidates.find((c) => fs.existsSync(c)) || "claude";
}

function buildUserMessage(root, files, rules, overrides, severityRules, instructions, dismissed) {
  const fileBlocks = files.map((f) => {
    const rel = path.relative(root, f).split(path.sep).join("/");
    const numbered = fs
      .readFileSync(f, "utf8")
      .split(/\r?\n/)
      .map((line, i) => `${i + 1}|${line}`)
      .join("\n");
    return `<file path="${rel}">\n${numbered}\n</file>`;
  });

  const dismissedBlock = dismissed.length
    ? dismissed
        .map((f) => `- [${f.category}] ${f.file}${f.line > 0 ? `:${f.line}` : ""}: ${f.title}`)
        .join("\n")
    : "(none)";

  return [
    `<project_rules>\n${rules || "(none)"}\n</project_rules>`,
    `<rule_overrides>\n${overrides || "(none)"}\n</rule_overrides>`,
    `<severity_rules>\n${severityRulesBlock(severityRules)}\n</severity_rules>`,
    `<user_instructions>\n${instructions || "(none)"}\n</user_instructions>`,
    `<dismissed_findings>\n${dismissedBlock}\n</dismissed_findings>`,
    `<component_files>\n${fileBlocks.join("\n\n")}\n</component_files>`,
    "Review these files for deployment and return the list of required optimizations."
  ].join("\n\n");
}

/** Identity of a finding across reviews (line numbers shift as code changes, so they're left out). */
function findingKey(f) {
  const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return `${norm(f.file)}|${f.category}|${norm(f.title)}`;
}

let nextFindingId = 1;

/**
 * Run one Claude review.
 * opts: { claudePath, model, effort, onCancel(fn) } — onCancel registers a callback that kills the review.
 */
function runReview(root, files, rules, instructions, dismissed, opts = {}) {
  const prompt = buildUserMessage(root, files, rules.rules, rules.overrides, rules.severityRules, instructions, dismissed);

  // System prompt via a temp file (avoids command-line length/quoting issues).
  const sysFile = path.join(os.tmpdir(), `review-deploy-system-${process.pid}.md`);
  fs.writeFileSync(sysFile, SYSTEM_PROMPT, "utf8");

  const args = [
    "-p",
    "--output-format", "json",
    "--json-schema", JSON.stringify(REVIEW_SCHEMA),
    "--system-prompt-file", sysFile,
    "--tools", "",                 // pure review: Claude gets the code in the prompt, no file/shell access
    "--strict-mcp-config",         // don't start any MCP servers
    "--no-session-persistence",
    "--model", opts.model || DEFAULT_SETTINGS.model,
    "--effort", opts.effort || DEFAULT_SETTINGS.effort
  ];

  return new Promise((resolve, reject) => {
    // Run outside the project so project hooks/CLAUDE.md don't interfere.
    const child = spawn(claudeExecutable(opts.claudePath), args, { cwd: os.tmpdir(), windowsHide: true });
    let stdout = "";
    let stderr = "";
    let cancelled = false;
    if (opts.onCancel) {
      opts.onCancel(() => {
        cancelled = true;
        child.kill();
      });
    }
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => {
      if (err.code === "ENOENT") {
        reject(new Error("CLAUDE_NOT_FOUND"));
      } else reject(err);
    });
    child.on("close", (code) => {
      if (cancelled) return reject(new CancelledError());
      let out;
      try {
        out = JSON.parse(stdout);
      } catch {
        return reject(new Error(`Claude Code exited with code ${code}: ${(stderr || stdout).trim().slice(0, 500)}`));
      }
      if (out.is_error || !out.structured_output) {
        return reject(new Error(String(out.result || stderr || "Claude Code returned no review.").slice(0, 500)));
      }
      const review = out.structured_output;
      // Safety net: drop anything Claude re-reported despite it being dismissed.
      const dismissedKeys = new Set(dismissed.map(findingKey));
      // Severity rules first, so the dismissed check sees the same category the panel showed.
      review.findings = applySeverityRules(review.findings, rules.severityRules)
        .filter((f) => !dismissedKeys.has(findingKey(f)))
        .map((f) => ({ ...f, id: nextFindingId++ }));
      resolve(review);
    });
    child.stdin.end(prompt, "utf8");
  });
}

const GATE_FILE = ".review-deploy/deploy-gate.json";
const FI_START = "# >>> claude-review-deploy gate: managed automatically, do not edit >>>";
const FI_END = "# <<< claude-review-deploy gate <<<";

function blockingFindings(review, blockingSeverities) {
  const severities = new Set(blockingSeverities || DEFAULT_SETTINGS.blockingSeverities);
  return review.findings.filter((f) => severities.has(f.severity));
}

const relPath = (root, p) => path.relative(root, p).split(path.sep).join("/");
function isInside(child, parent) {
  const n = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rel = path.relative(n(parent), n(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}


const normPath = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));

// --- Settings shared with the sf CLI gate -----------------------------------
//
// The sf CLI hook runs outside VS Code, so the extension saves the settings the hook needs
// (per project) in ~/.review-deploy/settings.json.

const DEFAULT_SETTINGS = {
  claudePath: "claude",
  model: "claude-opus-5-5",
  effort: "high",
  rulesFile: ".review-deploy/rules.md",
  overrideRulesFile: ".review-deploy/rules.local.md",
  useStandardRules: true,
  blockingSeverities: ["critical", "high", "medium"],
  maxFiles: 60,
  requireReview: true,
  maxAutoReviewComponents: 10
};
const SETTINGS_FILE = path.join(os.homedir(), ".review-deploy", "settings.json");

function readSettingsFile() {
  try {
    const data = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
    if (data && typeof data.projects === "object") return data;
  } catch {
    /* missing or unreadable */
  }
  return { projects: {} };
}

function saveProjectSettings(root, settings) {
  const data = readSettingsFile();
  const key = normPath(root);
  if (JSON.stringify(data.projects[key]) === JSON.stringify(settings)) return;
  data.projects[key] = settings;
  fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function loadProjectSettings(root) {
  return { ...DEFAULT_SETTINGS, ...(readSettingsFile().projects[normPath(root)] || {}) };
}

// --- Code components ---------------------------------------------------------
//
// Components that need a review before they can be deployed. Other metadata (objects, layouts,
// flows, ...) is only reviewed when someone asks for it.

const CODE_TYPES = new Set([
  "ApexClass", "ApexTrigger", "ApexPage", "ApexComponent", "LightningComponentBundle", "AuraDefinitionBundle"
]);
const isCodeComponent = (c) => Boolean(c) && CODE_TYPES.has(c.type);
const componentKey = (root, comp) => relPath(root, comp.paths[0]);

/** Every code component in a file or folder. */
function codeComponentsIn(absPath) {
  if (!fs.existsSync(absPath)) return [];
  const own = componentOf(absPath);
  if (isCodeComponent(own)) return [own];
  if (!fs.statSync(absPath).isDirectory()) return [];
  const out = new Map();
  const add = (c) => isCodeComponent(c) && out.set(normPath(c.paths[0]), c);
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const parent = path.basename(dir);
        if ((parent === "lwc" || parent === "aura") && entry.name !== "__tests__") add(componentOf(p));
        else walk(p);
      } else if (TYPE_BY_EXT[path.extname(entry.name).toLowerCase()]) add(componentOf(p));
    }
  };
  walk(absPath);
  return [...out.values()];
}

/** Absolute package directories from sfdx-project.json. */
function packageDirs(root) {
  let dirs = [];
  try {
    const project = JSON.parse(fs.readFileSync(path.join(root, "sfdx-project.json"), "utf8"));
    dirs = (project.packageDirectories || []).map((d) => path.join(root, d.path));
  } catch {
    /* fall back to the default */
  }
  if (!dirs.length) dirs = [path.join(root, "force-app")];
  return dirs.filter((d) => fs.existsSync(d));
}

function allCodeComponents(root) {
  const out = new Map();
  for (const dir of packageDirs(root)) for (const c of codeComponentsIn(dir)) out.set(normPath(c.paths[0]), c);
  return [...out.values()];
}

const inPackageDir = (root, abs) => packageDirs(root).some((d) => isInside(abs, d));

/**
 * Fingerprint of a component's source. Line endings are normalized, so a git checkout on another OS
 * doesn't count as a change. `overrides` maps a normalized file path to text that is about to be saved.
 */
function componentHash(root, comp, overrides) {
  const { files, skipped } = collectFiles(comp.paths.filter((p) => fs.existsSync(p)), Infinity);
  const hash = crypto.createHash("sha256");
  for (const f of files.sort()) {
    const key = normPath(f);
    const text = overrides && overrides.has(key) ? overrides.get(key) : fs.readFileSync(f, "utf8");
    hash.update(relPath(root, f)).update("\0").update(text.replace(/\r\n/g, "\n")).update("\0");
  }
  skipped.forEach((s) => hash.update(s));
  return hash.digest("hex").slice(0, 24);
}

/** The code components a review covers, each with its fingerprint at review time. */
function snapshotOf(root, comps) {
  const snapshot = {};
  for (const comp of comps) snapshot[componentKey(root, comp)] = { comp, hash: componentHash(root, comp) };
  return snapshot;
}

function snapshotPaths(root, deployPaths) {
  return snapshotOf(root, deployPaths.flatMap((p) => codeComponentsIn(p)));
}

/** Has this component been reviewed (or dismissed) in exactly its current state? */
function reviewState(root, gate, comp, overrides) {
  const key = componentKey(root, comp);
  const record = gate.reviewed[key];
  const hash = componentHash(root, comp, overrides);
  return { key, hash, record, upToDate: Boolean(record && record.hash === hash) };
}

// --- Gate file ---------------------------------------------------------------
//
// deploy-gate.json holds:
//   blocked  - components whose last review has blocking findings
//   reviewed - the fingerprint of each code component at its last review, so a deploy can tell
//              whether the code has changed since (or was never reviewed)
//   pending  - code components edited in VS Code since their last review; with requireReview they're
//              held back in .forceignore (like blocked ones) until they're reviewed

function readGate(root) {
  let gate;
  try {
    gate = JSON.parse(fs.readFileSync(path.join(root, GATE_FILE), "utf8"));
  } catch {
    /* missing or unreadable: start empty */
  }
  if (!gate || typeof gate !== "object") gate = {};
  gate.version = 2;
  gate.blocked = gate.blocked || {};
  gate.reviewed = gate.reviewed || {};
  gate.pending = gate.pending || {};
  return gate;
}

function writeGate(root, gate) {
  const file = path.join(root, GATE_FILE);
  const empty = ["blocked", "reviewed", "pending"].every((k) => !Object.keys(gate[k]).length);
  if (empty && !fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  gate.updatedAt = new Date().toISOString();
  fs.writeFileSync(file, JSON.stringify(gate, null, 2) + "\n", "utf8");
  syncForceIgnore(root, gate);
}

/** Rewrite the managed section of .forceignore so it lists exactly the blocked and pending components. */
function syncForceIgnore(root, gate) {
  const file = path.join(root, ".forceignore");
  const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const eol = original.includes("\r\n") ? "\r\n" : "\n";

  const kept = [];
  let inBlock = false;
  for (const line of original.split(/\r?\n/)) {
    if (line.trim() === FI_START) inBlock = true;
    else if (line.trim() === FI_END) inBlock = false;
    else if (!inBlock) kept.push(line);
  }
  while (kept.length && kept[kept.length - 1].trim() === "") kept.pop();

  const ignored = [
    ...new Set([...Object.values(gate.blocked), ...Object.values(gate.pending)].flatMap((e) => e.paths))
  ];
  if (ignored.length) kept.push("", FI_START, ...ignored, FI_END);
  if (!kept.length) return;
  const updated = kept.join(eol) + eol;
  if (updated !== original) fs.writeFileSync(file, updated, "utf8");
}

const entryFor = (root, comp) => ({
  name: comp.name,
  type: comp.type,
  paths: comp.paths.map((p) => relPath(root, p))
});

/** Mark a component as changed since its last review (pending = true) or not. Returns whether the gate changed. */
function setPending(root, gate, comp, pending) {
  const key = componentKey(root, comp);
  if (pending === Boolean(gate.pending[key])) return false;
  if (pending) gate.pending[key] = { ...entryFor(root, comp), since: new Date().toISOString() };
  else delete gate.pending[key];
  return true;
}

/** Dismissed findings remembered for these components, so automatic re-reviews don't report them again. */
function dismissedFor(root, gate, comps) {
  return comps.flatMap((c) => (gate.reviewed[componentKey(root, c)] || {}).dismissed || []);
}

/**
 * Record the result of a review (or a dismiss/restore) in the gate object. Doesn't write it.
 * - components: what the review covered (defaults to the components of deployPaths)
 * - snapshot:   fingerprints taken before the review (see snapshotOf)
 */
function recordReview(root, gate, { deployPaths, components, review, reviewedAt, blockingSeverities, snapshot, dismissed }) {
  const comps = components || deployPaths.map(componentOf);

  // This review is now the truth for every component it covered.
  for (const [key, entry] of Object.entries(gate.blocked)) {
    if (entry.paths.every((p) => deployPaths.some((d) => isInside(path.join(root, p), d)))) delete gate.blocked[key];
  }

  const findings = blockingFindings(review, blockingSeverities)
    .slice()
    .sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
  for (const f of findings) {
    const abs = path.join(root, f.file);
    // If Claude cites a path that doesn't exist, block everything this review covered.
    const targets = fs.existsSync(abs) ? [componentOf(abs)] : comps;
    for (const c of targets) {
      const key = componentKey(root, c);
      const entry = (gate.blocked[key] = gate.blocked[key] || {
        ...entryFor(root, c),
        reviewedAt: reviewedAt.toISOString(),
        findings: []
      });
      entry.findings.push({ severity: f.severity, title: f.title, file: f.file, line: f.line });
    }
  }

  for (const [key, s] of Object.entries(snapshot || {})) {
    gate.reviewed[key] = {
      ...entryFor(root, s.comp),
      hash: s.hash,
      reviewedAt: reviewedAt.toISOString(),
      result: gate.blocked[key] ? "blocked" : "passed",
      dismissed: (dismissed || [])
        .filter((f) => s.comp.paths.some((p) => isInside(path.join(root, f.file), p)))
        .map((f) => ({ file: f.file, line: f.line, category: f.category, title: f.title }))
    };
    // Still pending if the code changed while Claude was reviewing it.
    setPending(root, gate, s.comp, fs.existsSync(s.comp.paths[0]) && componentHash(root, s.comp) !== s.hash);
  }
}

/**
 * Review the given code components that have no up-to-date review, and record the results.
 * Used when a deploy starts (sf CLI gate). Components are batched into as few Claude calls as maxFiles allows.
 * Returns { outdated, tooMany, errors }.
 */
async function reviewOutdated(root, comps, settings, log = () => {}) {
  const gate = readGate(root);
  const outdated = comps.filter((c) => !reviewState(root, gate, c).upToDate);
  if (!outdated.length) return { outdated, tooMany: false, errors: [] };
  if (outdated.length > settings.maxAutoReviewComponents) return { outdated, tooMany: true, errors: [] };

  const rules = loadRules(root, settings);
  const batches = [];
  let current = [];
  let count = 0;
  for (const c of outdated) {
    const n = collectFiles(c.paths, Infinity).files.length;
    if (current.length && count + n > settings.maxFiles) {
      batches.push(current);
      current = [];
      count = 0;
    }
    current.push(c);
    count += n;
  }
  if (current.length) batches.push(current);

  const errors = [];
  for (const batch of batches) {
    const names = batch.map((c) => c.name).join(", ");
    const deployPaths = batch.flatMap((c) => c.paths);
    const { files } = collectFiles(deployPaths, settings.maxFiles);
    const snapshot = snapshotOf(root, batch);
    const dismissed = dismissedFor(root, readGate(root), batch);
    log(`Claude is reviewing ${names}: no review since it last changed. This can take a minute or two...`);
    try {
      const review = await runReview(root, files, rules, "", dismissed, settings);
      const g = readGate(root);
      recordReview(root, g, {
        deployPaths, components: batch, review, reviewedAt: new Date(),
        blockingSeverities: settings.blockingSeverities, snapshot, dismissed
      });
      writeGate(root, g);
      const blocking = blockingFindings(review, settings.blockingSeverities).length;
      log(`Review of ${names} finished: ${review.findings.length} finding(s), ${blocking} blocking deployment.`);
    } catch (err) {
      const msg = String(err && err.message ? err.message : err);
      errors.push(
        `${names}: ${msg === "CLAUDE_NOT_FOUND" ? "Claude Code CLI not found (set reviewDeploy.claudePath in VS Code)" : msg}`
      );
    }
  }
  return { outdated, tooMany: false, errors };
}

module.exports = {
  CancelledError, TEXT_EXTENSIONS, SYSTEM_PROMPT, REVIEW_SCHEMA, SEVERITIES, GATE_FILE, FI_START, FI_END,
  DEFAULT_SETTINGS, CODE_TYPES,
  extractSeverityRules, applySeverityRules, resolveRulesPath, readIfExists, parseSections, mergeRules,
  STANDARD_RULES_FILE, loadRules, severityRulesBlock, describeRules,
  componentOf, collectFiles, claudeExecutable, buildUserMessage, findingKey, runReview, blockingFindings,
  relPath, isInside, normPath,
  saveProjectSettings, loadProjectSettings,
  isCodeComponent, componentKey, codeComponentsIn, packageDirs, allCodeComponents, inPackageDir,
  componentHash, snapshotOf, snapshotPaths, reviewState,
  readGate, writeGate, syncForceIgnore, setPending, dismissedFor, recordReview, reviewOutdated
};
