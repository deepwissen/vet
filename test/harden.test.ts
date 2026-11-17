import { describe, it, expect } from "vitest";
import { auditConfigPosture, runHarden } from "../src/harden.js";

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
