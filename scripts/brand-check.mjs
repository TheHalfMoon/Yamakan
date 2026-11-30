import { readFileSync, readdirSync } from "node:fs";

const SOURCE = /\.(?:[cm]?[jt]sx?|mjs|css|html|json|md|ps1|ya?ml|py|sh|toml)$/;
// Files whose words are not all in quotes: each line is read as a string; in workflow,
// configuration and script files less its # comment, in Markdown and HTML whole (prose).
const LINES = /\.(?:ya?ml|py|sh|toml|md|html)$/;
const HASH_COMMENTS = /\.(?:ya?ml|py|sh|toml)$/;
const COMPLIANCE =
  /^(NOTICE|notices\/|docs\/provenance\/imports\.json$|docs\/provenance\/REBRAND_INVENTORY\.md$|docs\/provenance\/brand-terms\.json$|docs\/history\/|docs\/research\/|docs\/evidence\/|docs\/review\/)/;

function listFiles(roots, skipPrefixes, skipExact) {
  const skipTop = new Set([
    ".git",
    "node_modules",
    "dist",
    "work",
    ".yamakan",
    ".darzain",
    "graft",
    "vendor",
  ]);
  const exact = new Set(skipExact ?? []);
  return readdirSync(".", { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) =>
      `${d.parentPath}/${d.name}`.replaceAll("\\", "/").replace(/^\.\//, ""),
    )
    .filter((f) => !skipTop.has(f.split("/")[0]))
    .filter((f) => roots.some((r) => f === r || f.startsWith(`${r}/`)))
    .filter((f) => !(skipPrefixes ?? []).some((p) => f.startsWith(p)))
    .filter((f) => !exact.has(f))
    .filter((f) => SOURCE.test(f));
}

function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

// A # comment, from a # that starts the line or follows a space, outside quotes.
function withoutHashComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#" && (i === 0 || /\s/.test(line[i - 1])))
      return line.slice(0, i);
  }
  return line;
}

function extractLines(text, hashComments) {
  return text
    .split(/\r?\n/)
    .map((line) => (hashComments ? withoutHashComment(line) : line).trim())
    .filter(Boolean);
}

function extractStringLiterals(text) {
  const literals = [];
  const re = /(["'`])((?:\\.|(?!\1)[^\\])*)(\1)/g;
  for (const match of stripComments(text).matchAll(re)) literals.push(match[2]);
  return literals;
}

// A string less the spans its allowances cover, so an allowance excuses only what it names and
// not another name beside it. An allowance with paths applies only to those files.
function withoutAllowed(literal, allows, file) {
  return allows
    .filter((a) => !a.paths || a.paths.some((p) => inPath(file, p)))
    .reduce((s, a) => s.replace(a.all, " "), literal);
}

// A path ending in "/" is a folder; any other is one file.
function inPath(file, p) {
  return p.endsWith("/") ? file.startsWith(p) : file === p;
}

export function checkBrand({ files, read, config }) {
  const violations = [];
  const terms = config.terms.map((t) => ({
    ...t,
    // A term is matched in any case unless it says otherwise (a word like "Invoke" is a
    // donor name only as written).
    re: new RegExp(t.pattern, t.caseSensitive ? "" : "i"),
    pathRe: new RegExp(t.pattern, "i"),
  }));
  const allows = (config.allowLiteralPatterns ?? []).map((a) => ({
    ...a,
    // In any case unless the allowance says otherwise, as for terms.
    all: new RegExp(a.pattern, a.caseSensitive ? "g" : "gi"),
  }));
  // Places the identity inventory still lists as open: allowed by term and path only, each
  // naming its item, so nothing new of the kind can land meanwhile.
  const open = config.openInventoryItems ?? [];
  const isOpen = (file, term) =>
    open.some(
      (o) => o.term === term.pattern && o.paths.some((p) => inPath(file, p)),
    );
  // Dated records (decisions, frozen plans, provenance, superseded documents) that must name the
  // sources they record, each listed with its reason.
  const records = config.records ?? [];
  for (const r of records)
    if (!r.path || !r.reason?.trim())
      throw new Error(
        `brand-terms.json: a record needs a path and a reason: ${JSON.stringify(r)}`,
      );
  for (const file of files) {
    // Compliance / immutable provenance surfaces may name donors truthfully.
    if (COMPLIANCE.test(file) || file === "NOTICE") continue;
    if (records.some((r) => inPath(file, r.path))) continue;
    const text = read(file);
    for (const term of terms) {
      if (isOpen(file, term)) continue;
      if (term.pathRe.test(file)) {
        violations.push(
          `Donor branding in path (${term.reason}): ${file} contains "${term.pattern}"`,
        );
      }
    }
    const strings = LINES.test(file)
      ? extractLines(text, HASH_COMMENTS.test(file))
      : extractStringLiterals(text);
    for (const literal of strings) {
      const rest = withoutAllowed(literal, allows, file);
      for (const term of terms) {
        if (!term.re.test(rest)) continue;
        if (isOpen(file, term)) continue;
        violations.push(
          `Donor branding in user-visible string (${term.reason}): ${file} contains "${term.pattern}"`,
        );
      }
    }
  }
  return violations;
}

// Records that excuse no file the check reads: a path that does not exist, or one outside the scan
// roots, is an exception that documents nothing.
export function idleRecords(records, files) {
  return (records ?? [])
    .filter((r) => !files.some((f) => inPath(f, r.path)))
    .map((r) => r.path);
}

function main() {
  const config = JSON.parse(
    readFileSync("docs/provenance/brand-terms.json", "utf8"),
  );
  const files = listFiles(
    config.scanRoots,
    config.skipPathPrefixes ?? [],
    config.skipExactFiles ?? [],
  );
  const idle = idleRecords(config.records, files);
  if (idle.length)
    throw new Error(
      `brand-terms.json: records that excuse no scanned file: ${idle.join(", ")}`,
    );
  const violations = checkBrand({
    files,
    read: (f) => readFileSync(f, "utf8"),
    config,
  });
  if (violations.length)
    throw new Error(`Brand check failed:\n${violations.join("\n")}`);
  console.log(`Brand check passed over ${files.length} Yamakan surface files.`);
}

if (import.meta.main) main();
