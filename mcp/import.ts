// The folder a person names for an agent's media imports (MPR-503), YAMAKAN_MCP_IMPORT_DIR. This
// is the only code that touches it. The agent names an entry, never a path, and nothing this
// module says contains the folder's path: an error names the entry only.
import { lstat, open, opendir, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";

export const IMPORT_LIMITS = Object.freeze({
  // Entries the listing reads; it never recurses.
  entries: 200,
  entryChars: 255,
});

/** A refusal about one entry, in words that name only the entry. */
export class ImportRefused extends Error {
  readonly code: "VALIDATION" | "NOT_FOUND" | "LIMIT_EXCEEDED";
  constructor(
    code: "VALIDATION" | "NOT_FOUND" | "LIMIT_EXCEEDED",
    message: string,
  ) {
    super(message);
    this.name = "ImportRefused";
    this.code = code;
  }
}

export type ImportFolder = { readonly real: string };

/** Resolves the folder once, at start-up: its real path, which must be a directory. */
export async function openImportFolder(dir: string): Promise<ImportFolder> {
  const real = await realpath(dir);
  if (!(await lstat(real)).isDirectory())
    throw new Error("The import folder is not a directory.");
  return { real };
}

// Windows device names, with or without an extension (and with spaces before it), open a device
// rather than a file.
const DEVICE =
  /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$) *(\..*)?$/i;

/**
 * An entry is one bare file name: 1 to 255 characters, no slash, backslash, colon or other
 * character Windows refuses in a name, no control character, no leading or trailing space or dot,
 * not "." or "..", and not a device name. Checked before any file system call on it.
 */
export function checkEntry(entry: unknown): string {
  const shown =
    typeof entry === "string" ? JSON.stringify(entry.slice(0, 80)) : "";
  if (
    typeof entry !== "string" ||
    entry.length < 1 ||
    entry.length > IMPORT_LIMITS.entryChars ||
    /[/\\:*?"<>|]/.test(entry) ||
    [...entry].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
    /^[ .]|[ .]$/.test(entry) ||
    DEVICE.test(entry)
  )
    throw new ImportRefused(
      "VALIDATION",
      `${shown || "The entry"} is not a file name in the import folder: name one file directly in it.`,
    );
  return entry;
}

/**
 * One entry, ready to send: a regular file directly in the folder (links, junctions and other
 * reparse points that lstat reports as links are refused), no larger than maxBytes. It is opened
 * once, and the open handle must be the file that was checked (the same volume, file id and size):
 * its bytes are read from that handle, so a file put in its place afterwards is never read. The
 * caller closes the handle. Hard links are not detected.
 */
export async function resolveEntry(
  folder: ImportFolder,
  entry: unknown,
  maxBytes: number,
) {
  const name = checkEntry(entry);
  const full = path.join(folder.real, name);
  const quoted = JSON.stringify(name);
  const inspect = async () => {
    let stat;
    try {
      stat = await lstat(full);
    } catch {
      throw new ImportRefused(
        "NOT_FOUND",
        `${quoted} is not in the import folder.`,
      );
    }
    if (stat.isSymbolicLink() || !stat.isFile())
      throw new ImportRefused(
        "VALIDATION",
        `${quoted} is not a regular file: links, junctions and folders are not imported.`,
      );
    let real;
    try {
      real = await realpath(full);
    } catch {
      throw new ImportRefused("NOT_FOUND", `${quoted} cannot be read.`);
    }
    if (path.dirname(real) !== folder.real)
      throw new ImportRefused(
        "VALIDATION",
        `${quoted} is not directly in the import folder.`,
      );
    return stat;
  };
  const before = await inspect();
  if (before.size === 0)
    throw new ImportRefused("VALIDATION", `${quoted} is empty.`);
  if (before.size > maxBytes)
    throw new ImportRefused(
      "LIMIT_EXCEEDED",
      `${quoted} is larger than the ${maxBytes} bytes an import may be.`,
    );
  let handle: FileHandle;
  try {
    handle = await open(full, "r");
  } catch {
    throw new ImportRefused("NOT_FOUND", `${quoted} cannot be read.`);
  }
  try {
    const opened = await handle.stat();
    if (
      !opened.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.size !== before.size
    )
      throw new ImportRefused(
        "VALIDATION",
        `${quoted} changed while it was being opened: import it again once it is still.`,
      );
  } catch (e) {
    await handle.close().catch(() => {});
    throw e instanceof ImportRefused
      ? e
      : new ImportRefused("NOT_FOUND", `${quoted} cannot be read.`);
  }
  return { name, bytes: before.size, handle };
}

/**
 * The files an agent may import: at most IMPORT_LIMITS.entries directory entries are read, never
 * recursing. Regular files with an acceptable name and size are listed; everything else read
 * (links, junctions, folders, other names, files too large) is counted in skipped. more says
 * that the folder holds entries beyond those read.
 */
export async function listEntries(folder: ImportFolder, maxBytes: number) {
  const entries: { entry: string; bytes: number }[] = [];
  let skipped = 0;
  let read = 0;
  let more = false;
  let dir;
  try {
    dir = await opendir(folder.real);
  } catch {
    throw new ImportRefused("NOT_FOUND", "The import folder cannot be read.");
  }
  try {
    for await (const dirent of dir) {
      if (read === IMPORT_LIMITS.entries) {
        more = true;
        break;
      }
      read++;
      try {
        checkEntry(dirent.name);
        const stat = await lstat(path.join(folder.real, dirent.name));
        if (
          stat.isSymbolicLink() ||
          !stat.isFile() ||
          stat.size === 0 ||
          stat.size > maxBytes
        )
          skipped++;
        else entries.push({ entry: dirent.name, bytes: stat.size });
      } catch {
        skipped++;
      }
    }
  } catch {
    throw new ImportRefused("NOT_FOUND", "The import folder cannot be read.");
  } finally {
    // Breaking out of the loop closes the handle; closing again is refused, and harmless.
    await dir.close().catch(() => {});
  }
  entries.sort((a, b) => (a.entry < b.entry ? -1 : a.entry > b.entry ? 1 : 0));
  return { entries, skipped, more };
}
