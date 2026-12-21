// Agent hand-off reports: one self-contained HTML file per report, written to
// <REPORT_DIR>/<YYYYMMDD>-<slug>.html (default /mnt/data/reports). Box previews them
// in a sandboxed iframe, so a report is a document, never code running in Box.
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

export const DEFAULT_REPORT_DIR = '/mnt/data/reports';
export const REPORT_NAME_RE = /^\d{8}-[a-z0-9][a-z0-9-]{0,79}\.html$/;
export const REPORT_MAX_BYTES = 10 * 1024 * 1024;
// `sandbox` without allow-scripts or allow-same-origin gives the document an opaque
// origin with scripts off, even when opened directly in its own tab.
export const REPORT_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'private, no-cache',
};

// The real path of a servable report, or null. Only regular, non-symlinked files
// named by the convention directly inside the report directory qualify.
export function reportFile(raw, reportDir = DEFAULT_REPORT_DIR) {
  if (typeof raw !== 'string' || !raw.startsWith('/')) return null;
  const path = resolve(raw);
  if (dirname(path) !== resolve(reportDir) || !REPORT_NAME_RE.test(basename(path))) return null;
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.size > REPORT_MAX_BYTES) return null;
    if (realpathSync(path) !== resolve(realpathSync(reportDir), basename(path))) return null;
    return path;
  } catch {
    return null;
  }
}
