/**
 * Fails the npm lifecycle hooks that would otherwise let a release bypass
 * tools/release.mjs.
 *
 * `preversion`: a bare `npm version` would commit and tag without promoting
 * CHANGELOG.md or refreshing the README CDN pin and SRI. tools/release.mjs
 * runs `npm version --ignore-scripts`, so this hook never fires there.
 *
 * `prepublishOnly`: npm runs it only when publishing a folder. The Release
 * workflow publishes the validated tarball, and npm runs no lifecycle scripts
 * for a tarball, so this hook never fires there either.
 */
/** @type {Record<string, string>} */
const MESSAGES = {
  version:
    "`npm version` would commit and tag without promoting CHANGELOG.md or " +
    "updating the README CDN pin.",
  publish:
    "justif is published by the Release workflow from a pushed version tag, " +
    "never from a local folder.",
};

const message = MESSAGES[process.argv[2] ?? ""];
if (message === undefined) {
  console.error("Usage: node tools/refuse-manual-release.mjs version|publish");
} else {
  console.error(
    `${message}\nRun \`npm run release -- patch|minor|major\` instead (see RELEASING.md).`,
  );
}
process.exitCode = 1;
