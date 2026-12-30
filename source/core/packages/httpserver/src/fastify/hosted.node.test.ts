import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import { Host, type NodeHost, type Service, type ShutdownSignal } from "@vipengele/ts-core-host";
import { createTestSink, Logging } from "@vipengele/ts-core-observability/logger";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import { type HttpResponse, HttpServer, isHttpServerConfigError } from "../index";
import type { HostedService } from "./hosted-service";
import { type FastifyBuilder, fastifyBuilder, type ToFastifyOptions } from "./index";
import { selfSigned } from "./tls.test-support";

const { process } = globalThis;
const { createServer } = process.getBuiltinModule("node:http");
const net = process.getBuiltinModule("node:net");
const tls = process.getBuiltinModule("node:tls");

const LOCAL = { port: 0, host: "127.0.0.1" };

const BYTES = { headers: { "Content-Type": "application/octet-stream" } };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

type Answer = () => Promise<HttpResponse | Response>;

const serverOf = (answer: Answer = async () => ({ body: "answer" })) =>
  HttpServer.builder()
    .documents({
      openapi: "3.1.0",
      info: { title: "t", version: "1" },
      paths: {
        "/": {
          get: {
            operationId: "read",
            responses: { default: { description: "any", content: { "application/json": {}, "application/octet-stream": {} } } },
          },
        },
        "/upload": {
          post: {
            operationId: "upload",
            requestBody: { content: { "application/octet-stream": {} } },
            responses: { default: { description: "any", content: { "application/json": {} } } },
          },
        },
      },
    })
    .handler("GET", "/", answer)
    .handler("POST", "/upload", answer);

/** A Host whose signals are sent by hand and whose records are kept. */
function hostWith({ gracePeriodMs = 5_000 }: { gracePeriodMs?: number } = {}) {
  const listeners = new Map<ShutdownSignal, () => void>();
  const sink = createTestSink();
  const host = Host.create({
    default: false,
    defaults: {},
    envPrefix: "",
    env: {},
    args: [],
    gracePeriodMs,
    signals: { on: (signal, listener) => listeners.set(signal, listener), off: (signal) => listeners.delete(signal) },
    logging: (builder) => builder.addSink(sink),
  });
  return { host, sink, terminate: () => listeners.get("SIGTERM")?.() };
}

const portOf = (app: FastifyInstance) => (app.server.address() as { port: number }).port;

/** Runs a hosted server until its port is bound. */
async function run(answer?: Answer, setUp: { gracePeriodMs?: number; options?: ToFastifyOptions; host?: string } = {}) {
  const hosting = hostWith(setUp);
  const app = fastifyBuilder(serverOf(answer).build(), setUp.options)
    .hostedBy(hosting.host)
    .listen({ ...LOCAL, host: setUp.host ?? LOCAL.host })
    .build();
  const outcome = { settled: false };
  const running = hosting.host.run().finally(() => {
    outcome.settled = true;
  });
  running.catch(() => undefined);
  cleanups.push(() => app.server.closeAllConnections());
  await expect.poll(() => app.server.listening).toBe(true);
  return { ...hosting, app, running, outcome, port: portOf(app) };
}

/** Keeps what arrives on `socket`. */
function keep<T extends Socket>(socket: T) {
  const connection = { socket, received: "", closed: false };
  socket.setEncoding("latin1");
  socket.on("data", (chunk) => {
    connection.received += chunk;
  });
  socket.on("error", () => undefined);
  socket.on("close", () => {
    connection.closed = true;
  });
  cleanups.push(() => socket.destroy());
  return connection;
}

const connect = (port: number) => keep(net.connect(port, "127.0.0.1"));
/** A connection to `host` from `localPort`, or from a free port that a second connection can share. */
const connectFrom = (localPort: number, port: number, host: string) =>
  keep(net.connect({ port, host, localAddress: "127.0.0.1", localPort }));
const GET = "GET / HTTP/1.1\r\nHost: localhost\r\n\r\n";
const answersIn = (received: string) => received.match(/HTTP\/1\.1 200 /g)?.length ?? 0;

const refused = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.on("error", () => resolve(true));
    socket.on("connect", () => {
      socket.destroy();
      resolve(false);
    });
  });

