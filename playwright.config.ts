import { defineConfig } from "@playwright/test";

/**
 * The port the fixture server listens on. Overridable so that several
 * checkouts can run the suite at once: with `reuseExistingServer`, two runs on
 * one port would have the second silently test the first checkout's build.
 */
const port = Number(process.env.JUSTIF_E2E_PORT ?? 5199);

/**
 * Tests whose verdict depends on how much of the machine the browser gets:
 * wall-clock and per-frame budgets, idle windows, soak runs. They carry this
 * tag where they are declared, and run in projects of their own (below).
 */
const TIMING = /@timing/;

const browsers = ["chromium", "firefox", "webkit"] as const;

export default defineConfig({
  testDir: "test-e2e",
  timeout: 30_000,
  // Every test opens its own page in a fresh context and no spec shares state
  // between its tests, so the tests of one file spread across workers instead
  // of queueing behind each other in one.
  fullyParallel: true,
  /**
   * One retry, so that a known non-product failure stops reading as a
   * regression. Playwright still reports a test that needed its retry as
   * "flaky", so it is not silenced, and a real failure fails twice.
   *
   * WebKit loses a navigation roughly once per hundred tests: `page.goto` of
   * the fixture never reaches `load`, and the test that was merely next in
   * line times out in its `beforeEach`. It settles on the same name most runs
   * under these defaults, but it has landed elsewhere under `--workers=1` and
   * at earlier commits, so the name is a symptom and not the cause. It is not
   * the web server starving: that is threaded, and it serves every other
   * request in the same run.
   */
  retries: 1,
  // Builds the fixture's own copy of the measurement module, which the package
  // does not export (see test-e2e/tsup.optical.config.ts).
  globalSetup: "./test-e2e/global-setup.mjs",
  use: { baseURL: `http://localhost:${port}` },
  webServer: {
    command: `python3 -m http.server ${port} --bind 127.0.0.1`,
    port,
    reuseExistingServer: true,
  },
  /**
   * Two projects per browser. `<browser>` runs everything but the timing tests,
   * fully parallel. `<browser>-timing` is its teardown project, and Playwright
   * starts teardowns only after every other project in the run has finished,
   * whatever the outcome; it then runs its tests one at a time. So the budgets
   * are measured with no other test competing for the machine, and
   * `--project=webkit` brings `webkit-timing` along after it.
   *
   * A run over several browsers runs their timing projects side by side, one
   * worker each. CI runs one browser per job, where each timing test has the
   * machine to itself.
   */
  projects: browsers.flatMap((browserName) => [
    {
      name: browserName,
      use: { browserName },
      grepInvert: TIMING,
      teardown: `${browserName}-timing`,
    },
    {
      name: `${browserName}-timing`,
      use: { browserName },
      grep: TIMING,
      fullyParallel: false,
      workers: 1,
    },
  ]),
});
