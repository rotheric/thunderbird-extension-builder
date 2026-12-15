// THIRD-PARTY-NOTICES.txt generation and verification.
//  - noticesPlugin: a Vite plugin whose generateBundle hook scans the module ids that
//    actually reached the bundle, resolves each node_modules package, and emits the notices.
//  - findMissingNotices: used by check:notices to verify every bundled package has an
//    entry with package, version and license.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const NODE_MODULES = /[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/g;

/** Package name of a module id (innermost node_modules segment), or null. */
export function packageNameOf(moduleId) {
  const root = packageRootOf(moduleId);
  if (!root) return null;
  const m = root.match(/[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)$/);
  return m ? m[1].replace(/\\/g, "/") : null;
}

/** Package root dir of a module id, or null when it is not inside node_modules. */
function packageRootOf(moduleId) {
  const id = moduleId.split("?")[0];
  if (id.startsWith("\0")) return null; // virtual module
  let last = null;
  for (const m of id.matchAll(NODE_MODULES)) last = m.index + m[0].length; // innermost node_modules
  return last === null ? null : id.slice(0, last);
}

function licenseOf(pkgJson) {
  const l = pkgJson.license ?? pkgJson.licenses;
  if (typeof l === "string") return l;
  if (Array.isArray(l)) return l.map((x) => x.type ?? x).join(" OR ");
  return l?.type ?? "UNKNOWN";
}

const LICENSE_FILE = /^(licen[sc]e|copying)(\.|$)/i;

/** Text of the package's own license file, else the repo's supplemental one, plus its THIRD_PARTY_NOTICES/ files. */
function licenseTextOf(root, name, supplementalDir) {
  const own = readdirSync(root).find((f) => LICENSE_FILE.test(f));
  let text = own ? readFileSync(join(root, own), "utf8").trim() : "";
  if (!text && supplementalDir && existsSync(join(supplementalDir, "supplemental.json"))) {
    const entry = JSON.parse(readFileSync(join(supplementalDir, "supplemental.json"), "utf8"))[name];
    if (entry?.file) text = readFileSync(join(supplementalDir, entry.file), "utf8").trim();
  }
  const third = join(root, "THIRD_PARTY_NOTICES");
  if (text && existsSync(third)) {
    for (const f of readdirSync(third).sort()) text += `\n\n--- ${name}: THIRD_PARTY_NOTICES/${f} ---\n\n${readFileSync(join(third, f), "utf8").trim()}`;
  }
  return text;
}

/**
 * @param {Iterable<string>} moduleIds
 * @param {{supplementalDir?: string|null}} [opts] directory with supplemental.json for packages that ship no license file
 * @returns {{name: string, version: string, license: string, licenseText: string}[]} sorted, deduped */
export function collectBundledPackages(moduleIds, { supplementalDir = null } = {}) {
  const roots = new Set();
  for (const id of moduleIds) {
    const root = packageRootOf(id);
    if (root) roots.add(root);
  }
  const byKey = new Map();
  for (const root of roots) {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    byKey.set(`${pkg.name}@${pkg.version}`, {
      name: pkg.name,
      version: pkg.version,
      license: licenseOf(pkg),
      licenseText: licenseTextOf(root, pkg.name, supplementalDir),
    });
  }
  return [...byKey.values()].sort((a, b) => (a.name + a.version < b.name + b.version ? -1 : 1));
}

const RULE = "=".repeat(72);
export const NO_LICENSE_TEXT = "(no license file found in the package)";

export function renderNotices(packages) {
  const header = "THIRD-PARTY NOTICES\n\nThis extension bundles the following third-party packages.\n";
  if (packages.length === 0) return `${header}\n(No third-party packages are bundled.)\n`;
  const blocks = packages.map(
    (p) => `${RULE}\nPackage: ${p.name}\nVersion: ${p.version}\nLicense: ${p.license}\n\n${p.licenseText || NO_LICENSE_TEXT}\n`,
  );
  return `${header}\n${blocks.join("\n")}`;
}

/**
 * The one parser for a notices file: "Package/Version/License" entries, each with its body
 * (empty when the file ends right after the License line).
 * @returns {Map<string, {license: string, text: string}>} keyed "name@version"
 */
