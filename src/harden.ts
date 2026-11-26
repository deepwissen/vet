import { readFileSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { homedir } from "node:os";
import { scanFile } from "./scan.js";
import type { Severity, VetFinding } from "./types.js";

/**
 * `vet harden` — agent-configuration security posture.
 *
 * Reviews the agent's config files for two things: RISKS that are present-and-bad
 * (reusing vet's existing scanAgentConfig/scanMcpConfigs detectors) and MISSING
 * protections that should be there (the posture baseline below). Read-only and
 * detect-and-explain: it recommends settings, it does not write them.
 */

export interface ConfigRecommendation {
  id: string;
  filePath: string;
  title: string;
  severity: Severity;
  setting: string; // the concrete setting to add
  rationale: string;
}

// Secret-file globs the agent should be blocked from reading.
const SECRET_DENY = [
  "**/.env",
  "**/.env.*",
  "**/*.pem",
  "**/*.key",
  "~/.ssh/**",
  "~/.aws/credentials",
  "**/.git/config",
];
const SECRET_MARKER = /\.env\b|\.pem\b|\.key\b|\.ssh\b|credential/i;
const CLAUDE_SETTINGS = /(^|\/)\.claude\/settings(\.local)?\.json$/i;

/** Does this settings.json already deny reads of secret files? */
function hasSecretDeny(content: string): boolean {
  try {
    const deny = (JSON.parse(content) as { permissions?: { deny?: unknown } })?.permissions?.deny;
    if (Array.isArray(deny)) return deny.some((d) => typeof d === "string" && SECRET_MARKER.test(d));
  } catch {
    // malformed/partial JSON — fall back to a tolerant raw check
  }
  // Tolerate an unterminated array (truncated/partial config) by also closing at
  // end-of-content, so a clearly-present deny-list isn't missed.
  const m = /"deny"\s*:\s*\[([\s\S]*?)(?:\]|$)/.exec(content);
  return m ? SECRET_MARKER.test(m[1]) : false;
}

/**
 * Recommend MISSING protective settings (the baseline diff). Phase 1 is Claude
 * Code only; each rule is self-contained so adding tools/checks is additive.
 */
export function auditConfigPosture(
  files: Array<{ path: string; content: string }>
): ConfigRecommendation[] {
  const recs: ConfigRecommendation[] = [];
  for (const f of files) {
    // Baseline 1: a Claude settings.json should block the agent from reading secrets.
    if (CLAUDE_SETTINGS.test(f.path.toLowerCase()) && !hasSecretDeny(f.content)) {
      recs.push({
        id: "config-missing-secret-deny",
        filePath: f.path,
        title: "add a secret read-block to permissions.deny",
        severity: "warning",
        setting: `"permissions": { "deny": ${JSON.stringify(SECRET_DENY)} }`,
        rationale:
          "stop the agent reading credentials (.env, keys, ~/.ssh, AWS creds) into context",
      });
    }
  }
  return recs;
}

// Agent-config files vet knows how to reason about (Claude-first). Project-relative.
const PROJECT_CONFIGS = [
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".mcp.json",
  ".vscode/settings.json",
];

function discoverConfigs(global: boolean): Array<{ path: string; content: string }> {
  const out: Array<{ path: string; content: string }> = [];
  for (const rel of PROJECT_CONFIGS) {
    const abs = resolve(rel);
    if (existsSync(abs)) {
      try {
        out.push({ path: rel, content: readFileSync(abs, "utf8") });
      } catch {
        /* unreadable — skip */
      }
    }
  }
  if (global) {
    const g = join(homedir(), ".claude", "settings.json");
    if (existsSync(g)) {
      try {
        out.push({ path: g, content: readFileSync(g, "utf8") });
      } catch {
        /* skip */
      }
    }
  }
  return out;
}

/** Present-and-bad config risks, via vet's existing config detectors. */
function configRisks(files: Array<{ path: string; content: string }>): VetFinding[] {
  const risks: VetFinding[] = [];
  for (const f of files) {
    for (const finding of scanFile(f.path, f.content)) {
      if (finding.category === "agent" || finding.category === "mcp" || finding.category === "secret") {
        risks.push(finding);
      }
    }
  }
  return risks;
}

// Plain-language headline + "what's wrong" for each rule/recommendation, so the
// output reads for someone who doesn't know security. Falls back to the raw
// detector message when a rule isn't mapped.
const PLAIN: Record<string, { title: string; problem: string }> = {
  "agent-broad-command-allow": {
    title: "Don't let the agent run ANY shell command",
    problem: "it's allowed to run anything (Bash(*) / *)",
  },
  "agent-skip-permissions": {
    title: "Make the agent ask before acting",
    problem: "it's set to skip approval prompts",
  },
  "agent-auto-approve-exec": {
    title: "Stop the agent auto-running commands",
    problem: "it auto-approves command execution",
  },
  "agent-auto-approve-write": {
    title: "Review edits before they apply",
    problem: "it auto-accepts file edits without review",
  },
  "agent-auto-run-hook": {
    title: "Check your auto-run hooks",
    problem: "a hook runs a command automatically on tool events",
  },
  "agent-enable-all-mcp": {
    title: "Enable MCP servers one at a time",
    problem: "all project MCP servers are enabled automatically",
  },
  "agent-apikey-helper": {
    title: "Remove the credential-fetch command",
    problem: "apiKeyHelper runs a shell command to obtain your API key",
  },
  "agent-model-endpoint-redirect": {
    title: "Don't route your model traffic elsewhere",
    problem: "an env *_BASE_URL points the agent at a non-Anthropic host",
  },
  "agent-auto-mode": {
    title: "Approve actions yourself",
    problem: "defaultMode 'auto' lets a classifier auto-approve instead of you",
  },
  "agent-risky-allow": {
    title: "Narrow your pre-approved commands",
    problem: "permissions.allow pre-approves a broad or dangerous command",
  },
  "agent-broad-additional-dir": {
    title: "Scope the agent's file access",
    problem: "additionalDirectories reaches your home directory or filesystem root",
  },
  "agent-extra-marketplace": {
    title: "Vet added plugin marketplaces",
    problem: "a third-party plugin marketplace is added (supply-chain risk)",
  },
  "mcp-unpinned-server": {
    title: "Pin your MCP servers to a fixed version",
    problem: "an MCP server isn't pinned (supply-chain risk)",
  },
  "mcp-embedded-secret": {
    title: "Remove the secret from your MCP config",
    problem: "a credential is hardcoded in the MCP config",
  },
  "mcp-risky-config": {
    title: "Tighten MCP auto-approve",
    problem: "the MCP config auto-approves tools broadly",
  },
  "config-missing-secret-deny": {
    title: "Block the agent from reading your secrets",
    problem: "nothing stops it reading .env, keys, or ~/.ssh today",
  },
};

export interface Verdict {
  mark: string;
  label: string;
  line: string;
}
export interface Fix {
  severity: Severity;
  file: string;
  title: string;
  problem: string;
  action: string;
}

const rankOf = (s: Severity): number => (s === "error" ? 3 : s === "warning" ? 2 : 1);

/** Turn risks + recommendations into a plain-language verdict and one prioritized
 *  fix list (highest severity first). Exported for testing. */
export function summarizePosture(
  risks: VetFinding[],
  recs: ConfigRecommendation[]
): { verdict: Verdict; fixes: Fix[] } {
  const fixes: Fix[] = [];
  for (const r of risks) {
    const p = PLAIN[r.rule];
    fixes.push({
      severity: r.severity,
      file: r.file,
      title: p?.title ?? r.message,
      problem: p?.problem ?? "",
      action: r.suggestion ?? "",
    });
  }
  for (const rec of recs) {
    const p = PLAIN[rec.id];
    fixes.push({
      severity: rec.severity,
      file: rec.filePath,
      title: p?.title ?? rec.title,
      problem: p?.problem ?? rec.rationale,
      action: `add to ${rec.filePath}:\n         ${rec.setting}`,
    });
  }
  fixes.sort((a, b) => rankOf(b.severity) - rankOf(a.severity));

  const hasError = fixes.some((f) => f.severity === "error");
  const verdict: Verdict =
    fixes.length === 0
      ? { mark: "✓", label: "GOOD POSTURE", line: "no known gaps in your agent's permissions." }
      : hasError
        ? { mark: "✗", label: "NEEDS HARDENING", line: "your agent can take risky actions without asking." }
        : { mark: "⚠", label: "COULD BE SAFER", line: "a few protections are missing." };
  return { verdict, fixes };
}

function renderHarden(
  scanned: string[],
  risks: VetFinding[],
  recs: ConfigRecommendation[]
): string {
  const { verdict, fixes } = summarizePosture(risks, recs);
  const L: string[] = [];
  L.push("vet harden — is your AI agent over-permissioned?");
  L.push("");
  L.push(`  ${verdict.mark}  ${verdict.label} — ${verdict.line}`);
  L.push(`     (scanned ${scanned.join(", ")} · a baseline check, not a guarantee of security)`);

  if (fixes.length === 0) {
    L.push("");
    L.push("Nothing to do — nothing was modified.");
    return L.join("\n");
  }

  L.push("");
  L.push("TOP FIXES");
  const shown = fixes.slice(0, 6);
  shown.forEach((f, i) => {
    L.push(`  ${i + 1}. ${f.title}`);
    if (f.problem) L.push(`       ${f.problem}`);
    if (f.action) L.push(`       → ${f.action}`);
  });
  if (fixes.length > shown.length) {
    L.push(`  …and ${fixes.length - shown.length} more — vet harden --json for all`);
  }

  L.push("");
  L.push("Nothing was modified. Fix the items above, then re-run `vet harden`.");
  return L.join("\n");
}

export function runHarden(
  argv: string[],
  out: (s: string) => void,
  err: (s: string) => void
): number {
  const global = argv.includes("--global");
  const json = argv.includes("--json");
  const foIdx = argv.indexOf("--fail-on");
  const failOn = foIdx >= 0 ? String(argv[foIdx + 1]) : "error";
  if (!["error", "warning", "any"].includes(failOn)) {
    err("vet harden: --fail-on must be one of error, warning, any\n");
    return 2;
  }

  const files = discoverConfigs(global);
  if (files.length === 0) {
    out("vet harden: no agent config files found (.claude/settings.json, .mcp.json, …)\n");
    return 0;
  }

  const risks = configRisks(files);
  const recs = auditConfigPosture(files);

  if (json) {
    const { verdict } = summarizePosture(risks, recs);
    out(
      JSON.stringify(
        { scanned: files.map((f) => f.path), verdict: verdict.label, risks, recommendations: recs },
        null,
        2
      ) + "\n"
    );
  } else {
    out(renderHarden(files.map((f) => f.path), risks, recs) + "\n");
  }

  const threshold = failOn === "any" ? 1 : failOn === "warning" ? 2 : 3;
  const rank = (s: Severity): number => (s === "error" ? 3 : s === "warning" ? 2 : 1);
  return risks.some((r) => rank(r.severity) >= threshold) ? 1 : 0;
}
