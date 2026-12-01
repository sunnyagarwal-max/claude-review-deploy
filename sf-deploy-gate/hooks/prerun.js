// sf CLI `prerun` hook for Claude Review & Deploy.
//
// Before `sf project deploy start` / `validate` runs:
// 1. Apex/LWC/Aura/Visualforce components in the deploy that have no up-to-date Claude review
//    (never reviewed, or changed since their last review) are reviewed now, with the same rules and
//    settings as the VS Code extension (it saves them in ~/.review-deploy/settings.json).
// 2. If the deployment targets a component with blocking findings (critical/high/medium by default),
//    the command is stopped with a list of what has to be fixed.
//
// Blocked components are also listed in .forceignore, so a deploy of the whole project simply
// leaves them out. In that case this hook only prints a warning.

const fs = require("fs");
const path = require("path");

const GATED_COMMANDS = new Set([
  "project:deploy:start",
  "project:deploy:validate",
  "force:source:deploy",
  "force:source:push"
]);
const GATE_FILE = path.join(".review-deploy", "deploy-gate.json");

const FLAGS = {
  sourceDir: ["--source-dir", "-d", "--sourcepath", "-p"],
  metadata: ["--metadata", "-m"],
  manifest: ["--manifest", "-x"]
};

/** The review engine: copied next to this plugin on install, or the extension's own copy when linked from there. */
function loadCore() {
  for (const p of [path.join(__dirname, "..", "review-core.js"), path.join(__dirname, "..", "..", "review-core.js")]) {
    if (fs.existsSync(p)) return require(p);
  }
  return null;
}