/** An answer that waits for `release`, and how many requests wait for one. */
function held() {
  const waiting: ((answer: HttpResponse) => void)[] = [];
  return {
    waiting,
    answer: () =>
      new Promise<HttpResponse>((resolve) => {
        waiting.push(resolve);
      }),
    release: () => waiting.splice(0).map((resolve) => resolve({ body: "late" })),
  };
}

/** Lets the bytes sent to a connection be read by the server. */
const arrive = () => new Promise((resolve) => setTimeout(resolve, 50));

/**
 * For the close of a connection after requests were dropped by the hundreds. Node aborts them all in one turn, each with
 * an error whose stack Vitest maps, and under load that turn outlasts the second a poll has by default.
 */
const MANY_DROPPED = { timeout: 10_000 };

const caught = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
};

describe("a hosted server that is told to stop", () => {
  test("answers the request in flight, closes the idle connections and refuses new ones", async () => {
    const { waiting, answer, release } = held();
    const { terminate, running, port, outcome } = await run(answer);
    const idle = connect(port);
    idle.socket.write(GET);
    await expect.poll(() => waiting.length).toBe(1);
    release();
    await expect.poll(() => idle.received).toContain("late");
    const silent = connect(port);
    const busy = connect(port);
    busy.socket.write(GET);
    await expect.poll(() => waiting.length).toBe(1);

    terminate();

    await expect.poll(() => idle.closed && silent.closed).toBe(true);
    expect(await refused(port)).toBe(true);
    expect([busy.closed, outcome.settled]).toEqual([false, false]);
    release();
    await running;
    await expect.poll(() => busy.closed).toBe(true);
    expect(busy.received).toMatch(/^HTTP\/1\.1 200 [\s\S]*"late"\r\n0\r\n\r\n$/);
  });

  test("closes a keep-alive connection once the answer whose headers were sent before the stop has ended", async () => {
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller;
      },
    });
    const { terminate, running, port } = await run(async () => new Response(stream, BYTES));
    const streamed = connect(port);
    streamed.socket.write(GET);
    await expect.poll(() => streamed.received).toContain("200 OK");

    terminate();
    await arrive();
    body.enqueue(new TextEncoder().encode("the rest"));
    body.close();
    await running;

    await expect.poll(() => streamed.closed).toBe(true);
    expect(streamed.received).toMatch(/connection: keep-alive[\s\S]*the rest\r\n0\r\n\r\n$/i);
  });

  test("says `Connection: close` in an answer held over the stop", async () => {
    const { waiting, answer, release } = held();
    const { terminate, running, port } = await run(answer);
    const busy = connect(port);
    busy.socket.write(GET);
    await expect.poll(() => waiting.length).toBe(1);

    terminate();
    await arrive();
    release();
    await running;

    await expect.poll(() => busy.closed).toBe(true);
    expect(busy.received).toMatch(/^connection: close\r$/im);
    expect(busy.received).not.toMatch(/keep-alive/i);
  });

  test("answers both of two requests pipelined before the stop, and only the last says `Connection: close`", async () => {
    const { waiting, answer, release } = held();
    const { terminate, running, port } = await run(answer);
    const pipelined = connect(port);
    pipelined.socket.write(GET + GET);
    await expect.poll(() => waiting.length).toBe(2);

    terminate();
    await arrive();
    const [first] = waiting.splice(0, 1);
    first?.({ body: "first" });
    await expect.poll(() => pipelined.received).toContain("first");
    expect(pipelined.received).not.toMatch(/connection: close/i);
    await arrive();
    expect(pipelined.closed).toBe(false);
    release();
    await running;

    await expect.poll(() => pipelined.closed).toBe(true);
    expect(answersIn(pipelined.received)).toBe(2);
    expect(pipelined.received).toMatch(/"first"[\s\S]*connection: close[\s\S]*"late"\r\n0\r\n\r\n$/i);
  });

  test("runs no request sent after the stop, and stops although the client keeps sending", async () => {
    const { waiting, answer, release } = held();
    const handler = vi.fn(answer);
    const { terminate, running, port } = await run(handler);
    const busy = connect(port);
    busy.socket.write(GET);
    await expect.poll(() => waiting.length).toBe(1);

    terminate();
    await arrive();
    const sending = setInterval(() => busy.socket.write(GET), 5);
    cleanups.push(() => clearInterval(sending));
    await arrive();
    release();
    await running;

    await expect.poll(() => busy.closed).toBe(true);
    expect(handler).toHaveBeenCalledOnce();
    expect(answersIn(busy.received)).toBe(1);
    expect(busy.received).toMatch(/^connection: close\r$/im);
  });

  test("runs none of many requests pipelined after the stop behind an answer that has begun", async () => {
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller;
      },
    });
    const handler = vi.fn(async () => new Response(stream, BYTES));
    const { terminate, running, port } = await run(handler);
    const streamed = connect(port);
    streamed.socket.write(GET);
    await expect.poll(() => streamed.received).toContain("200 OK");

    terminate();
    await arrive();
    const upload = "POST /upload HTTP/1.1\r\nHost: localhost\r\nContent-Length: 4\r\n\r\nbody";
    streamed.socket.write(GET.repeat(500) + upload.repeat(500));
    await arrive();
    body.enqueue(new TextEncoder().encode("the rest"));
    body.close();
    await running;

    await expect.poll(() => streamed.closed, MANY_DROPPED).toBe(true);
    expect(handler).toHaveBeenCalledOnce();
    expect(answersIn(streamed.received)).toBe(1);
    expect(streamed.received).toMatch(/the rest\r\n0\r\n\r\n$/);
  });

  test("stops reading a connection whose client keeps sending after the stop, and still answers what it held", async () => {
    const { waiting, answer, release } = held();
    const { app, terminate, running, port } = await run(answer);
    const serving: Socket[] = [];
    app.server.on("connection", (socket: Socket) => serving.push(socket));
    const flooding = connect(port);
    flooding.socket.write(GET);
    await expect.poll(() => waiting.length).toBe(1);
    const quiet = connect(port);
    // Its body ends in the same bytes as the late request behind it.
    const size = 256 * 1024;
    quiet.socket.write(
      `POST /upload HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/octet-stream\r\nContent-Length: ${size}\r\n\r\n`,
    );
    quiet.socket.write(Buffer.alloc(size - 1));
    // The stop closes a connection of which nothing has been read. The headers take the count over `size`.
    await expect.poll(() => serving[1]?.bytesRead).toBeGreaterThan(size);

    terminate();
    await arrive();
    quiet.socket.write(`x${GET}`);
    const flood = GET.repeat(Math.ceil((32 * 1024 * 1024) / GET.length));
    flooding.socket.write(flood);
    await expect.poll(() => waiting.length).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(serving[0]?.bytesRead).toBeLessThan(1024 * 1024);
    expect([flooding.closed, quiet.closed]).toEqual([false, false]);
    release();
    await running;
    await expect.poll(() => [flooding.closed, quiet.closed], MANY_DROPPED).toEqual([true, true]);
    expect(answersIn(quiet.received)).toBe(1);
    expect(quiet.received).toMatch(/connection: close[\s\S]*"late"\r\n0\r\n\r\n$/i);
  });

  test("tells apart two connections from one port of the client to two addresses of the server", async () => {
    const { waiting, answer, release } = held();
    const { terminate, running, port } = await run(answer, { host: "0.0.0.0" });
    const busy = connectFrom(0, port, "127.0.0.1");
    busy.socket.write(GET);
    await expect.poll(() => waiting.length).toBe(1);
    const partial = connectFrom(busy.socket.localPort as number, port, "127.0.0.2");
    partial.socket.write("GET / HTTP/1.1\r\nHost: local");
    await expect.poll(() => partial.socket.readyState).toBe("open");
    await arrive();

    terminate();

    await expect.poll(() => partial.closed).toBe(true);
    expect([busy.closed, partial.received]).toEqual([false, ""]);
    release();
    await running;
    await expect.poll(() => busy.closed).toBe(true);
    expect(busy.received).toContain("late");
  });

  test("waits for the rest of a body that is still arriving after its early refusal", async () => {
    const { app, terminate, running, outcome, port } = await run();
    const refusedEarly = connect(port);
    const size = 2 * 1024 * 1024;
    refusedEarly.socket.write(
      `POST /upload HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/octet-stream\r\nContent-Length: ${size}\r\n\r\n`,
    );
    await expect.poll(() => refusedEarly.received).toContain("HTTP/1.1 413 ");
    refusedEarly.socket.write(Buffer.alloc(size / 2));
    await arrive();

    terminate();
    await expect.poll(() => app.server.listening).toBe(false);
    await arrive();
    expect([refusedEarly.closed, outcome.settled]).toEqual([false, false]);
    refusedEarly.socket.write(Buffer.alloc(size / 2));
    await running;

    await expect.poll(() => refusedEarly.closed).toBe(true);
  });

  test("closes a request whose headers have arrived only in part, unanswered", async () => {
    const { terminate, running, port } = await run();
    const partial = connect(port);
    partial.socket.write("GET / HTTP/1.1\r\nHost: local");
    await arrive();

    terminate();
    await running;

    await expect.poll(() => partial.closed).toBe(true);
    expect(partial.received).toBe("");
  });

  test("sends a large answer whole to a client that reads only after the stop", async () => {
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller;
      },
    });
    const { app, terminate, running, outcome, port } = await run(async () => new Response(stream, BYTES));
    let serving: Socket | undefined;
    app.server.once("connection", (socket: Socket) => {
      serving = socket;
    });
    const slow = net.connect(port, "127.0.0.1");
    cleanups.push(() => slow.destroy());
    slow.pause();
    slow.write(GET);
    // Until the system takes no more: the answer has then ended with its last chunk still to be written.
    let size = 0;
    while (!serving?.writableLength) {
      body.enqueue(new Uint8Array(16 * 1024));
      size += 16 * 1024;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    body.close();
    await arrive();
    expect(serving.writableLength).toBeGreaterThan(0);

    terminate();
    await expect.poll(() => app.server.listening).toBe(false);
    await arrive();
    expect(outcome.settled).toBe(false);
    let received = 0;
    let tail = "";
    slow.on("data", (chunk) => {
      received += chunk.length;
      tail = (tail + chunk.toString("latin1")).slice(-5);
    });
    const ended = new Promise((resolve, reject) => slow.on("end", resolve).on("error", reject));
    slow.resume();
    await running;
    await ended;

    expect(received).toBeGreaterThan(size);
    expect(tail).toBe("0\r\n\r\n");
  });

  test("cuts the request in flight with `forceCloseConnections`", async () => {
    const { waiting, answer } = held();
    const { terminate, running, port } = await run(answer, { options: { forceCloseConnections: true } });
    const busy = connect(port);
    busy.socket.write(GET);
    await expect.poll(() => waiting.length).toBe(1);

    terminate();
    await running;

    await expect.poll(() => busy.closed).toBe(true);
    expect(busy.received).toBe("");
  });

  test("ends an endless request when the grace period is over", async () => {
    const { app, terminate, running, port } = await run(() => new Promise(() => undefined), { gracePeriodMs: 200 });
    const endless = connect(port);
    endless.socket.write(GET);
    await arrive();

    terminate();

    await expect(running).rejects.toMatchObject({ code: "host.grace-expired" });
    await expect.poll(() => endless.closed).toBe(true);
    expect([endless.received, app.server.listening]).toEqual(["", false]);
  });
});

