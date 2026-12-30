import type { ServerResponse } from "node:http";
import type { Server, Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import { Host, type ShutdownSignal } from "@vipengele/ts-core-host";
import { createTestSink, Logging } from "@vipengele/ts-core-observability/logger";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, test, vi } from "vitest";
import { type HttpResponse, HttpServer, isHttpServerConfigError } from "../index";
import { type FastifyBuilder, fastifyBuilder, type ToFastifyOptions } from "./index";
import { selfSigned } from "./tls.test-support";

const { process } = globalThis;
// `arrive` waits in real time in a test that holds the timers.
const realSetTimeout = globalThis.setTimeout;
const net = process.getBuiltinModule("node:net");
const tls = process.getBuiltinModule("node:tls");

const LOCAL = { port: 0, host: "127.0.0.1" };

const BYTES = { headers: { "Content-Type": "application/octet-stream" } };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  vi.useRealTimers();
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
      },
    })
    .handler("GET", "/", answer);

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
async function run(answer?: Answer, setUp: { gracePeriodMs?: number; options?: ToFastifyOptions } = {}) {
  const hosting = hostWith(setUp);
  const app = fastifyBuilder(serverOf(answer).build(), setUp.options).hostedBy(hosting.host).listen(LOCAL).build();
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
const arrive = () => new Promise((resolve) => realSetTimeout(resolve, 50));

/** Has time stand still for the timers set from here on, those of the drain and of the Host, until it is advanced. */
const holdTime = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

const caught = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
};

