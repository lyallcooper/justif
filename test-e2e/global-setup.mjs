import { spawnSync } from "node:child_process";

/**
 * Builds the fixture's private copy of the measurement module (see
 * tsup.optical.config.ts). Runs from the Playwright config rather than from an
 * npm script so that a bare `npx playwright test` gets it too, and it is cheap
 * enough to redo every run: one tiny entry, no type emit.
 *
 * Plain JS, like the scripts in tools/, and typechecked with them by
 * tsconfig.tools.json, which has Node's types; tsconfig.json, which checks
 * the TypeScript under test-e2e, deliberately does not.
 */
export default function globalSetup() {
  const result = spawnSync(
    "npx",
    ["tsup", "--config", "test-e2e/tsup.optical.config.ts"],
    { stdio: "inherit", shell: process.platform === "win32" },
  );
  if (result.status !== 0) {
    throw new Error(
      `Building the e2e measurement bundle failed with exit code ${result.status}`,
    );
  }
}