describe("over TLS", () => {
  const { key, cert } = selfSigned();
  const secure = (port: number) => keep<TLSSocket>(tls.connect({ port, host: "127.0.0.1", ca: cert }));

  test("answers the request in flight and closes the connections without one", async () => {
    const { waiting, answer, release } = held();
    const { terminate, running, port } = await run(answer, { options: { https: { key, cert } } });
    const idle = secure(port);
    idle.socket.write(GET);
    await expect.poll(() => waiting.length).toBe(1);
    release();
    await expect.poll(() => idle.received).toContain("late");
    const [busy, silent, bare] = [secure(port), secure(port), connect(port)];
    await expect.poll(() => silent.socket.authorized).toBe(true);
    busy.socket.write(GET);
    await expect.poll(() => waiting.length).toBe(1);

    terminate();

    await expect.poll(() => idle.closed && silent.closed && bare.closed).toBe(true);
    expect(busy.closed).toBe(false);
    release();
    await running;
    await expect.poll(() => busy.closed).toBe(true);
    expect(busy.received).toContain("late");
  });

  test("tells apart two connections from one port of the client to two addresses of the server", async () => {
    const { waiting, answer, release } = held();
    const { terminate, running, port } = await run(answer, { host: "0.0.0.0", options: { https: { key, cert } } });
    const under = connectFrom(0, port, "127.0.0.1");
    await expect.poll(() => under.socket.readyState).toBe("open");
    await arrive();
    const handshaking = connectFrom(under.socket.localPort as number, port, "127.0.0.2");
    await expect.poll(() => handshaking.socket.readyState).toBe("open");
    await arrive();
    const busy = keep<TLSSocket>(tls.connect({ socket: under.socket, host: "127.0.0.1", ca: cert }));
    busy.socket.write(GET);
    await expect.poll(() => waiting.length).toBe(1);

    terminate();

    await expect.poll(() => handshaking.closed).toBe(true);
    expect(busy.closed).toBe(false);
    release();
    await running;
    await expect.poll(() => busy.closed).toBe(true);
    expect(busy.received).toContain("late");
  });

  test("answers the request in flight of a client that reused its port before its old connection was seen to close", async () => {
    const { waiting, answer, release } = held();
    const { app, terminate, running, port } = await run(answer, { options: { https: { key, cert } } });
    // Tracked under the addresses of the connection that follows it, and closed after that one is tracked.
    const old = new net.Socket();
    app.server.prependOnceListener("connection", ({ remoteAddress, remotePort, localAddress, localPort }: Socket) => {
      for (const [name, value] of Object.entries({ remoteAddress, remotePort, localAddress, localPort })) {
        Object.defineProperty(old, name, { value });
      }
      app.server.emit("connection", old);
      process.nextTick(() => old.destroy());
    });
    const busy = secure(port);
    busy.socket.write(GET);
    await expect.poll(() => waiting.length).toBe(1);

    terminate();
    await arrive();
    expect([old.destroyed, busy.closed]).toEqual([true, false]);
    release();
    await running;

    await expect.poll(() => busy.closed).toBe(true);
    expect(busy.received).toContain("late");
  });

  test("closes a connection amid its handshake", async () => {
    const { terminate, running, port } = await run(undefined, { options: { https: { key, cert } } });
    const handshaking = connect(port);
    handshaking.socket.write(Buffer.from([0x16, 0x03, 0x01, 0x01, 0x00]));
    await arrive();

    terminate();
    await running;

    await expect.poll(() => handshaking.closed).toBe(true);
  });

  test("closes every connection when the stop is forced, one amid its handshake too", async () => {
    const { terminate, running, port } = await run(() => new Promise(() => undefined), {
      gracePeriodMs: 200,
      options: { https: { key, cert } },
    });
    const [busy, handshaking] = [secure(port), connect(port)];
    busy.socket.write(GET);
    handshaking.socket.write(Buffer.from([0x16, 0x03, 0x01, 0x01, 0x00]));
    await arrive();

    terminate();

    await expect(running).rejects.toMatchObject({ code: "host.grace-expired" });
    await expect.poll(() => [busy.closed, handshaking.closed]).toEqual([true, true]);
  });
});

