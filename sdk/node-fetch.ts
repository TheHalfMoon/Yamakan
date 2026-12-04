// A fetch for Node clients (MPR-503), Node-only: sdk/client.ts and the browser never import it.
// Node's own fetch reads a whole Blob request body into memory before sending it, and holds as
// much again for a streamed one (measured: about 220 MiB for a 200 MiB file). A Blob body, or a
// stream body sent with a Content-Length, goes here through node:http instead, piped with that
// length, which held about 40 MiB for the same file. Every other request goes to the global fetch
// unchanged, and so does any https request.
import { request } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

// Statuses whose answer has no body: a Response refuses one.
const NULL_BODY = new Set([101, 103, 204, 205, 304]);

export const nodeFetch: typeof fetch = async (input, init) => {
  const body = init?.body;
  const url = new URL(
    typeof input === "string" || input instanceof URL ? input : input.url,
  );
  const headers = Object.fromEntries(new Headers(init?.headers));
  const length =
    body instanceof Blob
      ? body.size
      : body instanceof ReadableStream &&
          /^\d{1,16}$/.test(headers["content-length"] ?? "")
        ? Number(headers["content-length"])
        : null;
  if (length === null || url.protocol !== "http:") return fetch(input, init);
  headers["content-length"] = String(length);
  const source =
    body instanceof Blob ? body.stream() : (body as ReadableStream);
  const signal = init?.signal ?? undefined;
  signal?.throwIfAborted();
  return new Promise<Response>((resolve, reject) => {
    let answered = false;
    const req = request(
      url,
      {
        method: init?.method ?? "POST",
        headers,
        ...(signal ? { signal } : {}),
      },
      (res) => {
        answered = true;
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () => {
          try {
            const answer = new Headers();
            for (const [name, value] of Object.entries(res.headers))
              if (typeof value === "string") answer.set(name, value);
              else if (Array.isArray(value))
                for (const v of value) answer.append(name, v);
            const status = res.statusCode ?? 500;
            resolve(
              new Response(
                NULL_BODY.has(status) ? null : Buffer.concat(chunks),
                {
                  status,
                  headers: answer,
                },
              ),
            );
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    // Once the service has begun its answer, a broken upload behind it is not the error: the
    // answer is. A service that refuses and closes before its answer reaches here (seen with
    // large bodies) is reported as the network error it is, as fetch reports it.
    req.on("error", (e) => {
      if (!answered) reject(e);
    });
    // A body that ends before its length would leave the service waiting for the rest: the
    // request is ended as failed instead.
    let sent = 0;
    const body = Readable.fromWeb(source as never);
    body.on("data", (c: Buffer) => (sent += c.length));
    pipeline(body, req)
      .then(() => {
        if (sent !== length)
          req.destroy(
            new Error(`The body ended after ${sent} of ${length} bytes.`),
          );
      })
      .catch(() => {});
  });
};
