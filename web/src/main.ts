import './styles.css';
import { detectCapabilities } from './capabilities';
import { startApp } from './ui/app';

const root = document.getElementById('app');
if (root) {
  const caps = detectCapabilities();
  const app = startApp(root, caps);

  // Test-only hook: lets browser tests hand an OPFS directory to the app
  // (the native folder picker cannot be automated). `__TEST_HOOKS__` is a
  // build-time constant, false in production builds, so this block and the
  // hook are removed from them entirely.
  if (__TEST_HOOKS__) {
    (window as unknown as Record<string, unknown>).__pixelparetoTest = {
      openDirectory: (handle: unknown, options?: { useMove?: boolean }) =>
        app.openDirectoryHandle(handle as Parameters<typeof app.openDirectoryHandle>[0], options),
      controller: app.controller,
      getSettings: app.getSettings,
      getPrefs: app.getPrefs,
      setSweetSpotRandom: app.setSweetSpotRandom,
    };
  }
}