function findProjectRoot(start) {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, "sfdx-project.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Collect the values of the scoping flags. Handles `--flag a b`, `--flag=a` and comma lists. */
function parseScope(argv) {
  const scope = { sourceDir: [], metadata: [], manifest: [] };
  let current = null;
  for (const token of argv) {
    if (token.startsWith("-")) {
      const [name, inline] = token.split(/=(.*)/s);
      current = Object.keys(FLAGS).find((k) => FLAGS[k].includes(name)) || null;
      if (current && inline !== undefined) {
        scope[current].push(...inline.split(",").filter(Boolean));
        current = null;
      }
    } else if (current) {
      scope[current].push(...token.split(",").filter(Boolean));
    }
  }
  return scope;
}

const norm = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
function isInside(child, parent) {
  const rel = path.relative(norm(parent), norm(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** "Type", "Type:Name" or "Type:*" against a component or gate entry. */
function metadataMatches(token, entry) {
  const [type, name] = token.split(":");
  const typeOk = !type || type === "*" || !entry.type || type.toLowerCase() === entry.type.toLowerCase();
  if (!name || name === "*") return Boolean(entry.type) && typeOk;
  return typeOk && name.toLowerCase() === String(entry.name).toLowerCase();
}

function manifestTokens(file) {
  const xml = fs.readFileSync(file, "utf8");
  const tokens = [];
  for (const block of xml.match(/<types>[\s\S]*?<\/types>/g) || []) {
    const type = (block.match(/<name>\s*([^<]+?)\s*<\/name>/) || [])[1] || "";
    for (const m of block.matchAll(/<members>\s*([^<]+?)\s*<\/members>/g)) tokens.push(`${type}:${m[1]}`);
  }
  return tokens;
}

function readGate(root) {
  try {
    const gate = JSON.parse(fs.readFileSync(path.join(root, GATE_FILE), "utf8"));
    return gate && typeof gate === "object" ? gate : {};
  } catch {
    return undefined;
  }
}

/** Blocked components, plus components still waiting for a review (pending). */
function gateEntries(gate) {
  const blocked = (gate && gate.blocked) || {};
  const pending = (gate && gate.pending) || {};
  const out = Object.values(blocked);
  for (const [key, e] of Object.entries(pending)) if (!blocked[key]) out.push({ ...e, pending: true, findings: [] });
  return out;
}

function describe(entries) {
  const lines = [];
  for (const e of entries) {
    if (e.pending) {
      lines.push(`  • ${e.name} (${e.paths[0]}): ${e.neverReviewed ? "never reviewed by Claude" : "not reviewed since it last changed"}`);
      continue;
    }
    const counts = {};
    e.findings.forEach((f) => (counts[f.severity] = (counts[f.severity] || 0) + 1));
    const summary = Object.entries(counts).map(([s, n]) => `${n} ${s}`).join(", ");
    lines.push(`  • ${e.name} (${e.paths[0]}): ${summary}`);
    for (const f of e.findings) {
      lines.push(`      - [${f.severity.toUpperCase()}] ${f.title}  (${f.file}${f.line > 0 ? `:${f.line}` : ""})`);
    }
  }
  return lines.join("\n");
}

/** The code components this deploy includes (all of them for an unscoped deploy). */
function componentsInScope(core, root, scope, tokens) {
  const scoped = scope.sourceDir.length || tokens.length;
  if (!scoped) return core.allCodeComponents(root);
  const out = new Map();
  for (const dir of scope.sourceDir) {
    for (const c of core.codeComponentsIn(path.resolve(dir))) out.set(norm(c.paths[0]), c);
  }
  if (tokens.length) {
    for (const c of core.allCodeComponents(root)) {
      if (tokens.some((t) => metadataMatches(t, c))) out.set(norm(c.paths[0]), c);
    }
  }
  return [...out.values()];
}

module.exports = async function reviewDeployGate(opts) {
  const id = opts && opts.Command && opts.Command.id;
  if (!GATED_COMMANDS.has(id)) return;

  const root = findProjectRoot(process.cwd());
  if (!root) return;

  const scope = parseScope(opts.argv || []);
  const tokens = [...scope.metadata];
  for (const m of scope.manifest) {
    try {
      tokens.push(...manifestTokens(path.resolve(m)));
    } catch {
      /* unreadable manifest: sf itself will report it */
    }
  }
  const scoped = scope.sourceDir.length || scope.metadata.length || scope.manifest.length;

  // 1. Review code that has no up-to-date review.
  const core = loadCore();
  const settings = core && core.loadProjectSettings(root);
  if (core && settings.requireReview) {
    const comps = componentsInScope(core, root, scope, tokens);
    const result = await core.reviewOutdated(root, comps, settings, (msg) => this.log(`Claude Review & Deploy: ${msg}`));
    if (result.tooMany) {
      const names = result.outdated.slice(0, 15).map((c) => `  • ${c.name} (${c.type})`).join("\n");
      const more = result.outdated.length > 15 ? `\n  … and ${result.outdated.length - 15} more` : "";
      this.error(
        [
          "Deployment blocked by Claude Review & Deploy.",
          "",
          `${result.outdated.length} components in this deploy have no up-to-date Claude review (never reviewed, or changed since):`,
          names + more,
          "",
          `That's more than the ${settings.maxAutoReviewComponents} reviewed automatically on deploy (reviewDeploy.maxAutoReviewComponents).`,
          "Deploy fewer components at a time (--source-dir / --metadata), or review them in VS Code with Review & Deploy.",
          "Starting to use the gate on existing code? Run \"Review & Deploy: Mark Current Code as Reviewed\" in VS Code once."
        ].join("\n"),
        { exit: 1 }
      );
    }
    if (result.errors.length) {
      this.error(
        [
          "Deployment blocked by Claude Review & Deploy: these components need a review before they can be deployed, and it failed:",
          ...result.errors.map((e) => `  • ${e}`),
          "",
          "Check that Claude Code is installed and signed in (run `claude` once), then deploy again."
        ].join("\n"),
        { exit: 1 }
      );
    }
  }

  // 2. Stop the deploy if it includes held-back components.
  const gate = readGate(root);
  if (gate === undefined && fs.existsSync(path.join(root, GATE_FILE))) {
    return this.warn(`Claude Review & Deploy: could not read ${GATE_FILE}; deploy gate skipped.`);
  }
  const entries = gateEntries(gate);
  if (!entries.length) return;

  if (!scoped) {
    return this.warn(
      `Claude Review & Deploy: these components are held back until their review findings are fixed. They are excluded by .forceignore and will NOT be deployed:\n${describe(entries)}`
    );
  }

  const hit = entries.filter(
    (e) =>
      scope.sourceDir.some((dir) =>
        e.paths.some((p) => {
          const abs = path.join(root, p);
          return isInside(abs, dir) || isInside(dir, abs);
        })
      ) || tokens.some((t) => metadataMatches(t, e))
  );
  if (!hit.length) return;

  this.error(
    [
      "Deployment blocked by Claude Review & Deploy.",
      "",
      "These components can't be deployed until their Claude review findings are fixed:",
      describe(hit),
      "",
      "Fix them and deploy again (changed code is reviewed again automatically), or click Re-review in VS Code",
      "and dismiss findings that don't apply. Only low findings can be deployed."
    ].join("\n"),
    { exit: 1 }
  );
};
