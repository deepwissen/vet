import { describe, it, expect } from "vitest";
import {
  minVersionFromRange,
  extractCoreValueImports,
  missingImports,
} from "../scripts/check-engine-floor.mjs";

describe("minVersionFromRange", () => {
  it("takes the first x.y.z from common range forms", () => {
    expect(minVersionFromRange("^0.1.30")).toBe("0.1.30");
    expect(minVersionFromRange("~1.2.3")).toBe("1.2.3");
    expect(minVersionFromRange(">=0.1.5")).toBe("0.1.5");
    expect(minVersionFromRange("0.1.5")).toBe("0.1.5");
    expect(minVersionFromRange("^0.1.30-beta.1")).toBe("0.1.30");
  });
  it("throws on a range with no concrete version", () => {
    expect(() => minVersionFromRange("*")).toThrow();
  });
});

describe("extractCoreValueImports", () => {
  it("returns only value specifiers from a mixed multiline import", () => {
    const src = `import {
      scanSecrets,
      scanSkillScope,
      type ContextSnapshot,
      type FileInfo,
    } from "@deepwissen/preflight-core";`;
    expect(extractCoreValueImports(src).sort()).toEqual(["scanSecrets", "scanSkillScope"]);
  });
  it("ignores a type-only import statement entirely", () => {
    const src = `import type { ContextSnapshot } from "@deepwissen/preflight-core";`;
    expect(extractCoreValueImports(src)).toEqual([]);
  });
  it("uses the imported name, not the alias", () => {
    const src = `import { auditIgnoreCoverage as audit } from "@deepwissen/preflight-core";`;
    expect(extractCoreValueImports(src)).toEqual(["auditIgnoreCoverage"]);
  });
  it("ignores imports from other packages", () => {
    const src = `import { readFileSync } from "node:fs";\nimport { x } from "other";`;
    expect(extractCoreValueImports(src)).toEqual([]);
  });
});

describe("missingImports", () => {
  it("lists imports absent from the engine's exports (the floor-too-low case)", () => {
    const imports = ["scanSecrets", "scanSkillScope", "auditIgnoreCoverage"];
    const oldExports = ["scanSecrets", "detectTraps"]; // an older engine
    expect(missingImports(imports, oldExports)).toEqual(["scanSkillScope", "auditIgnoreCoverage"]);
  });
  it("returns [] when every import is exported", () => {
    expect(missingImports(["a", "b"], ["a", "b", "c"])).toEqual([]);
  });
});