describe("the service", () => {
  /** The service `build` adds to a Host, for the test to call as a Host does. */
  function service(prepare?: (app: FastifyInstance) => void, address = LOCAL, options?: ToFastifyOptions) {
    const { host } = hostWith();
    const add = vi.spyOn(host, "add");
    const app = fastifyBuilder(serverOf().build(), options).hostedBy(host).listen(address).build();
    prepare?.(app);
    const [added] = add.mock.calls[0] ?? [];
    if (added === undefined) {
      throw new Error("no service was added");
    }
    return { app, service: added, root: host.executionContext() };
  }
  const never = new AbortController().signal;

  test("is named http, is ready once the port is bound and is done once closed", async () => {
    const { app, service: http, root } = service();
    expect(http.name).toBe("http");

    await http.start(root);
    const port = portOf(app);
    expect(await refused(port)).toBe(false);
    await http.stop(never);

    await expect(http.done).resolves.toBeUndefined();
    expect(await refused(port)).toBe(true);
  });

  test("listens on localhost unless given a host", async () => {
    const { app, service: http, root } = service(undefined, { port: 0 } as typeof LOCAL);

    await http.start(root);

    expect(["127.0.0.1", "::1"]).toContain((app.server.address() as { address: string }).address);
    await http.stop(never);
  });

  test("stopped before it has begun to bind leaves the port closed", async () => {
    let preparing = false;
    const {
      app,
      service: http,
      root,
    } = service((instance) => {
      instance.addHook("onReady", async () => {
        preparing = true;
        await arrive();
      });
    });

    const started = http.start(root);
    const refusal = expect(started).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitUntil(() => preparing);
    await http.stop(never);

    await http.done;
    await refusal;
    expect(app.server.listening).toBe(false);
  });

  test("stopped with `forced` already aborted while the port is being bound leaves it closed", async () => {
    const { app, service: http, root } = service();
    const listening = vi.fn();
    app.server.on("listening", listening);
    let stopped: Promise<void> | undefined;
    const { listen } = app.server;
    app.server.listen = ((...args: Parameters<typeof listen>) => {
      stopped = http.stop(AbortSignal.abort());
      return listen.apply(app.server, args);
    }) as typeof listen;

    await http.start(root);
    await stopped;

    await http.done;
    expect(listening).toHaveBeenCalledOnce();
    expect(app.server.listening).toBe(false);
  });

  test("stopped while it fails to bind a port in use settles all the same", async () => {
    const taken = await run();
    const { app, service: http, root } = service(undefined, { ...LOCAL, port: taken.port });
    const listen = vi.spyOn(app.server, "listen");

    let stopped: Promise<void> | undefined;
    listen.mockImplementationOnce((...args) => {
      stopped = http.stop(never);
      return listen.apply(app.server, args);
    });

    await expect(http.start(root)).rejects.toMatchObject({ code: "EADDRINUSE" });
    await stopped;
    await http.done;
    taken.terminate();
    await taken.running;
  });

  test("stopped at once after its start leaves the port closed", async () => {
    const { app, service: http, root } = service();

    const refusal = expect(http.start(root)).rejects.toMatchObject({ name: "AbortError" });
    await http.stop(AbortSignal.abort());

    await http.done;
    await refusal;
    expect(app.server.listening).toBe(false);
  });

  test("stopped with `forced` already aborted cuts what is in flight", async () => {
    const { app, service: http, root } = service();
    await http.start(root);
    const partial = connect(portOf(app));
    partial.socket.write("GET / HTTP/1.1\r\n");
    await arrive();

    await http.stop(AbortSignal.abort());

    await http.done;
    await expect.poll(() => partial.closed).toBe(true);
  });

  test("refuses new connections while a `preClose` hook runs", async () => {
    let release!: () => void;
    const {
      app,
      service: http,
      root,
    } = service((instance) => {
      instance.addHook(
        "preClose",
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
    });
    await http.start(root);
    const port = portOf(app);

    const stopped = http.stop(never);
    await expect.poll(() => release).toBeDefined();

    expect(await refused(port)).toBe(true);
    release();
    await stopped;
  });

  test("fails when the server fails after it is bound, and can then be stopped", async () => {
    const { app, service: http, root } = service();
    http.done.catch(() => undefined);
    await http.start(root);
    const failure = new Error("accept failed");

    app.server.emit("error", failure);

    await expect(http.done).rejects.toBe(failure);
    await http.stop(never);
    expect(app.server.listening).toBe(false);
  });

  test("is done once the application closes the instance and its `onClose` hooks have run", async () => {
    const closed = vi.fn();
    const {
      app,
      service: http,
      root,
    } = service((instance) => {
      instance.addHook("onClose", async () => {
        await arrive();
        closed();
      });
    });
    await http.start(root);

    void app.close();
    await http.done;

    expect(closed).toHaveBeenCalledOnce();
  });

  test("closes the silent connections and those with partial headers when the application closes the instance", async () => {
    const { app, service: http, root } = service();
    await http.start(root);
    const [silent, partial] = [connect(portOf(app)), connect(portOf(app))];
    partial.socket.write("GET / HTTP/1.1\r\nHost: local");
    await arrive();

    await app.close();

    await http.done;
    await expect.poll(() => [silent.closed, partial.closed]).toEqual([true, true]);
    await expect(http.stop(never)).resolves.toBeUndefined();
  });

  test("leaves the port closed when the application closes the instance while it is being bound", async () => {
    const { app, service: http, root } = service();
    let closed: Promise<void> | undefined;
    const { listen } = app.server;
    app.server.listen = ((...args: Parameters<typeof listen>) => {
      closed = app.close();
      return listen.apply(app.server, args);
    }) as typeof listen;

    await http.start(root);
    await closed;

    await http.done;
    expect(app.server.listening).toBe(false);
  });

  test("is done when stopped before it has listened with a server of the application's own", async () => {
    const { service: http } = service(undefined, LOCAL, { serverFactory: (handler) => createServer(handler) });

    await http.stop(never);

    await expect(http.done).resolves.toBeUndefined();
  });

  test("a port in use makes `run` reject and closes the instance", async () => {
    const taken = await run();
    const { host } = hostWith();
    const closed = vi.fn(async () => {
      throw new Error("the hook failed");
    });
    const app = fastifyBuilder(serverOf().build())
      .hostedBy(host)
      .listen({ ...LOCAL, port: taken.port })
      .build();
    app.addHook("onClose", closed);

    await expect(host.run()).rejects.toMatchObject({ code: "EADDRINUSE" });

    await expect.poll(() => closed.mock.calls.length).toBe(1);
    taken.terminate();
    await taken.running;
  });
});

describe("the builder", () => {
  const loggerTo = (sink: ReturnType<typeof createTestSink>) =>
    Logging.createProvider((b) => b.ignoreEnvironment().addLevels({ "*": "info" }).addSink(sink)).logger("explicit");

  const request = (app: FastifyInstance) => app.inject({ url: "/", headers: { host: "localhost" } });

  test("has the server write to the Host's logger, under the category it has without one", async () => {
    const { host, sink } = hostWith();
    const app = fastifyBuilder(serverOf().build()).hostedBy(host).listen(LOCAL).build();

    expect((await request(app)).statusCode).toBe(200);

    expect(sink.records.map(({ category, message }) => [category, message])).toEqual([["vipengele.httpserver", "http request"]]);
  });

  type Loggers = (
    builder: FastifyBuilder,
    host: ReturnType<typeof hostWith>["host"],
    logger: ReturnType<typeof loggerTo>,
  ) => FastifyBuilder;
  test.each<[string, Loggers]>([
    ["before the Host", (builder, host, logger) => builder.logger(logger).hostedBy(host)],
    ["after the Host", (builder, host, logger) => builder.hostedBy(host).logger(logger)],
  ])("has a logger given %s win", async (_order, set) => {
    const { host, sink } = hostWith();
    const explicit = createTestSink();
    const app = set(fastifyBuilder(serverOf().build()), host, loggerTo(explicit)).listen(LOCAL).build();

    await request(app);

    expect([explicit.records.length, sink.records.length]).toEqual([1, 0]);
  });

  test("has the logger of the server itself win over the Host's", async () => {
    const { host, sink } = hostWith();
    const own = createTestSink();
    const app = fastifyBuilder(serverOf().logger(loggerTo(own)).build())
      .hostedBy(host)
      .listen(LOCAL)
      .build();

    await request(app);

    expect([own.records.length, sink.records.length]).toEqual([1, 0]);
  });

  test("refuses the `listen` of a hosted server", () => {
    const app = fastifyBuilder(serverOf().build()).hostedBy(hostWith().host).listen(LOCAL).build();

    expect(isHttpServerConfigError(caught(() => app.listen(LOCAL)))).toBe(true);
    expect(app.server.listening).toBe(false);
  });

  test("refuses a Host without an address, and an address without a Host", () => {
    const builder = () => fastifyBuilder(serverOf().build());

    expect(isHttpServerConfigError(caught(() => builder().hostedBy(hostWith().host).build()))).toBe(true);
    expect(isHttpServerConfigError(caught(() => builder().listen(LOCAL).build()))).toBe(true);
  });

  test("takes no Host of a Worker", () => {
    const worker = Host.forWorker({ default: false, defaults: {}, envPrefix: "" });

    // @ts-expect-error a Worker's Host runs no service
    expect(() => fastifyBuilder(serverOf().build()).hostedBy(worker).listen(LOCAL).build()).toThrow(TypeError);
  });

  test("builds without a Host the instance `toFastify` gives, which the application starts and closes", async () => {
    const app = fastifyBuilder(serverOf().build(), { keepAliveTimeout: 1234 }).build();
    cleanups.push(() => app.close());

    await app.listen(LOCAL);
    const connection = connect(portOf(app));
    connection.socket.write(GET);
    await expect.poll(() => answersIn(connection.received)).toBe(1);
    await app.close();

    expect(app.server.keepAliveTimeout).toBe(1234);
    await expect.poll(() => connection.closed).toBe(true);
  });
});

test("the types declared here fit those of the Host", () => {
  expectTypeOf<NodeHost<unknown>>().toExtend<Parameters<FastifyBuilder["hostedBy"]>[0]>();
  expectTypeOf<HostedService>().toExtend<Service>();
});
