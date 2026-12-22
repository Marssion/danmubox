/**
 * Runtime environment detection for DanmuBox.
 * Distinguishes between:
 *  - Full-stack / Desktop Electron / Local Server mode (has Express `/api/*` backend proxy & embedded danmu_api)
 *  - Standalone Offline HTML / Static Host mode (opened via `file://` or built by `build-offline-html.mjs` with no backend)
 */

let detectedNoBackend = false;

export function isOfflineHtmlRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const win = window as Window & { __DANMUBOX_OFFLINE_HTML__?: boolean };
  return (
    detectedNoBackend ||
    Boolean(win.__DANMUBOX_OFFLINE_HTML__) ||
    window.location.protocol === 'file:'
  );
}

export function markNoBackendRuntime(): void {
  detectedNoBackend = true;
}

export function isLocalLoopbackUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr.trim());
    return (
      u.hostname === '127.0.0.1' ||
      u.hostname === 'localhost' ||
      u.hostname === '::1' ||
      u.hostname === '0.0.0.0'
    );
  } catch {
    return /127\.0\.0\.1|localhost/i.test(urlStr);
  }
}
