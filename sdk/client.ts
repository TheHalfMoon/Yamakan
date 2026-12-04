import type {
  Operation,
  OperationInput,
  OperationResult,
} from "../core/command/registry.ts";
import type { ErrorCode } from "../core/command/errors.ts";
import type { StagedDocumentReceipt } from "../core/store.ts";
import { DOCUMENT_LIMITS } from "../core/document-ref.ts";
import {
  HEX64,
  newNonce,
  sameHex,
  serviceId,
  serviceProof,
  tokenKey,
} from "./service-proof.ts";

// saveDocument derives "<id>.stage" and "<id>.commit"; both must stay within
// the service's 128-character request ids.
export const SAVE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,121}$/;

export type { Operation, OperationInput, OperationResult };
export { mergeProgress } from "./progress.ts";
export type { ProgressRead, ProgressView } from "./progress.ts";

export type { StagedDocumentReceipt };

export class YamakanError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly requestId: string | null;
  constructor(
    code: ErrorCode,
    message: string,
    retryable: boolean,
    requestId: string | null,
  ) {
    super(message);
    this.name = "YamakanError";
    this.code = code;
    this.retryable = retryable;
    this.requestId = requestId;
  }
}

export type ClientOptions = {
  // Omit in the browser UI: requests go to the page's own origin.
  baseUrl?: string;
  // The bearer credential: a fixed token, or a function called once for each request (a token file
  // read again, a workspace token the service renewed on restart). The value it gives is the one
  // the service's proof is checked against and the one sent. sdk/credentials.ts makes one.
  token?: string | (() => string | Promise<string>);
  // Extra headers for each request (the browser UI's session header).
  headers?: () => Record<string, string>;
  fetch?: typeof fetch;
};

