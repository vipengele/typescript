import type { Socket } from "node:net";
import { createTestSink, Logging } from "@vipengele/ts-core-observability/logger";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ServerRequest } from "../pipeline";
import { type ToFastifyOptions, toFastify } from "./index";
import { selfSigned } from "./tls.test-support";

type Handle = (request: ServerRequest) => Promise<Response>;

const sink = createTestSink();
const logger = Logging.createProvider((b) => b.ignoreEnvironment().addLevels({ "*": "info" }).addSink(sink)).logger("test");

const net = () => {
  const { process } = globalThis;
  return process.getBuiltinModule("node:net");
};

const apps: ReturnType<typeof toFastify>[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  sink.clear();
});

async function serve(handle: Handle, prepare?: (app: ReturnType<typeof toFastify>) => void) {
  const app = toFastify({ handle });
  apps.push(app);
  prepare?.(app);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as { port: number };
  return { app, port };
}

/** A connection that sends what is written as it is written, and keeps what arrives. */
function connect(port: number) {
  const socket: Socket = net().connect(port, "127.0.0.1");
  const connection = { socket, received: "", closed: false };
  socket.setEncoding("latin1");
  socket.on("data", (chunk) => {
    connection.received += chunk;
  });
  socket.on("error", () => {});
  socket.on("close", () => {
    connection.closed = true;
  });
  return connection;
}

const request = (line: string, ...headers: string[]) =>
  `${/ HTTP\/1\.\d$/.test(line) ? line : `${line} HTTP/1.1`}\r\n${["Host: localhost", ...headers].join("\r\n")}\r\n\r\n`;

/** Sends `text` and gives what arrives until the server closes the connection. */
async function exchange(port: number, text: string): Promise<string> {
  const connection = connect(port);
  connection.socket.write(text);
  await expect.poll(() => connection.closed).toBe(true);
  return connection.received;
}

const recorder = () => {
  const requests: ServerRequest[] = [];
  const handle: Handle = async (received) => {
    requests.push(received);
    return new Response("answer");
  };
  return { requests, handle };
};

describe("what reaches the server", () => {
  test.each([
    "/a%2Fb?q=%20",
    "/a/../b/%2e%2e/c",
    "/a\\b",
    "//other.example/x?",
    "/%zz",
    `/${"long".repeat(100)}`,
    "*",
    "http://acme.example/a/../b",
    "http://[bad",
  ])("the target %s is given as sent", async (sent) => {
    const { requests, handle } = recorder();
    const { port } = await serve(handle);

    const answered = await exchange(port, request(`GET ${sent}`, "Connection: close"));

    expect(answered).toMatch(/^HTTP\/1.1 200 /);
    expect(requests.map((received) => received.target)).toEqual([sent]);
  });

  test.each(["GET", "HEAD", "OPTIONS", "DELETE", "PROPFIND", "QUERY"])("the method %s", async (method) => {
    const { requests, handle } = recorder();
    const { port } = await serve(handle);

    await exchange(port, request(`${method} /`, "Connection: close"));

    expect(requests.map((received) => received.method)).toEqual([method]);
  });

  test("repeated header lines are seen as repeated", async () => {
    const { requests, handle } = recorder();
    const { port } = await serve(handle);

    await exchange(port, request("GET /", "Authorization: a", "Authorization: b", "Connection: close"));

    expect(requests[0]?.headers.get("authorization")).toBe("a, b");
    expect(requests[0]?.body).toBeNull();
  });

  test.each([
    ["Content-Type: ;;;", "Content-Length: 5", "hello"],
    ["Content-Type: application/json", "Content-Length: 5", "{bad}"],
    ["Content-Type: text/plain", "Transfer-Encoding: chunked", "5\r\nhello\r\n0\r\n\r\n"],
  ])("a body with %s and %s is given unparsed, and the connection is kept", async (type, framing, body) => {
    const { handle } = recorder();
    const texts: string[] = [];
    const { port } = await serve(async (received) => {
      texts.push(await new Response(received.body).text());
      return handle(received);
    });
    const connection = connect(port);

    connection.socket.write(`${request("POST /", type, framing)}${body}`);
    await expect.poll(() => connection.received).toContain("answer");
    connection.socket.write(request("GET /", "Connection: close"));
    await expect.poll(() => connection.closed).toBe(true);

    expect(texts[0]).toBe(framing.startsWith("Transfer") ? "hello" : body);
    expect(connection.received.match(/HTTP\/1.1 200/g)).toHaveLength(2);
  });

  test.each(
    [1010, 2100].flatMap((lines) => [
      [lines, "Transfer-Encoding: chunked", "5\r\nhello\r\n0\r\n\r\n"],
      [lines, "Content-Length: 5", "hello"],
    ]),
  )("a body framed after %i header lines by %s is read", async (lines, framing, body) => {
    const texts: string[] = [];
    const { port } = await serve(async (received) => {
      texts.push(await new Response(received.body).text());
      return new Response("answer");
    });
    const connection = connect(port);
    const short = Array<string>(lines as number).fill("a:b");

    connection.socket.write(`${request("POST /", ...short, framing as string, "Connection: close")}${body}`);
    await expect.poll(() => connection.closed).toBe(true);

    expect(connection.received).toMatch(/^HTTP\/1.1 200 /);
    expect(texts).toEqual(["hello"]);
  });

  test("hooks and routes added to the instance serve nothing, and onResponse sees the URL /", async () => {
    const { handle } = recorder();
    const hook = vi.fn(async () => {});
    const app = toFastify({ handle });
    apps.push(app);
    app.addHook("onRequest", hook);
    const answeredUrls: string[] = [];
    app.addHook("onResponse", async (received) => {
      answeredUrls.push(received.url);
    });
    app.get("/", async () => "route");

    const response = await app.inject({ method: "GET", url: "/sent" });

    expect(response.body).toBe("answer");
    expect(hook).not.toHaveBeenCalled();
    await expect.poll(() => answeredUrls).toEqual(["/"]);
  });
});

