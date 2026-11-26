import { describe, it, expect } from "vitest";
import { auditConfigPosture, runHarden, summarizePosture } from "../src/harden.js";
import type { VetFinding } from "../src/types.js";

const risk = (rule: string, severity: VetFinding["severity"]): VetFinding => ({
  file: ".claude/settings.json",
  rule,
  severity,
  category: "agent",
  message: `raw: ${rule}`,
  suggestion: "do the thing",
});

describe("auditConfigPosture", () => {
  it("recommends a secret deny-list when a Claude settings.json lacks one", () => {
    const recs = auditConfigPosture([
      { path: ".claude/settings.json", content: `{ "permissions": { "allow": ["Read(*)"] } }` },
    ]);
    expect(recs).toHaveLength(1);
    expect(recs[0].id).toBe("config-missing-secret-deny");
    expect(recs[0].setting).toContain(".env");
  });

  it("does NOT recommend when a deny-list already blocks secrets", () => {
    const recs = auditConfigPosture([
      {
        path: ".claude/settings.json",
        content: `{ "permissions": { "deny": ["**/.env", "~/.ssh/**"] } }`,
      },
    ]);
    expect(recs).toHaveLength(0);
  });

  it("tolerates malformed JSON (raw fallback) and ignores non-Claude files", () => {
    // partial/malformed JSON that still mentions a secret deny → treated as covered
    expect(
      auditConfigPosture([{ path: ".claude/settings.json", content: `{ "deny": ["**/*.pem"` }])
    ).toHaveLength(0);
    // a non-Claude config is out of scope for this baseline
    expect(
      auditConfigPosture([{ path: ".mcp.json", content: `{ "mcpServers": {} }` }])
    ).toHaveLength(0);
  });
});

describe("summarizePosture — plain verdict + prioritized fixes", () => {
  it("says NEEDS HARDENING with an error risk, GOOD when empty", () => {
    expect(summarizePosture([risk("agent-broad-command-allow", "error")], []).verdict.label).toBe(
      "NEEDS HARDENING"
    );
    expect(summarizePosture([], []).verdict.label).toBe("GOOD POSTURE");
  });

  it("says COULD BE SAFER when only warnings/recommendations", () => {
    const recs = auditConfigPosture([{ path: ".claude/settings.json", content: "{}" }]);
    expect(summarizePosture([], recs).verdict.label).toBe("COULD BE SAFER");
  });

  it("uses plain-language titles and orders errors before warnings", () => {
    const { fixes } = summarizePosture(
      [risk("agent-skip-permissions", "warning"), risk("agent-broad-command-allow", "error")],
      auditConfigPosture([{ path: ".claude/settings.json", content: "{}" }])
    );
    expect(fixes[0].severity).toBe("error"); // highest severity first
    expect(fixes[0].title).toBe("Don't let the agent run ANY shell command"); // plain, not raw
    expect(fixes.some((f) => f.title === "Block the agent from reading your secrets")).toBe(true);
  });

  it("gives friendly titles to the 0.1.31 config-risk rules inherited from the engine", () => {
    const rules = [
      "agent-apikey-helper",
      "agent-model-endpoint-redirect",
      "agent-auto-mode",
      "agent-risky-allow",
      "agent-broad-additional-dir",
      "agent-extra-marketplace",
    ];
    const { fixes } = summarizePosture(
      rules.map((r) => risk(r, "warning")),
      []
    );
    // every inherited rule gets a plain title, not the raw "raw: <rule>" fallback
    expect(fixes.every((f) => f.title && !f.title.startsWith("raw:"))).toBe(true);
    expect(fixes.some((f) => f.title === "Remove the credential-fetch command")).toBe(true);
  });
});

describe("runHarden (end-to-end via out/err capture)", () => {
  function capture(argv: string[]): { out: string; err: string; code: number } {
    let out = "";
    let err = "";
    const code = runHarden(argv, (s) => (out += s), (s) => (err += s));
    return { out, err, code };
  }

  it("validates --fail-on", () => {
    const r = capture(["--fail-on", "bogus"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("--fail-on");
  });

  it("reports cleanly when no config files exist (run from a dir without them)", () => {
    // In the vet repo root there is no .claude/settings.json, so discovery is empty.
    const r = capture([]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("no agent config files found");
  });
});
