// Preloaded into every octoops process a test starts. octoops reads the
// public registry itself to see whether a trusted publisher has published,
// which no fake binary can intercept. In tests that read fails.
globalThis.fetch = async (url) => {
  throw new Error('network blocked in tests: ' + url)
}