test("serves over TLS with Fastify's https option", async () => {
  const { key, cert } = selfSigned();
  const app = toFastify({ handle: async ({ body }) => new Response(await new Response(body).text()) }, { https: { key, cert } });
  apps.push(app);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as { port: number };
  const { process } = globalThis;
  const https = process.getBuiltinModule("node:https");

  const answered = await new Promise<string>((resolve, reject) => {
    const sent = https.request({ host: "127.0.0.1", port, method: "POST", ca: cert, agent: false }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        text += chunk;
      });
      response.on("end", () => resolve(`${response.statusCode} ${text}`));
    });
    sent.on("error", reject);
    sent.end("hello");
  });

  expect(answered).toBe("200 hello");
});

test("a refusal arrives over TLS after a long upload it leaves unread", async () => {
  const { key, cert } = selfSigned();
  const app = toFastify({ handle: async () => new Response("refused", { status: 413 }) }, { https: { key, cert } });
  apps.push(app);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as { port: number };
  const { process } = globalThis;
  const socket = process.getBuiltinModule("node:tls").connect({ host: "127.0.0.1", port, ca: cert });
  const size = 8 * 1024 * 1024;
  let received = "";
  let closed = false;
  socket.on("error", () => {});
  socket.on("close", () => {
    closed = true;
  });

  socket.write(`${request("POST /", `Content-Length: ${size}`, "Connection: close")}part`);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await new Promise((resolve) => socket.write("x".repeat(size - 4), resolve));
  socket.on("data", (chunk) => {
    received += chunk.toString("latin1");
  });
  await expect.poll(() => closed).toBe(true);

  expect(received).toMatch(/^HTTP\/1.1 413 [\s\S]*refused\r\n0\r\n\r\n$/);
});

test("an injected request with more unread than is discarded is answered", async () => {
  const app = toFastify({ handle: async () => new Response("refused", { status: 413 }) });
  apps.push(app);
  const ended = vi.fn();
  app.addHook("onResponse", async ({ raw }) => {
    vi.spyOn(raw, "destroy").mockImplementation(ended);
  });

  const response = await app.inject({ method: "POST", url: "/", payload: Buffer.alloc(17 * 1024 * 1024) });
  await expect.poll(() => ended.mock.calls.length).toBe(1);

  expect(response.statusCode).toBe(413);
  expect(response.body).toBe("refused");
});

