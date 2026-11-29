// The notices Yamakan carries, and the source offer its AGPL modules need (MPR-209): read once
// from the files in the tree, at the service's start, into a closed index. A request names a
// document by its id in that index; no path a request gives is ever read.
import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";

export const NOTICE_LIMITS = Object.freeze({
  documents: 64,
  // The bytes of one document.
  bytes: 262_144,
});
export const COMBINED_LICENCE =
  "GPL-3.0-or-later with AGPL-3.0 modules (GPLv3 section 13)";

export type NoticeDocument = {
  id: string;
  title: string;
  bytes: number;
  sha256: string;
};
export type SourceOffer = {
  modules: {
    path: string;
    upstream: string;
    commit: string;
    licence: string;
  }[];
  yamakanSource: { kind: "url"; url: string } | { kind: "unset" };
  combinedLicence: typeof COMBINED_LICENCE;
};
export type NoticeIndex = {
  product: { name: string; version: string; licence: string };
  documents: readonly NoticeDocument[];
  sourceOffer: SourceOffer;
  // By id: the text of each document.
  texts: ReadonlyMap<string, string>;
};

const decoder = new TextDecoder("utf-8", { fatal: true });

async function document(root: string, relative: string, required = false) {
  const file = path.join(root, relative);
  const info = await lstat(file);
  if (!info.isFile()) {
    // NOTICE and LICENSE are served or the service does not start; in notices/ a folder or a link
    // is left out.
    if (required) throw new Error(`${relative} is not a plain file.`);
    return null;
  }
  if (info.size > NOTICE_LIMITS.bytes)
    throw new Error(
      `${relative} is ${info.size} bytes; a notice may be at most ${NOTICE_LIMITS.bytes}.`,
    );
  const bytes = await readFile(file);
  // Changed since it was looked at: not served.
  if (bytes.length !== info.size)
    throw new Error(`${relative} changed while it was read.`);
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    throw new Error(`${relative} is not valid UTF-8.`);
  }
  return {
    entry: {
      id: relative.split(path.sep).join("/"),
      title: path.basename(relative),
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
    text,
  };
}

// Only a repository given as a plain https address is named; anything else is none.
function sourceOf(pkg: Record<string, unknown>): SourceOffer["yamakanSource"] {
  const given = pkg.repository;
  const url =
    typeof given === "string"
      ? given
      : typeof given === "object" && given !== null
        ? (given as { url?: unknown }).url
        : undefined;
  if (typeof url !== "string") return { kind: "unset" };
  const plain = url.replace(/^git\+/, "").replace(/\.git$/, "");
  return /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._~/-]+$/.test(plain)
    ? { kind: "url", url: plain }
    : { kind: "unset" };
}

/**
 * `NOTICE`, `LICENSE` and the files directly in `notices/`. A link or a folder is left out; a
 * file over the bound, or not UTF-8, stops the index, naming it, rather than be served cut.
 */
export async function loadNotices(root: string): Promise<NoticeIndex> {
  const pkg = JSON.parse(
    await readFile(path.join(root, "package.json"), "utf8"),
  ) as Record<string, unknown>;
  const imports = JSON.parse(
    await readFile(
      path.join(root, "docs", "provenance", "imports.json"),
      "utf8",
    ),
  ) as { source: string; sha: string; imported: string; license?: string }[];
  const folder = await lstat(path.join(root, "notices"));
  if (!folder.isDirectory()) throw new Error("notices is not a plain folder.");
  const names = [
    "NOTICE",
    "LICENSE",
    ...(await readdir(path.join(root, "notices")))
      .sort()
      .map((name) => path.join("notices", name)),
  ];
  const documents: NoticeDocument[] = [];
  const texts = new Map<string, string>();
  for (const name of names) {
    const found = await document(
      root,
      name,
      name === "NOTICE" || name === "LICENSE",
    );
    if (!found) continue;
    documents.push(found.entry);
    texts.set(found.entry.id, found.text);
  }
  if (documents.length > NOTICE_LIMITS.documents)
    throw new Error(
      `There are ${documents.length} notices; at most ${NOTICE_LIMITS.documents} are listed.`,
    );
  return {
    product: {
      name: String(pkg.name ?? ""),
      version: String(pkg.version ?? ""),
      licence: String(pkg.license ?? ""),
    },
    documents,
    sourceOffer: {
      modules: imports
        .filter((i) => i.license?.startsWith("AGPL"))
        .map((i) => ({
          path: i.imported,
          upstream: i.source,
          commit: i.sha,
          licence: i.license!,
        })),
      yamakanSource: sourceOf(pkg),
      combinedLicence: COMBINED_LICENCE,
    },
    texts,
  };
}

/** One document by its id in the index, or null. */
export function readNotice(index: NoticeIndex, id: string) {
  const entry = index.documents.find((d) => d.id === id);
  const text = entry ? index.texts.get(entry.id) : undefined;
  return entry && text !== undefined
    ? { id: entry.id, title: entry.title, text }
    : null;
}
