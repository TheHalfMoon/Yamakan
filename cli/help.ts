// The CLI's help (MPR-503), rendered from the caller's own catalog: what this credential may call
// and each operation's input. Nothing here is written for one operation.
import type { YamakanClient } from "../sdk/client.ts";

export type Catalog = Awaited<ReturnType<YamakanClient["catalog"]>>;
export type CatalogEntry = Catalog["tools"][number];
type Schema = Record<string, unknown>;

const VERBS = [
  ["<operation> <json> [requestId]", "call an operation"],
  ["help [operation]", "this list, or one operation's input"],
  ["tools", "the catalog as JSON"],
  ["import <projectId> <file> [name]", "bring a media file into a project"],
  [
    "stage-document <projectId> <studio|cinemaScene> <schemaVersion> <file> [requestId]",
    "stage a creative document",
  ],
  ["wait <jobId> [timeoutSeconds]", "follow a job until it finishes"],
] as const;

/** The verbs, which need no service. */
export function usage() {
  return [
    "Usage:",
    ...VERBS.map(([form, what]) => `  npm run cli -- ${form}\n      ${what}`),
  ].join("\n");
}

const WHO = {
  agent: "as an agent, with its own token",
  "local-client": "as the local client, with the workspace token",
} as const;

/** Every operation the credential may call, then those withheld from it. */
export function renderHelp(
  catalog: Catalog,
  principalKind: "agent" | "local-client",
  source?: string,
) {
  const width = Math.max(0, ...catalog.tools.map((t) => t.name.length));
  const lines = [
    `Yamakan CLI, acting ${WHO[principalKind]}${source && principalKind === "agent" ? ` (from ${source})` : ""}.`,
    "",
    usage(),
    "",
    `Operations this credential may call (${catalog.tools.length}):`,
    ...catalog.tools.map(
      (t) => `  ${t.name.padEnd(width)}  ${kind(t)}. ${t.summary}`,
    ),
  ];
  if (catalog.withheld.length)
    lines.push(
      "",
      `Withheld from this credential (${catalog.withheld.length}):`,
      ...catalog.withheld.map((w) => `  ${w.name} (${w.reason})`),
    );
  lines.push(
    "",
    'Run "npm run cli -- help <operation>" for an operation\'s input.',
  );
  return lines.join("\n");
}

const kind = (t: CatalogEntry) =>
  [
    t.mutation ? "Changes" : "Reads",
    ...(t.destructive ? ["destructive"] : []),
    ...(t.humanOnly ? ["human only"] : []),
  ].join(", ");

const REQUEST_ID = {
  replayed:
    "accepted: the same id after a lost response returns the first answer instead of acting twice",
  refused: "refused: this command keeps no receipt, so send none",
  none: "none kept (it changes nothing)",
} as const;

/** One operation: what it does, its scope, its request-id rule and its input fields. */
export function renderOperationHelp(entry: CatalogEntry) {
  const schema = entry.inputSchema as Schema;
  const properties = (schema.properties ?? {}) as Record<string, Schema>;
  const required = new Set((schema.required ?? []) as string[]);
  const names = Object.keys(properties);
  const width = Math.max(0, ...names.map((n) => n.length));
  const example = Object.fromEntries(
    names
      .filter((n) => required.has(n))
      .map((n) => [n, sample(properties[n]!)]),
  );
  return [
    entry.name,
    `  ${entry.summary}`,
    `  Scope: ${entry.scope}. ${kind(entry)}.`,
    `  Request id: ${REQUEST_ID[entry.requestId]}.`,
    ...(entry.deprecatedAliases?.length
      ? [
          `  Earlier names, still accepted: ${entry.deprecatedAliases.join(", ")}.`,
        ]
      : []),
    "  Input:",
    ...(names.length
      ? names.map(
          (n) =>
            `    ${n.padEnd(width)}  ${describe(properties[n]!)}${required.has(n) ? ", required" : ""}`,
        )
      : ["    (none)"]),
    "  Example (a POSIX shell or PowerShell 7.3 and later):",
    `    npm run cli -- ${entry.name} '${JSON.stringify(example)}'`,
  ].join("\n");
}

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

// A field's type and bounds in a few words, from its JSON schema.
export function describe(schema: Schema): string {
  if (Array.isArray(schema.anyOf))
    return (schema.anyOf as Schema[]).map(describe).join(" or ");
  if ("const" in schema) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum))
    return `one of ${(schema.enum as unknown[]).map((v) => JSON.stringify(v)).join(", ")}`;
  switch (schema.type) {
    case "string": {
      const bounds = range(schema.minLength, schema.maxLength);
      return [
        "string",
        ...(schema.format ? [`(${schema.format})`] : []),
        ...(bounds ? [`of ${bounds} characters`] : []),
        ...(!schema.format && typeof schema.pattern === "string"
          ? [`matching ${clip(schema.pattern)}`]
          : []),
      ].join(" ");
    }
    case "integer":
    case "number": {
      const low =
        typeof schema.exclusiveMinimum === "number"
          ? `>${schema.exclusiveMinimum}`
          : schema.minimum;
      const bounds = range(low, schema.maximum);
      return bounds ? `${schema.type} ${bounds}` : String(schema.type);
    }
    case "array": {
      const bounds = range(schema.minItems, schema.maxItems);
      return `array of ${schema.items ? describe(schema.items as Schema) : "values"}${bounds ? ` (${bounds} items)` : ""}`;
    }
    case "object": {
      const keys = Object.keys((schema.properties ?? {}) as Schema);
      return keys.length ? `object {${clip(keys.join(", "))}}` : "object";
    }
    default:
      return typeof schema.type === "string" ? schema.type : "value";
  }
}

function range(low: unknown, high: unknown) {
  const lo = typeof low === "number" || typeof low === "string" ? low : null;
  const hi = typeof high === "number" && high < MAX_SAFE ? high : null;
  if (lo === null && hi === null) return "";
  if (hi === null) return `${lo}..`;
  return `${lo ?? 0}..${hi}`;
}

const clip = (text: string) =>
  text.length > 60 ? `${text.slice(0, 57)}...` : text;

// A placeholder value of the field's type, for the example line.
function sample(schema: Schema): unknown {
  if (Array.isArray(schema.anyOf)) {
    const variants = schema.anyOf as Schema[];
    return sample(variants.find((v) => v.type !== "null") ?? variants[0]!);
  }
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  switch (schema.type) {
    case "string":
      return schema.format ? `<${schema.format}>` : "<text>";
    case "integer":
    case "number":
      return typeof schema.minimum === "number" ? schema.minimum : 0;
    case "boolean":
      return false;
    case "array":
      return [];
    case "object":
      return {};
    default:
      return null;
  }
}
