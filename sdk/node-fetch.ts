// A fetch for Node clients (MPR-503), Node-only: sdk/client.ts and the browser never import it.
// Node's own fetch reads a whole Blob request body into memory before sending it, and holds as
// much again for a streamed one (measured: about 220 MiB for a 200 MiB file). A Blob body is sent
// here through node:http instead, piped from blob.stream() with its length, which held about
// 40 MiB for the same file. Every other request goes to the global fetch unchanged.
import { request } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const nodeFetch: typeof fetch = async (input, init) => {
  const body = init?.body;
  const url = new URL(
    typeof input === "string" || input instanceof URL ? input : input.url,
  );
  if (!(body instanceof Blob) || url.protocol !== "http:")
    return fetch(input, init);
  const headers = Object.fromEntries(new Headers(init?.headers));
  headers["content-length"] = String(body.size);
  const signal = init?.signal ?? undefined;
  signal?.throwIfAborted();
  return new Promise<Response>((resolve, reject) => {
    const req = request(
      url,
      {
        method: init?.method ?? "POST",
        headers,
        ...(signal ? { signal } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () => {
          const answer = new Headers();
          for (const [name, value] of Object.entries(res.headers))
            if (typeof value === "string") answer.set(name, value);
            else if (Array.isArray(value))
              for (const v of value) answer.append(name, v);
          resolve(
            new Response(Buffer.concat(chunks), {
              status: res.statusCode ?? 500,
              headers: answer,
            }),
          );
        });
      },
    );
    req.on("error", reject);
    // A service that refuses early closes the connection: its answer still arrives above, and the
    // broken pipe is not the error to report.
    pipeline(Readable.fromWeb(body.stream() as never), req).catch(() => {});
  });
};