test("an injected request whose unread body fails is answered", async () => {
  const { process } = globalThis;
  const { Readable } = process.getBuiltinModule("node:stream");
  const app = toFastify({ handle: async () => new Response("refused", { status: 413 }) });
  apps.push(app);
  const payload = new Readable({
    read() {
      this.destroy(new Error("broken"));
    },
  });

  const response = await app.inject({ method: "POST", url: "/", headers: { "transfer-encoding": "chunked" }, payload });
  await expect.poll(() => payload.destroyed).toBe(true);

  expect(response.statusCode).toBe(413);
  expect(response.body).toBe("refused");
});

describe("the answer", () => {
  test("carries the status and every header line of the response", async () => {
    const { port } = await serve(async () => {
      const headers = new Headers({ "X-One": "1" });
      headers.append("Set-Cookie", "a=1");
      headers.append("Set-Cookie", "b=2");
      return new Response(null, { status: 201, headers });
    });

    const answered = await exchange(port, request("GET /", "Connection: close"));

    expect(answered).toMatch(/^HTTP\/1.1 201 Created\r\n/);
    expect(answered).toContain("x-one: 1\r\n");
    expect(answered).toContain("set-cookie: a=1\r\n");
    expect(answered).toContain("set-cookie: b=2\r\n");
  });

  test("a body longer than its declared length leaves the next answer on the connection intact", async () => {
    let answers = 0;
    const { port } = await serve(async () => {
      answers += 1;
      return answers === 1
        ? new Response(new Blob(["longer than declared"]).stream(), { headers: { "Content-Length": "3" } })
        : new Response("next");
    });
    const connection = connect(port);

    connection.socket.write(request("GET /"));
    await expect.poll(() => connection.received).toContain("0\r\n\r\n");
    const first = connection.received.length;
    connection.socket.write(request("GET /", "Connection: close"));
    await expect.poll(() => connection.closed).toBe(true);

    expect(connection.received.slice(0, first)).not.toContain("content-length");
    expect(connection.received.slice(0, first)).toContain("longer than declared");
    expect(connection.received.slice(first)).toMatch(/^HTTP\/1.1 200 [\s\S]*next/);
  });

  test("the declared length of an answer without a body is kept", async () => {
    const { port } = await serve(async () => new Response(null, { headers: { "Content-Length": "20" } }));

    const answered = await exchange(port, request("HEAD /", "Connection: close"));

    expect(answered).toContain("content-length: 20\r\n");
  });

  test("a declared length on an answer without a body is not sent, and the next answer on the connection is intact", async () => {
    let answers = 0;
    const { port } = await serve(async () => {
      answers += 1;
      return answers === 1 ? new Response(null, { headers: { "Content-Length": "20" } }) : new Response("next");
    });
    const connection = connect(port);

    connection.socket.write(request("GET /"));
    await expect.poll(() => connection.received).toContain("\r\n\r\n");
    const first = connection.received.length;
    connection.socket.write(request("GET /", "Connection: close"));
    await expect.poll(() => connection.closed).toBe(true);

    expect(connection.received.slice(0, first)).toMatch(/\r\ncontent-length: 0\r\n/i);
    expect(connection.received.slice(first)).toMatch(/^HTTP\/1.1 200 [\s\S]*next/);
  });

  describe("over HTTP/1.0, to a body with a declared length", () => {
    const line = "GET / HTTP/1.0\r\nHost: localhost\r\n\r\n";
    const bodyAfter = (answered: string) => answered.slice(answered.indexOf("\r\n\r\n") + 4);
    const answering = (chunks: string[], headers: Record<string, string>, fails = false) =>
      serve(async () => {
        const left = chunks.map((chunk) => new TextEncoder().encode(chunk));
        const body = new ReadableStream({
          pull(controller) {
            const next = left.shift();
            if (next) {
              controller.enqueue(next);
            } else if (fails) {
              controller.error(new Error("broken"));
            } else {
              controller.close();
            }
          },
        });
        return new Response(body, { headers });
      });

    test("leaves the connection of a client that asks to keep it to the next answer", async () => {
      const { port } = await answering(["first", "second"], { "Content-Length": "11" });
      const connection = connect(port);

      connection.socket.write(line.replace("\r\n\r\n", "\r\nConnection: keep-alive\r\n\r\n"));
      await expect.poll(() => connection.received).toMatch(/firstsecond$/);
      connection.socket.write(line);
      await expect.poll(() => connection.closed).toBe(true);

      expect(connection.received.match(/HTTP\/1.1 200 OK\r\n[\s\S]*?\r\n\r\nfirstsecond/g)).toHaveLength(2);
    });

    test("states the length, and the connection is then closed", async () => {
      const { port } = await answering(["first", "second"], { "Content-Length": "11" });

      const answered = await exchange(port, line);

      expect(answered).toContain("content-length: 11\r\n");
      expect(bodyAfter(answered)).toBe("firstsecond");
    });

    test.each([
      ["fails part way", ["first"], true, "first"],
      ["is shorter", ["first"], false, "first"],
      ["is longer", ["first", "second", "third"], false, "firstsecond"],
    ])("is short of the length when the body %s", async (_, chunks, fails, received) => {
      const { port } = await answering(chunks, { "Content-Length": "12" }, fails);

      const answered = await exchange(port, line);

      expect(answered).toContain("content-length: 12\r\n");
      expect(received.startsWith(bodyAfter(answered))).toBe(true);
    });

    test.each([
      ["the body has a Content-Encoding", { "Content-Length": "3", "Content-Encoding": "gzip" }],
      ["the length is not a number", { "Content-Length": "3, 3" }],
      ["the length is past what a number holds", { "Content-Length": "9".repeat(30) }],
    ])("states no length and sends the body whole when %s", async (_, headers) => {
      const { port } = await answering(["first", "second"], headers);

      const answered = await exchange(port, line);

      expect(answered).not.toMatch(/content-length/i);
      expect(bodyAfter(answered)).toBe("firstsecond");
    });
  });

  test("a declared length on an answer without a body is not sent over HTTP/1.0", async () => {
    const { port } = await serve(async () => new Response(null, { headers: { "Content-Length": "20" } }));

    const answered = await exchange(port, "GET / HTTP/1.0\r\nHost: localhost\r\n\r\n");

    expect(answered).toMatch(/^HTTP\/1.1 200 /);
    expect(answered).not.toMatch(/content-length: 20/i);
  });

  test("a Transfer-Encoding header adds no chunk framing to an answer to HTTP/1.0", async () => {
    const { port } = await serve(async () => new Response("answer", { headers: { "Transfer-Encoding": "chunked" } }));

    const answered = await exchange(port, "GET / HTTP/1.0\r\nHost: localhost\r\n\r\n");

    expect(answered).not.toMatch(/transfer-encoding/i);
    expect(answered.slice(answered.indexOf("\r\n\r\n") + 4)).toBe("answer");
  });

  test("a Connection: close header of a response leaves the connection to be reused", async () => {
    const { port } = await serve(async () => new Response("answer", { headers: { Connection: "close" } }));
    const connection = connect(port);

    connection.socket.write(request("GET /"));
    await expect.poll(() => connection.received).toContain("0\r\n\r\n");
    connection.socket.write(request("GET /", "Connection: close"));
    await expect.poll(() => connection.closed).toBe(true);

    expect(connection.received.match(/HTTP\/1.1 200/g)).toHaveLength(2);
  });

  test.each(["HEAD / HTTP/1.1", "GET / HTTP/1.0"])("a Trailer header is left out of the answer to %s", async (line) => {
    const { port } = await serve(
      async ({ method }) => new Response(method === "HEAD" ? null : "answer", { headers: { Trailer: "Expires" } }),
    );

    const answered = await exchange(port, `${line}\r\nHost: localhost\r\nConnection: close\r\n\r\n`);

    expect(answered).toMatch(/^HTTP\/1.1 200 /);
    expect(answered).not.toMatch(/trailer/i);
    expect(await exchange(port, request("GET /", "Connection: close"))).toMatch(/^HTTP\/1.1 200 /);
  });

  test("a response with a header Node refuses is a 500 with none of its headers, its body cancelled", async () => {
    const cancel = vi.fn();
    const { port } = await serve(
      async () =>
        new Response(new ReadableStream({ cancel }), {
          headers: { "Content-Length": "6", "Set-Cookie": "a=1", "X-Bad": "\u0001" },
        }),
    );

    const answered = await exchange(port, request("GET /"));

    expect(answered).toMatch(/^HTTP\/1.1 500 /);
    expect(answered).not.toMatch(/set-cookie/i);
    expect(answered).not.toContain("content-length: 6");
    await expect.poll(() => cancel.mock.calls.length).toBe(1);
  });

  test("streams its body, the headers first", async () => {
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const { port } = await serve(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              body = controller;
            },
          }),
        ),
    );
    const connection = connect(port);
    connection.socket.write(request("GET /", "Connection: close"));

    await expect.poll(() => connection.received).toContain("\r\n\r\n");
    body.enqueue(new TextEncoder().encode("first"));
    await expect.poll(() => connection.received).toContain("first");
    body.enqueue(new TextEncoder().encode("second"));
    body.close();
    await expect.poll(() => connection.closed).toBe(true);

    expect(connection.received).toContain("second");
  });

  test("a client that disconnects cancels the body", async () => {
    const cancel = vi.fn();
    const { port } = await serve(async () => new Response(new ReadableStream({ cancel })));
    const connection = connect(port);
    connection.socket.write(request("GET /"));
    await expect.poll(() => connection.received).toContain("\r\n\r\n");

    connection.socket.destroy();

    await expect.poll(() => cancel.mock.calls.length).toBe(1);
  });

  test("a client gone before the answer has its body cancelled", async () => {
    const cancel = vi.fn();
    const handled = vi.fn();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { app, port } = await serve(async () => {
      handled();
      await held;
      return new Response(new ReadableStream({ cancel }));
    });
    const gone = vi.fn();
    app.server.on("connection", (socket) => socket.on("close", gone));
    const connection = connect(port);
    connection.socket.write(request("GET /"));
    await expect.poll(() => handled.mock.calls.length).toBe(1);

    connection.socket.destroy();
    await expect.poll(() => gone.mock.calls.length).toBe(1);
    release();

    await expect.poll(() => cancel.mock.calls.length).toBe(1);
  });

  test("a body that fails part way closes the connection", async () => {
    const { port } = await serve(
      async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new Error("broken"));
            },
          }),
        ),
    );

    const answered = await exchange(port, request("GET /"));

    expect(answered).toMatch(/^HTTP\/1.1 200 /);
    expect(answered).not.toContain("0\r\n\r\n");
  });

  describe.each([
    ["left unread", async () => {}],
    [
      "cancelled after its first bytes",
      async ({ body }: ServerRequest) => {
        const reader = body?.getReader();
        await reader?.read();
        await reader?.cancel();
      },
    ],
    [
      "cancelled while a read of it waits",
      async ({ body }: ServerRequest) => {
        const reader = body?.getReader();
        await reader?.read();
        void reader?.read();
        await reader?.cancel();
      },
    ],
  ])("to a request with its body %s", (_, read) => {
    const refuse: Handle = async (received) => {
      await read(received);
      return new Response("refused", { status: 413 });
    };
    const size = 8 * 1024 * 1024;

    /** Sends a body of `size` bytes whole before it reads anything, the last of it well after the answer. */
    async function upload(port: number, line = "POST /", ...headers: string[]) {
      const connection = connect(port);
      connection.socket.pause();
      connection.socket.write(`${request(line, `Content-Length: ${size}`, ...headers)}part`);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await new Promise((resolve) => connection.socket.write("x".repeat(size - 4), resolve));
      connection.socket.resume();
      return connection;
    }

    test("arrives whole after a long upload, and the connection is kept", async () => {
      const { port } = await serve(refuse);

      const connection = await upload(port);
      await expect.poll(() => connection.received).toMatch(/^HTTP\/1.1 413 [\s\S]*refused\r\n0\r\n\r\n$/);
      connection.socket.write(request("GET /", "Connection: close"));
      await expect.poll(() => connection.closed).toBe(true);

      expect(connection.received.match(/HTTP\/1.1 413/g)).toHaveLength(2);
    });

    test("arrives whole after a long upload that asks to close the connection, which is then closed", async () => {
      const { port } = await serve(refuse);

      const connection = await upload(port, "POST /", "Connection: close");
      await expect.poll(() => connection.closed).toBe(true);

      expect(connection.received).toMatch(/^HTTP\/1.1 413 [\s\S]*refused\r\n0\r\n\r\n$/);
    });

    test("arrives whole after a long upload over HTTP/1.0, and the connection is then closed", async () => {
      const { port } = await serve(refuse);

      const connection = await upload(port, "POST / HTTP/1.0");
      await expect.poll(() => connection.closed).toBe(true);

      expect(connection.received).toMatch(/^HTTP\/1.1 413 [\s\S]*\r\n\r\nrefused$/);
    });

    test("without a body arrives whole after a long upload over HTTP/1.0, and the connection is then closed", async () => {
      const { port } = await serve(async (received) => {
        await read(received);
        return new Response(null, { status: 401 });
      });

      const connection = await upload(port, "POST / HTTP/1.0", "Connection: keep-alive");
      await expect.poll(() => connection.closed).toBe(true);

      expect(connection.received).toMatch(/^HTTP\/1.1 401 [\s\S]*\r\n\r\n$/);
    });

    test("arrives whole after a long upload while the instance closes, and the connection is then closed", async () => {
      let release!: () => void;
      const { app, port } = await serve(refuse, (created) => {
        created.addHook(
          "preClose",
          () =>
            new Promise<void>((resolve) => {
              release = resolve;
            }),
        );
      });
      const closed = app.close();
      await expect.poll(() => release).toBeDefined();

      const connection = await upload(port);
      await expect.poll(() => connection.closed).toBe(true);
      release();
      await closed;

      expect(connection.received).toMatch(/^HTTP\/1.1 413 [\s\S]*refused\r\n0\r\n\r\n$/);
      expect(connection.received).toMatch(/\r\nconnection: close\r\n/i);
    });

    test("arrives whole after a long upload when it is the 500 of a server that rejects", async () => {
      const { port } = await serve(async (received) => {
        await read(received);
        throw new Error("rejected");
      });

      const connection = await upload(port);
      await expect.poll(() => connection.closed).toBe(true);

      expect(connection.received).toMatch(/^HTTP\/1.1 500 [\s\S]*\r\n\r\n/);
    });

    test("is followed by the close of the connection at the time limit when the upload stalls", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { port } = await serve(refuse);
        const connection = connect(port);
        connection.socket.write(`${request("POST /", "Content-Length: 1000")}part`);
        await expect.poll(() => connection.received).toMatch(/^HTTP\/1.1 413 [\s\S]*refused\r\n0\r\n\r\n$/);

        // Bytes that keep coming do not extend the limit.
        await vi.advanceTimersByTimeAsync(4_900);
        connection.socket.write("more");
        expect(connection.closed).toBe(false);
        await vi.advanceTimersByTimeAsync(100);

        await expect.poll(() => connection.closed).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    test("is followed by the close of the connection once too much of the body has arrived", async () => {
      const { app, port } = await serve(refuse);
      let arrived = () => 0;
      app.server.on("connection", (socket: Socket) => {
        arrived = () => socket.bytesRead;
      });
      const connection = connect(port);
      const chunk = "x".repeat(1024 * 1024);
      connection.socket.write(request("POST /", `Content-Length: ${1024 ** 3}`));
      const send = () => connection.socket.write(chunk, (error) => error || send());

      send();
      await expect.poll(() => connection.closed, { timeout: 4_000 }).toBe(true);

      expect(arrived()).toBeGreaterThan(16 * 1024 * 1024);
      expect(arrived()).toBeLessThan(18 * 1024 * 1024);
    });
  });

  test.each([
    ["HTTP/1.1", "second\r\n0\r\n\r\n"],
    ["HTTP/1.0", "\r\n\r\nfirstsecond"],
  ])("streams the request body it is made of whole over %s", async (version, end) => {
    const { port } = await serve(async ({ body }) => new Response(body));
    const connection = connect(port);

    connection.socket.write(`${request(`POST / ${version}`, "Content-Length: 11", "Connection: close")}first`);
    await expect.poll(() => connection.received).toContain("first");
    connection.socket.write("second");
    await expect.poll(() => connection.closed).toBe(true);

    expect(connection.received).toContain(end);
  });

  test("a client that disconnects in mid-body fails the read", async () => {
    const failed = vi.fn();
    const started = vi.fn();
    const { port } = await serve(async (received) => {
      started();
      await new Response(received.body).text().catch(failed);
      return new Response();
    });
    const connection = connect(port);
    connection.socket.write(`${request("POST /", "Content-Length: 1000")}part`);
    await expect.poll(() => started.mock.calls.length).toBe(1);

    connection.socket.destroy();

    await expect.poll(() => failed.mock.calls.length).toBe(1);
  });

  test("a server that rejects is answered 500 without its error", async () => {
    const { port } = await serve(async () => {
      throw new Error("secret");
    });

    const answered = await exchange(port, request("GET /"));

    expect(answered).toMatch(/^HTTP\/1.1 500 /);
    expect(answered).not.toContain("secret");
  });

  test("a response whose body is locked is a 500 with none of its headers", async () => {
    const response = new Response("locked", { headers: { "Set-Cookie": "a=1" } });
    response.body?.getReader();
    const { port } = await serve(async () => response);

    const answered = await exchange(port, request("GET /"));

    expect(answered).toMatch(/^HTTP\/1.1 500 /);
    expect(answered).not.toMatch(/locked|set-cookie/i);
  });

  test("a request that arrives while the instance closes is the server's", async () => {
    const { handle } = recorder();
    let release!: () => void;
    const { app, port } = await serve(handle, (created) => {
      created.addHook(
        "preClose",
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
    });
    const connection = connect(port);
    const closed = app.close();
    await expect.poll(() => release).toBeDefined();

    connection.socket.write(request("GET /"));
    await expect.poll(() => connection.received).toContain("answer");
    release();
    await closed;

    expect(connection.received).toMatch(/^HTTP\/1.1 200 /);
  });
});

