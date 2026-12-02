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
   * No retries here: a test that fails has failed. CI retries once only to
   * tell a failure that repeats from one that does not, and fails the job on
   * either, so a flaky test is reported as flaky and never passes as green.
   *
   * One known hazard is the harness's, not the suite's, and only on macOS: a
   * WebKit browser stalls the first navigation of its 80th or so context.
   * `page.goto` never sends its request, so whichever test comes next times
   * out in its `beforeEach`. It reproduces with nothing but fresh contexts
   * opening a static page, and the Linux WebKit that CI runs has not shown it.
   * Each worker keeps one browser and every test opens a context, so it bites
   * once a worker has run about 80 WebKit tests: with the default worker count
   * on a many-core machine none comes close, but `--workers` of a few or fewer
   * on macOS will hit it.
   */
  retries: process.env.CI ? 1 : 0,
  failOnFlakyTests: !!process.env.CI,
  // In CI: annotations on the pull request, the log as it goes, and an HTML
  // report plus a trace of every failed attempt for the job to keep.
  reporter: process.env.CI ? [["github"], ["list"], ["html", { open: "never" }]] : "list",
  // Builds the fixture's own copy of the measurement module, which the package
  // does not export (see test-e2e/tsup.optical.config.ts).
  globalSetup: "./test-e2e/global-setup.mjs",
  use: {
    baseURL: `http://localhost:${port}`,
    trace: process.env.CI ? "retain-on-failure" : "off",
  },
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
      // Recording a trace costs the very time these tests measure.
      use: { browserName, trace: "off" },
      grep: TIMING,
      fullyParallel: false,
      workers: 1,
    },
  ]),
});