describe("a hosted server that is told to stop", () => {
  test("closes a connection whose `Expect` header was refused with a 417", async () => {
    const { terminate, running, port } = await run();
    const connection = connect(port);
    connection.socket.write("GET / HTTP/1.1\r\nHost: localhost\r\nExpect: something\r\n\r\n");
    await expect.poll(() => connection.received).toContain("HTTP/1.1 417 ");

    terminate();

    await running;
    await expect.poll(() => connection.closed).toBe(true);
  });

  test("closes a connection whose refused `Expect` header arrives after the stop", async () => {
    const { terminate, running, port } = await run();
    const connection = connect(port);
    connection.socket.write("GET / HTTP/1.1\r\nHost: localhost\r\n");
    await arrive();

    terminate();
    await arrive();
    connection.socket.write("Expect: something\r\n\r\n");

    await running;
    await expect.poll(() => connection.closed).toBe(true);
    expect(connection.received).toContain("HTTP/1.1 417 ");
  });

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
    expect(busy.received).toMatch(/^HTTP\/1\.1 200 [\s\S]*connection: close\r\n[\s\S]*late/i);
  });

  test("answers a request that is sent just before the stop, on a connection that was idle or new", async () => {
    const { terminate, running, port } = await run();
    const used = connect(port);
    used.socket.write(GET);
    await expect.poll(() => answersIn(used.received)).toBe(1);
    const fresh = connect(port);
    await arrive();

    // `write` hands the bytes to the kernel at once, and the server has had no turn to read them.
    used.socket.write(GET);
    fresh.socket.write(GET);
    terminate();
    await running;

    await expect.poll(() => [used.closed, fresh.closed]).toEqual([true, true]);
    expect([answersIn(used.received), answersIn(fresh.received)]).toEqual([2, 1]);
  });

  test("answers a request whose headers have arrived in part", async () => {
    const { terminate, running, port } = await run();
    const partial = connect(port);
    partial.socket.write(GET.slice(0, 20));
    await arrive();

    terminate();
    await arrive();
    partial.socket.write(GET.slice(20));
    await running;

    await expect.poll(() => partial.closed).toBe(true);
    expect(partial.received).toMatch(/^HTTP\/1\.1 200 [\s\S]*connection: close/i);
  });

  test("closes a connection whose headers are still in part at the limit, and stops without being forced", async () => {
    const { terminate, running, port, outcome } = await run(undefined, { gracePeriodMs: 10_000 });
    const partial = connect(port);
    partial.socket.write(GET.slice(0, 20));
    await arrive();

    holdTime();
    terminate();
    await arrive();
    vi.advanceTimersByTime(4_999);
    await arrive();
    expect([partial.closed, outcome.settled]).toEqual([false, false]);
    vi.advanceTimersByTime(1);
    await running;

    await expect.poll(() => partial.closed).toBe(true);
    expect(partial.received).toBe("");
    expect(vi.getTimerCount()).toBe(0);
  });

  test("answers a request in flight at the limit, and then closes without the rest of the one behind it", async () => {
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller;
      },
    });
    const { terminate, running, port } = await run(async () => new Response(stream, BYTES), { gracePeriodMs: 10_000 });
    const busy = connect(port);
    busy.socket.write(GET + GET.slice(0, 20));
    await expect.poll(() => busy.received).toContain("200 OK");

    holdTime();
    terminate();
    await arrive();
    vi.advanceTimersByTime(5_000);
    await arrive();
    expect(busy.closed).toBe(false);
    body.enqueue(new TextEncoder().encode("the rest"));
    body.close();
    await running;

    await expect.poll(() => busy.closed).toBe(true);
    expect(busy.received).toMatch(/connection: keep-alive[\s\S]*the rest\r\n0\r\n\r\n$/i);
  });

  test("answers a request that arrived in part in one write with the whole one before it", async () => {
    const { terminate, running, port, outcome } = await run();
    const partial = connect(port);
    partial.socket.write(GET + GET.slice(0, 20));
    await expect.poll(() => answersIn(partial.received)).toBe(1);
    await arrive();

    terminate();
    await arrive();
    expect([partial.closed, outcome.settled]).toEqual([false, false]);
    partial.socket.write(GET.slice(20));
    await running;

    await expect.poll(() => partial.closed).toBe(true);
    expect(answersIn(partial.received)).toBe(2);
  });

  test("answers a request that arrived in part while the one before it was being answered", async () => {
    const { waiting, answer, release } = held();
    const { terminate, running, port } = await run(answer);
    const partial = connect(port);
    partial.socket.write(GET);
    await expect.poll(() => waiting.length).toBe(1);
    partial.socket.write(GET.slice(0, 20));
    await arrive();
    release();
    await expect.poll(() => answersIn(partial.received)).toBe(1);
    await arrive();

    terminate();
    await arrive();
    partial.socket.write(GET.slice(20));
    await expect.poll(() => waiting.length).toBe(1);
    release();
    await running;

    await expect.poll(() => partial.closed).toBe(true);
    expect(answersIn(partial.received)).toBe(2);
  });

  test("answers a request that arrived in part behind an answer whose headers were sent before the stop", async () => {
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller;
      },
    });
    let requests = 0;
    const { terminate, running, port } = await run(async () => (requests++ === 0 ? new Response(stream, BYTES) : { body: "answer" }));
    const partial = connect(port);
    partial.socket.write(GET + GET.slice(0, 20));
    await expect.poll(() => partial.received).toContain("200 OK");

    terminate();
    await arrive();
    body.close();
    await arrive();
    partial.socket.write(GET.slice(20));
    await running;

    await expect.poll(() => partial.closed).toBe(true);
    expect(answersIn(partial.received)).toBe(2);
  });

  test("answers every pipelined request, one that arrives after the stop included", async () => {
    const { waiting, answer, release } = held();
    const { terminate, running, port } = await run(answer);
    const pipelined = connect(port);
    pipelined.socket.write(GET + GET);
    await expect.poll(() => waiting.length).toBe(2);

    terminate();
    await arrive();
    pipelined.socket.write(GET);
    await expect.poll(() => waiting.length).toBe(3);
    release();
    await running;

    await expect.poll(() => pipelined.closed).toBe(true);
    expect(answersIn(pipelined.received)).toBe(3);
    expect(pipelined.received.match(/connection: close/gi)).toHaveLength(1);
  });

  test("answers every pipelined request when a later answer is ready before the stop and an earlier one is not", async () => {
    const { waiting, answer, release } = held();
    const { terminate, running, port } = await run(answer);
    const pipelined = connect(port);
    pipelined.socket.write(GET + GET);
    await expect.poll(() => waiting.length).toBe(2);
    waiting.pop()?.({ body: "early" });
    await arrive();

    terminate();
    await arrive();
    release();
    await running;

    await expect.poll(() => pipelined.closed).toBe(true);
    expect(answersIn(pipelined.received)).toBe(2);
    expect(pipelined.received).toMatch(/late[\s\S]*early/);
  });

  test("says the connection closes in a pipelined answer behind one whose headers were sent before the stop", async () => {
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller;
      },
    });
    const { waiting, answer, release } = held();
    let requests = 0;
    const { terminate, running, port } = await run(async () => (requests++ === 0 ? new Response(stream, BYTES) : answer()));
    const pipelined = connect(port);
    pipelined.socket.write(GET + GET);
    await expect.poll(() => pipelined.received).toContain("200 OK");
    await expect.poll(() => waiting.length).toBe(1);

    terminate();
    await arrive();
    body.close();
    release();
    await running;

    await expect.poll(() => pipelined.closed).toBe(true);
    expect(answersIn(pipelined.received)).toBe(2);
    expect(pipelined.received).toMatch(/connection: keep-alive[\s\S]*connection: close[\s\S]*late/i);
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

  test("sends the whole of an answer that has ended and that a slow client has still to read", async () => {
    let outgoing!: ServerResponse;
    let size = 0;
    // Ends as soon as the socket takes no more, so that the end of the answer waits in the process.
    const { app, terminate, running, port, outcome } = await run(async () => {
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          await new Promise((resolve) => setImmediate(resolve));
          if (outgoing.socket?.writableLength) {
            controller.close();
          } else {
            size += 10_000;
            controller.enqueue(new Uint8Array(10_000).fill(0x61));
          }
        },
      });
      return new Response(stream, BYTES);
    });
    app.server.on("request", (_request, response) => {
      outgoing = response;
    });
    const slow = connect(port);
    slow.socket.pause();
    slow.socket.write(GET);
    await expect.poll(() => outgoing?.writableEnded).toBe(true);
    expect(outgoing.writableFinished).toBe(false);

    terminate();
    await arrive();
    expect(outcome.settled).toBe(false);
    slow.socket.resume();
    await running;

    await expect.poll(() => slow.closed).toBe(true);
    expect(slow.received.match(/a{100}/g)?.length).toBe(size / 100);
    expect(slow.received.endsWith("0\r\n\r\n")).toBe(true);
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
    const [busy, silent, bare] = [secure(port), secure(port), connect(port)];
    await expect.poll(() => silent.socket.authorized).toBe(true);
    busy.socket.write(GET);
    await expect.poll(() => waiting.length).toBe(1);

    terminate();

    await expect.poll(() => silent.closed && bare.closed).toBe(true);
    expect(busy.closed).toBe(false);
    release();
    await running;
    await expect.poll(() => busy.closed).toBe(true);
    expect(busy.received).toContain("late");
  });

  test("closes an idle connection that was used and answers a request that has arrived in part", async () => {
    const { terminate, running, port } = await run(undefined, { options: { https: { key, cert } } });
    const [used, partial] = [secure(port), secure(port)];
    used.socket.write(GET);
    partial.socket.write(GET + GET.slice(0, 20));
    await expect.poll(() => [answersIn(used.received), answersIn(partial.received)]).toEqual([1, 1]);
    await arrive();

    terminate();

    await expect.poll(() => used.closed).toBe(true);
    expect(partial.closed).toBe(false);
    partial.socket.write(GET.slice(20));
    await running;
    await expect.poll(() => partial.closed).toBe(true);
    expect(answersIn(partial.received)).toBe(2);
  });

  test("closes a connection whose handshake ends after the stop", async () => {
    const { terminate, running, port } = await run(undefined, { options: { https: { key, cert } } });
    // Holds back the end of the client's first message until `resume`.
    let resume!: () => void;
    const relay: Server = net.createServer((near) => {
      const far = net.connect(port, "127.0.0.1");
      far.pipe(near);
      near.on("error", () => undefined);
      far.on("error", () => undefined);
      near.once("data", (hello) => {
        far.write(hello.subarray(0, 50));
        near.pause();
        resume = () => {
          far.write(hello.subarray(50));
          near.pipe(far);
        };
      });
    });
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => relay.close());
    const late = secure((relay.address() as { port: number }).port);
    await expect.poll(() => resume).toBeDefined();
    await arrive();

    terminate();
    await arrive();
    expect(late.closed).toBe(false);
    resume();
    await running;

    await expect.poll(() => late.closed).toBe(true);
  });

  test("answers a request in flight at the limit, and closes a connection still amid its handshake", async () => {
    const { waiting, answer, release } = held();
    const { terminate, running, port } = await run(answer, { gracePeriodMs: 10_000, options: { https: { key, cert } } });
    const [busy, handshaking] = [secure(port), connect(port)];
    busy.socket.write(GET);
    handshaking.socket.write(Buffer.from([0x16, 0x03, 0x01, 0x01, 0x00]));
    await expect.poll(() => waiting.length).toBe(1);
    await arrive();

    holdTime();
    terminate();
    await arrive();
    expect(handshaking.closed).toBe(false);
    vi.advanceTimersByTime(5_000);
    await expect.poll(() => handshaking.closed).toBe(true);
    await arrive();
    expect(busy.closed).toBe(false);
    release();
    await running;

    await expect.poll(() => busy.closed).toBe(true);
    expect(busy.received).toContain("late");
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
  function service(prepare?: (app: FastifyInstance) => void, address = LOCAL) {
    const { host } = hostWith();
    const add = vi.spyOn(host, "add");
    const app = fastifyBuilder(serverOf().build()).hostedBy(host).listen(address).build();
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
    expect(Object.hasOwn(app.server, "closeIdleConnections")).toBe(false);
    await expect.poll(() => connection.closed).toBe(true);
  });
});