describe("a failure to answer", () => {
  const secret = "Bearer s3cr3t-token";
  const failure = () => Object.assign(new Error("upstream failed"), { config: { headers: { authorization: secret } } });

  /** A served `handle` whose adapter writes to `sink`, and everything Fastify's own logger writes. */
  async function serveLogged(handle: Handle, options?: ToFastifyOptions) {
    const written: string[] = [];
    const app = toFastify(
      { handle, definition: { logger } },
      { ...options, logger: { level: "trace", stream: { write: (line: string) => written.push(line) } } },
    );
    apps.push(app);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as { port: number };
    return { app, port, written };
  }

  const failing = (error: Error) =>
    new ReadableStream({
      pull(controller) {
        controller.error(error);
      },
    });

  test.each([
    ["client error", "GET /a b", []],
    ["client header_overflow", "GET /", [`X-Long: ${"a".repeat(17_000)}`]],
  ])("Fastify's %s record holds nothing of the request's bytes", async (message, line, headers) => {
    const { port, written } = await serveLogged(recorder().handle);

    await exchange(port, request(line, `Authorization: ${secret}`, ...headers));
    await expect.poll(() => written.join("")).toContain(message);

    expect(written.join("")).not.toContain("rawPacket");
    expect(written.join("")).not.toContain("s3cr3t");
    expect(written.join("")).not.toContain([...Buffer.from(secret)].join(","));
  });

  test("an application's clientErrorHandler is given the error as Node made it", async () => {
    const errors: Error[] = [];
    const app = toFastify(
      { handle: recorder().handle, definition: { logger } },
      {
        clientErrorHandler: (error, socket) => {
          errors.push(error);
          socket.destroy();
        },
      },
    );
    apps.push(app);
    await app.listen({ port: 0, host: "127.0.0.1" });

    await exchange((app.server.address() as { port: number }).port, request("GET /a b"));

    await expect.poll(() => errors[0]).toHaveProperty("rawPacket");
  });

  test("a body that fails is an error record with the Request ID, its secrets redacted and nothing in Fastify's log", async () => {
    const { port, written } = await serveLogged(async () => new Response(failing(failure()), { headers: { "X-Request-Id": "request-1" } }));

    await exchange(port, request("GET /"));
    await expect.poll(() => sink.records).toHaveLength(1);

    const [record] = sink.records;
    expect(record).toMatchObject({ level: "error", message: "response body not sent whole" });
    expect(JSON.stringify(record)).toContain("request-1");
    expect(JSON.stringify(record)).toContain("upstream failed");
    expect(JSON.stringify(record)).not.toContain("s3cr3t");
    expect(written.join("")).toContain("incoming request");
    expect(written.join("")).not.toMatch(/s3cr3t|upstream failed/);
  });

  test("an application's clientErrorHandler is not given the error of a body that fails", async () => {
    const error = failure();
    const errors: Error[] = [];
    const { port, written } = await serveLogged(async () => new Response(failing(error)), {
      clientErrorHandler(this: FastifyInstance, given, socket) {
        errors.push(given);
        this.log.info({ err: given }, "client error");
        socket.destroy();
      },
    });

    // Resolves only once the connection is closed.
    await exchange(port, request("GET /"));
    await expect.poll(() => sink.records).toHaveLength(1);

    expect(errors).not.toContain(error);
    expect(written.join("")).not.toMatch(/s3cr3t|upstream failed/);
    expect(sink.records[0]).toMatchObject({ level: "error", message: "response body not sent whole" });
    expect(JSON.stringify(sink.records[0])).toContain("upstream failed");
    expect(JSON.stringify(sink.records[0])).not.toContain("s3cr3t");
  });

  test("a rejecting handle is an error record, its secrets redacted and nothing in Fastify's log", async () => {
    const { port, written } = await serveLogged(async () => {
      throw Object.assign(new Error("rejected"), { authorization: secret });
    });

    await exchange(port, request("GET /"));
    await expect.poll(() => sink.records).toHaveLength(1);

    const [record] = sink.records;
    expect(record).toMatchObject({ level: "error", message: "request not answered" });
    expect(JSON.stringify(record)).toContain("rejected");
    expect(JSON.stringify(record)).not.toContain("s3cr3t");
    expect(written.join("")).not.toMatch(/s3cr3t|rejected/);
  });

  test("a client that disconnects is an info record", async () => {
    const { port } = await serveLogged(async () => new Response(new ReadableStream()));
    const connection = connect(port);
    connection.socket.write(request("GET /"));
    await expect.poll(() => connection.received).toContain("\r\n\r\n");

    connection.socket.destroy();

    await expect.poll(() => sink.records).toHaveLength(1);
    expect(sink.records[0]).toMatchObject({ level: "info", message: "response body not sent whole" });
  });

  test.each([
    [
      "a Node stream destroyed without an error",
      () => {
        const { process } = globalThis;
        const { Readable } = process.getBuiltinModule("node:stream");
        const readable = new Readable({ read() {} });
        readable.push("part");
        setImmediate(() => readable.destroy());
        // The DOM types leave `from` out.
        return (ReadableStream as unknown as { from(source: AsyncIterable<unknown>): ReadableStream }).from(readable);
      },
    ],
    [
      "a stream errored with no reason",
      () =>
        new ReadableStream({
          pull(controller) {
            controller.error();
          },
        }),
    ],
  ])("a body that is %s, the client still there, is an error record", async (_, body) => {
    const { port } = await serveLogged(async () => new Response(body()));

    await exchange(port, request("GET /"));
    await expect.poll(() => sink.records).toHaveLength(1);

    expect(sink.records[0]).toMatchObject({ level: "error", message: "response body not sent whole" });
  });

  test("a client that disconnects with the answer sent and the rest of its body to come leaves no record", async () => {
    const { app, port } = await serveLogged(async () => new Response("refused", { status: 413 }));
    const gone = vi.fn();
    app.server.on("connection", (socket) => socket.on("close", gone));
    const connection = connect(port);
    connection.socket.write(`${request("POST / HTTP/1.0", "Content-Length: 1000")}part`);
    await expect.poll(() => connection.received).toContain("refused");

    connection.socket.destroy();

    await expect.poll(() => gone.mock.calls.length).toBe(1);
    expect(sink.records).toEqual([]);
  });

  test("a body shorter than the length stated over HTTP/1.0 is an error record", async () => {
    const { port } = await serveLogged(async () => new Response("short", { headers: { "Content-Length": "6" } }));

    await exchange(port, "GET / HTTP/1.0\r\nHost: localhost\r\n\r\n");
    await expect.poll(() => sink.records).toHaveLength(1);

    expect(sink.records[0]).toMatchObject({ level: "error", message: "response body not sent whole" });
    expect(JSON.stringify(sink.records[0])).toContain("shorter than its Content-Length");
  });
});