export function parseNoticeEntries(noticesText) {
  const entries = new Map();
  // A checkout with autocrlf (or an editor) may have turned LF into CRLF; the format is LF.
  for (const block of noticesText.replace(/\r\n?/g, "\n").split(RULE)) {
    const m = block.match(/^\s*Package: (.+)\nVersion: (.+)\nLicense: (.+?)(?:\n([\s\S]*))?$/);
    if (m) entries.set(`${m[1]}@${m[2]}`, { license: m[3].trim(), text: (m[4] ?? "").trim() });
  }
  return entries;
}

/** Packages (from the sidecar list) without a Package/Version/License entry in the notices text. */
export function findMissingNotices(packages, noticesText) {
  const entries = parseNoticeEntries(noticesText);
  return packages.filter((p) => !entries.get(`${p.name}@${p.version}`)?.license);
}

const isUnknownLicense = (l) => !l || !String(l).trim() || /^unknown$/i.test(String(l).trim());

/**
 * Packages whose license is not established: an unknown/empty license identifier, a notice
 * license that differs from the one the sidecar records (NOTICE_LICENSE_MISMATCH), or no
 * license text in the notices entry (a notice without the license is not a notice).
 * @returns {{name: string, version: string, code: string, reason: string}[]}
 */
export function findLicenseProblems(packages, noticesText) {
  const entries = parseNoticeEntries(noticesText);
  const problems = [];
  for (const p of packages) {
    const entry = entries.get(`${p.name}@${p.version}`);
    const base = { name: p.name, version: p.version };
    if (isUnknownLicense(p.license) || (entry && isUnknownLicense(entry.license))) {
      problems.push({ ...base, code: "NOTICE_LICENSE_UNKNOWN", reason: "license is unknown or empty" });
    } else if (entry && entry.license !== String(p.license).trim()) {
      problems.push({ ...base, code: "NOTICE_LICENSE_MISMATCH", reason: `notice says ${entry.license}, bundled-packages records ${p.license}` });
    } else if (entry && (!entry.text || entry.text === NO_LICENSE_TEXT)) {
      problems.push({ ...base, code: "NOTICE_LICENSE_UNKNOWN", reason: "no license text in its notices entry" });
    }
  }
  return problems;
}

/** Write only when the content changes, so rebuilding never truncates a file other processes read. */
export function writeIfChanged(file, content) {
  if (existsSync(file) && readFileSync(file, "utf8") === content) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/**
 * @param {{rootFile?: string|null, metaFile?: string|null, supplementalDir?: string|null}} opts
 *   rootFile: repo-root copy kept in the working tree; metaFile: sidecar listing bundled packages
 *   for check:notices; supplementalDir: licenses/ (see supplemental.json).
 */
export function noticesPlugin({ rootFile = null, metaFile = null, supplementalDir = null } = {}) {
  let packages = [];
  let text = "";
  return {
    name: "tbas-third-party-notices",
    generateBundle(_options, bundle) {
      // The module graph, not chunk.modules: the bundler drops modules whose exports are fully
      // inlined (e.g. `export const LIMIT = 42`) from a chunk's rendered modules, but their
      // code is still in the bundle and their license still applies. Over-inclusion is the
      // safe direction; only modules that were never loaded (no code) are skipped.
      const graph = [...this.getModuleIds()].filter((id) => {
        const code = this.getModuleInfo(id)?.code;
        return code !== null && code !== undefined;
      });
      const rendered = Object.values(bundle).flatMap((c) => (c.type === "chunk" ? Object.keys(c.modules) : []));
      packages = collectBundledPackages([...new Set([...graph, ...rendered])], { supplementalDir });
      text = renderNotices(packages);
      this.emitFile({ type: "asset", fileName: "THIRD-PARTY-NOTICES.txt", source: text });
    },
    writeBundle() {
      if (rootFile) writeIfChanged(rootFile, text);
      if (metaFile) {
        writeIfChanged(metaFile, JSON.stringify(packages.map(({ name, version, license }) => ({ name, version, license })), null, 2) + "\n");
      }
    },
  };
}

