// Versions of rapidraw-web: tags rapidraw-v<RapidRAW>-web-v<web>, where <web> is x.y.z or, for a beta, x.y.z-beta.N.
// Used by the updater (update.mjs) and, in the repository, by rrweb/version.mjs and rrweb/release-notes.mjs.
export const WEB_VERSION = '\\d+\\.\\d+\\.\\d+(?:-beta\\.[1-9]\\d*)?';
export const TAG_RE = new RegExp(`^rapidraw-v(\\d+\\.\\d+\\.\\d+)-web-v(${WEB_VERSION})$`);

export function parseTag(tag) {
  const m = TAG_RE.exec(tag ?? '');
  return m ? { up: m[1], web: m[2] } : null;
}
export const isBeta = (version) => /-beta\.\d+$/.test(version ?? '');

// x.y.z numerically; a beta comes before its final version: 1.21.0-beta.2 < 1.21.0-beta.10 < 1.21.0
export function compareVersions(a, b) {
  const parts = (v) => {
    const [base, beta] = v.split('-beta.');
    return [...base.split('.').map(Number), beta === undefined ? Infinity : +beta];
  };
  const x = parts(a), y = parts(b);
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

// A release is newer when its web layer is newer, or the same web layer ships on a newer RapidRAW
export function isNewer(candidate, current) {
  const c = parseTag(candidate), n = parseTag(current);
  if (!c || !n) return false;
  return (compareVersions(c.web, n.web) || compareVersions(c.up, n.up)) > 0;
}

// Version of the installer packages: <RapidRAW>+web.<web>. "1.21.0-beta.1" would be newer than "1.21.0" for dpkg and
// NSIS (and "-" is not allowed in an RPM version), so the final version could not be installed over its beta. A beta is
// therefore numbered just below its final version: 1.21.0-beta.3 → 1.20.9999.3, 1.20.1-beta.3 → 1.20.0.9999.3
export function packageVersion(up, web) {
  const [base, beta] = web.split('-beta.');
  if (beta === undefined) return `${up}+web.${web}`;
  const n = base.split('.').map(Number);
  while (n.length && n.at(-1) === 0) n.pop();
  if (!n.length) throw new Error(`no package version for ${web}`);
  n[n.length - 1] -= 1;
  return `${up}+web.${[...n, 9999, beta].join('.')}`;
}