// Results cross a JSON boundary, so typed results describe the decoded JSON shape.
export class YamakanClient {
  readonly #base: string;
  readonly #token: string | (() => string | Promise<string>) | undefined;
  readonly #fetch: typeof fetch;
  readonly #extra: () => Record<string, string>;
  constructor(options: ClientOptions = {}) {
    this.#base = options.baseUrl?.replace(/\/$/, "") ?? "";
    this.#token = options.token;
    this.#extra = options.headers ?? (() => ({}));
    const raw = options.fetch ?? globalThis.fetch.bind(globalThis);
    // With a token, nothing is sent until the service has proved it is this workspace's, before
    // every request: between two, the service can stop and another process take its port.
    const token = this.#token;
    this.#fetch = token
      ? ((async (input: RequestInfo | URL, init?: RequestInit) => {
          // Resolved once for this request: what the proof names is what is sent.
          const value = typeof token === "function" ? await token() : token;
          if (!value)
            throw new Error("The client's token function gave no token.");
          await this.#verify(raw, value, init?.signal ?? undefined);
          // Any form of headers the caller gave is kept.
          const headers = new Headers(init?.headers);
          headers.set("Authorization", `Bearer ${value}`);
          return raw(input, { ...init, headers });
        }) as typeof fetch)
      : raw;
  }
  // The address this client meant: what the proof must name.
  #origin() {
    try {
      return new URL(this.#base).origin;
    } catch {
      return this.#base;
    }
  }
  async #verify(raw: typeof fetch, token: string, signal?: AbortSignal) {
    const key = await tokenKey(token);
    const nonce = newNonce();
    const url = `${this.#base}/api/v1/hello?id=${await serviceId(key)}&nonce=${nonce}`;
    const refused = () =>
      new YamakanError(
        "UNAVAILABLE",
        `The service at ${this.#base || "this page"} did not prove it is this workspace's Yamakan, so the token was not sent. If Yamakan is starting, try again; if another program holds its port, close it.`,
        true,
        null,
      );
    let response: Response;
    let value: {
      proof?: unknown;
      requestId?: string;
      error?: { code?: ErrorCode; message?: string; retryable?: boolean };
    } | null;
    try {
      response = await raw(url, {
        method: "GET",
        ...(signal ? { signal } : {}),
      });
      value = await response.json().catch(() => null);
    } catch {
      // Stopped by the caller, which is nothing the service did.
      signal?.throwIfAborted();
      throw refused();
    }
    signal?.throwIfAborted();
    // An unknown, revoked or ended token is refused as any call with it would be, in this
    // client's own words: nothing an unproven party says is passed on. The token was not sent.
    if (value?.error?.code === "UNAUTHENTICATED")
      throw new YamakanError(
        "UNAUTHENTICATED",
        "Authentication required.",
        false,
        typeof value.requestId === "string" &&
          /^[A-Za-z0-9._:-]{1,128}$/.test(value.requestId)
          ? value.requestId
          : null,
      );
    const proof = value?.proof;
    if (
      typeof proof !== "string" ||
      !HEX64.test(proof) ||
      !sameHex(proof, await serviceProof(key, nonce, this.#origin()))
    )
      throw refused();
  }
  // The bearer token is added by #fetch, after the service's proof.
  #headers(extra: Record<string, string> = {}) {
    return { ...this.#extra(), ...extra };
  }
  async call<O extends Operation>(
    operation: O,
    parameters: OperationInput<O>,
    requestId?: string,
    // Stops waiting for the answer. What the service was already sent, it may still do.
    options: { signal?: AbortSignal } = {},
  ): Promise<OperationResult<O>> {
    const { signal } = options;
    signal?.throwIfAborted();
    const response = await this.#fetch(`${this.#base}/api/v1/call`, {
      method: "POST",
      ...(signal ? { signal } : {}),
      headers: this.#headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        apiVersion: 1,
        operation,
        // An empty ID is sent, and refused, rather than silently dropped.
        ...(requestId !== undefined ? { requestId } : {}),
        parameters,
      }),
    });
    const value = await response.json().catch(() => null);
    signal?.throwIfAborted();
    if (!response.ok || !value || "error" in value) {
      const e = value?.error;
      throw new YamakanError(
        e?.code ?? "INTERNAL",
        e?.message ?? `Request failed with HTTP ${response.status}.`,
        Boolean(e?.retryable),
        value?.requestId ?? null,
      );
    }
    return value.result as OperationResult<O>;
  }
  /**
   * Uploads one creative document's bytes to the staging route and returns
   * its sealed receipt. Reusing `requestId` after a lost response returns
   * the same receipt without the server reading the body again.
   */
  async stageDocument(
    projectId: string,
    body: Uint8Array,
    options: {
      kind: "studio" | "cinemaScene";
      schemaVersion: number;
      requestId: string;
    },
  ): Promise<StagedDocumentReceipt> {
    // Refused here rather than cut off by the server mid-upload.
    if (
      body.byteLength === 0 ||
      body.byteLength > DOCUMENT_LIMITS.documentBytes
    )
      throw new YamakanError(
        "LIMIT_EXCEEDED",
        `A staged document is 1 to ${DOCUMENT_LIMITS.documentBytes} bytes.`,
        false,
        null,
      );
    // WebCrypto: the same code runs in the browser UI and in Node.
    const digest = await globalThis.crypto.subtle.digest(
      "SHA-256",
      body as Uint8Array<ArrayBuffer>,
    );
    const sha256 = [...new Uint8Array(digest)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const response = await this.#fetch(
      `${this.#base}/api/v1/projects/${encodeURIComponent(projectId)}/documents/stage`,
      {
        method: "POST",
        // Content-Length comes from the body itself.
        headers: this.#headers({
          "Content-Type": "application/json",
          "X-Request-Id": options.requestId,
          "X-Content-SHA256": sha256,
          "X-Document-Kind": options.kind,
          "X-Document-Schema-Version": String(options.schemaVersion),
        }),
        body: body as Uint8Array<ArrayBuffer>,
      },
    );
    const value = await response.json().catch(() => null);
    if (!response.ok || !value || "error" in value) {
      const e = value?.error;
      throw new YamakanError(
        e?.code ?? "INTERNAL",
        e?.message ?? `Upload failed with HTTP ${response.status}.`,
        Boolean(e?.retryable),
        value?.requestId ?? null,
      );
    }
    return value as StagedDocumentReceipt;
  }
  /**
   * Saves a creative document as a new revision: stages its JSON, then
   * commits the sealed upload. One `requestId` makes the pair safe to
   * retry: the stage and the commit each replay their original result.
   * A consumed upload is forgotten after `uploadTtlMs`; a retry after that
   * stages anew and is refused as IDEMPOTENCY_MISMATCH, not applied twice.
   */
  async saveDocument(input: {
    projectId: string;
    expectedRevision: number;
    documentId: string;
    kind: "studio" | "cinemaScene";
    schemaVersion: number;
    expectedContentHash: string | null;
    content: unknown;
    requestId: string;
  }) {
    if (!SAVE_REQUEST_ID.test(input.requestId))
      throw new YamakanError(
        "VALIDATION",
        "saveDocument needs a request id of 1 to 121 characters [A-Za-z0-9._:-].",
        false,
        null,
      );
    const body = new TextEncoder().encode(JSON.stringify(input.content));
    const staged = await this.stageDocument(input.projectId, body, {
      kind: input.kind,
      schemaVersion: input.schemaVersion,
      requestId: `${input.requestId}.stage`,
    });
    return this.call(
      "yamakan.document.commit",
      {
        projectId: input.projectId,
        expectedRevision: input.expectedRevision,
        documentId: input.documentId,
        kind: input.kind,
        schemaVersion: input.schemaVersion,
        expectedContentHash: input.expectedContentHash,
        source: {
          stagedUploadId: staged.stagedUploadId,
          contentHash: staged.contentHash,
        },
      },
      `${input.requestId}.commit`,
    );
  }
  /** Stores one Studio layer bitmap (PNG); the canvas names it by digest. */
  async uploadStudioBitmap(
    projectId: string,
    png: Uint8Array,
  ): Promise<{
    digest: string;
    byteLength: number;
    width: number;
    height: number;
  }> {
    const response = await this.#fetch(
      `${this.#base}/api/v1/projects/${encodeURIComponent(projectId)}/studio/bitmaps`,
      {
        method: "POST",
        headers: this.#headers({ "Content-Type": "image/png" }),
        body: png as Uint8Array<ArrayBuffer>,
      },
    );
    const value = await response.json().catch(() => null);
    if (!response.ok || !value || "error" in value) {
      const e = value?.error;
      throw new YamakanError(
        e?.code ?? "INTERNAL",
        e?.message ?? `Bitmap upload failed with HTTP ${response.status}.`,
        Boolean(e?.retryable),
        value?.requestId ?? null,
      );
    }
    return value;
  }
  /** Stores one Cinema 3D model (.glb), checked whole; a scene item names it by digest. */
  async uploadCinemaModel(
    projectId: string,
    glb: Uint8Array,
  ): Promise<{
    digest: string;
    byteLength: number;
    vertices: number;
    triangles: number;
    min: [number, number, number];
    max: [number, number, number];
  }> {
    const response = await this.#fetch(
      `${this.#base}/api/v1/projects/${encodeURIComponent(projectId)}/cinema/models`,
      {
        method: "POST",
        headers: this.#headers({ "Content-Type": "model/gltf-binary" }),
        body: glb as Uint8Array<ArrayBuffer>,
      },
    );
    const value = await response.json().catch(() => null);
    if (!response.ok || !value || "error" in value) {
      const e = value?.error;
      throw new YamakanError(
        e?.code ?? "INTERNAL",
        e?.message ?? `Model upload failed with HTTP ${response.status}.`,
        Boolean(e?.retryable),
        value?.requestId ?? null,
      );
    }
    return value;
  }
  /**
   * Imports one media file into a project through the upload route (MPR-503): the bytes and a
   * name, never a path. A constant-rate clip or a still answers { project, asset, probe }; a
   * variable-frame-rate video answers { project, asset: null, job }, its asset joining the project
   * when that conversion job succeeds. The route keeps no receipt and a second upload of the same
   * bytes adds a second asset, so this never retries by itself. A Blob is sent as it is: a browser
   * streams it from the file. Node's own fetch reads a whole Blob into memory first, so a Node
   * client is given sdk/node-fetch.ts's nodeFetch, as clientFromEnvironment and MCP do. A stream
   * with its size (MCP's, read from an open file handle) is sent with that Content-Length; only
   * nodeFetch sends one, as a browser may not stream a request over HTTP/1.1.
   */
  async importAsset(
    projectId: string,
    body:
      Uint8Array | Blob | { stream: ReadableStream<Uint8Array>; size: number },
    name: string,
    // Stops the upload and the wait for its answer. Bytes already received may still be imported.
    options: { signal?: AbortSignal } = {},
  ): Promise<
    | {
        project: OperationResult<"yamakan.project.open">;
        asset: OperationResult<"yamakan.project.open">["assets"][number];
        probe: Record<string, unknown>;
      }
    | {
        project: OperationResult<"yamakan.project.open">;
        asset: null;
        job: OperationResult<"yamakan.job.status">;
      }
  > {
    const sized = !(body instanceof Uint8Array) && !(body instanceof Blob);
    const response = await this.#fetch(
      `${this.#base}/api/v1/projects/${encodeURIComponent(projectId)}/assets`,
      {
        method: "POST",
        // The route requires Content-Length: from the body itself, or a stream's given size.
        headers: this.#headers({
          "X-Asset-Name": encodeURIComponent(name),
          ...(sized ? { "Content-Length": String(body.size) } : {}),
        }),
        ...(sized
          ? { body: body.stream, duplex: "half" }
          : { body: body as Uint8Array<ArrayBuffer> | Blob }),
        ...(options.signal ? { signal: options.signal } : {}),
      } as RequestInit,
    );
    const value = await response.json().catch(() => null);
    if (!response.ok || !value || "error" in value) {
      const e = value?.error;
      throw new YamakanError(
        e?.code ?? "INTERNAL",
        e?.message ?? `Media import failed with HTTP ${response.status}.`,
        Boolean(e?.retryable),
        value?.requestId ?? null,
      );
    }
    return value;
  }
  /** Reads one of the project's stored Cinema 3D models by digest. */
  async cinemaModel(projectId: string, digest: string): Promise<ArrayBuffer> {
    const response = await this.#fetch(
      `${this.#base}/api/v1/projects/${encodeURIComponent(projectId)}/cinema/models/${encodeURIComponent(digest)}`,
      { headers: this.#headers() },
    );
    if (!response.ok) {
      const value = await response.json().catch(() => null);
      const e = value?.error;
      throw new YamakanError(
        e?.code ?? "INTERNAL",
        e?.message ?? `Model read failed with HTTP ${response.status}.`,
        Boolean(e?.retryable),
        value?.requestId ?? null,
      );
    }
    return response.arrayBuffer();
  }
  /** Reads one of the project's Studio bitmaps by digest. */
  async studioBitmap(projectId: string, digest: string): Promise<Blob> {
    const response = await this.#fetch(
      `${this.#base}/api/v1/projects/${encodeURIComponent(projectId)}/studio/bitmaps/${encodeURIComponent(digest)}`,
      { headers: this.#headers() },
    );
    if (!response.ok) {
      const value = await response.json().catch(() => null);
      const e = value?.error;
      throw new YamakanError(
        e?.code ?? "INTERNAL",
        e?.message ?? `Bitmap read failed with HTTP ${response.status}.`,
        Boolean(e?.retryable),
        value?.requestId ?? null,
      );
    }
    return response.blob();
  }
  async catalog(options: { signal?: AbortSignal } = {}): Promise<{
    apiVersion: number;
    service: string;
    tools: {
      name: Operation;
      scope: string;
      mutation: boolean;
      humanOnly: boolean;
      destructive: boolean;
      // What a request id does: a mutation's is replayed or refused; a read keeps none.
      requestId: "replayed" | "refused" | "none";
      summary: string;
      // The names it had before, still accepted and deprecated (absent from an older service).
      deprecatedAliases?: string[];
      inputSchema: Record<string, unknown>;
    }[];
    // The commands this client may not call, and why.
    withheld: {
      name: Operation;
      reason: "scope" | "browser-only" | "propose-only" | "invalid-mode";
      // Its earlier names, refused as it is (absent from an older service).
      deprecatedAliases?: string[];
    }[];
  }> {
    const { signal } = options;
    const response = await this.#fetch(`${this.#base}/api/v1/tools`, {
      headers: this.#headers(),
      ...(signal ? { signal } : {}),
    });
    const value = await response.json().catch(() => null);
    signal?.throwIfAborted();
    if (!response.ok || !value) {
      const e = value?.error;
      throw new YamakanError(
        e?.code ?? "INTERNAL",
        e?.message ?? `Catalog request failed with HTTP ${response.status}.`,
        Boolean(e?.retryable),
        value?.requestId ?? null,
      );
    }
    return value;
  }
}
