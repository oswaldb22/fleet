import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FleetError } from "../src/errors";
import { isProviderName, PROVIDER_NAMES, providerFor } from "../src/providers";

describe("the provider registry", () => {
  test("aws and azure are the providers with a lifecycle", () => {
    expect(PROVIDER_NAMES).toEqual(["aws", "azure"]);
    expect(providerFor("azure").name).toBe("azure");
    expect(providerFor("aws").name).toBe("aws");
  });

  test("ssh and unknown names are not providers", () => {
    expect(isProviderName("ssh")).toBe(false);
    expect(isProviderName("toString")).toBe(false);
    try {
      providerFor("gcp");
      throw new Error("providerFor accepted gcp");
    } catch (error) {
      expect(error).toBeInstanceOf(FleetError);
      expect((error as FleetError).code).toBe("unknown_provider");
    }
  });
});

describe("the provider seam", () => {
  // The guided preset and the init profile pick are still AWS forms; see docs/architecture.md.
  const allowed = new Set(["presets.ts", "setup.ts"]);
  const adapters = /from "\.\.\/providers\/(aws|ec2|lookups|azure)"/;

  test("operations and commands reach a cloud only through the interface", () => {
    for (const dir of ["ops", "cli", "sessions", "state"]) {
      const root = join(import.meta.dir, "..", "src", dir);
      for (const file of readdirSync(root).filter((f) => f.endsWith(".ts"))) {
        if (allowed.has(file)) continue;
        const source = readFileSync(join(root, file), "utf8");
        expect({ file: `${dir}/${file}`, importsAnAdapter: adapters.test(source) }).toEqual({
          file: `${dir}/${file}`,
          importsAnAdapter: false,
        });
      }
    }
  });
});
