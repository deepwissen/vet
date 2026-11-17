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

function mark(s: Severity): string {
  return s === "error" ? "✗" : s === "warning" ? "⚠" : "ℹ";
}

function renderHarden(
  scanned: string[],
  risks: VetFinding[],
  recs: ConfigRecommendation[]
): string {
  const L: string[] = [];
  L.push("vet harden — agent configuration security posture");
  L.push(`scanned: ${scanned.join(" · ")}`);

  L.push("");
  if (risks.length === 0) {
    L.push("RISKS (0)  — no risky settings detected");
  } else {
    L.push(`RISKS (${risks.length})`);
    for (const r of risks) {
      L.push(`  ${mark(r.severity)} ${r.message}  (${r.file}${r.line ? `:${r.line}` : ""})`);
      if (r.suggestion) L.push(`    → ${r.suggestion}`);
    }
  }

  L.push("");
  if (recs.length === 0) {
    L.push("RECOMMENDED HARDENING (0)");
  } else {
    L.push(`RECOMMENDED HARDENING (${recs.length})`);
    for (const rec of recs) {
      L.push(`  + ${rec.title}  (${rec.filePath})`);
      L.push(`      ${rec.setting}`);
      L.push(`      why: ${rec.rationale}`);
    }
  }

  L.push("");
  const posture =
    risks.length === 0 && recs.length === 0
      ? "no known gaps"
      : `${risks.length} risk(s), ${recs.length} recommendation(s)`;
  L.push(`POSTURE: ${posture}`);
  L.push(
    "(An opinionated security baseline. Clean ≠ secure — it means no *known* gaps. Nothing was modified.)"
  );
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
    out(
      JSON.stringify(
        { scanned: files.map((f) => f.path), risks, recommendations: recs },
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
