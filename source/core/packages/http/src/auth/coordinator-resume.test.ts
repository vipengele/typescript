import { createManualTime } from "@vipengele/ts-core-common/testing";
import { afterEach, expect, test } from "vitest";
import type { HttpFetch } from "../context";
import { isOAuth2SignedOutError } from "../errors/http-errors";
import {
  createTokenCoordinator,
  type ResumedEvent,
  type SignedOutEvent,
  type TokenCoordinatorChannel,
  type TokenCoordinatorLocks,
} from "./coordinator";
import { resetCoordinatorRealm } from "./coordinator-realm";
import type { OAuth2Token, OAuth2TokenRequest, OAuth2TokenSource } from "./token";

const START = Date.parse("2040-01-01T00:00:00Z");
const HOUR = 60 * 60_000;

/** A source answering each request with the next token, the last one repeating. */
function scriptedSource(...answers: OAuth2Token[]): OAuth2TokenSource & { requests: OAuth2TokenRequest[] } {
  const requests: OAuth2TokenRequest[] = [];
  return {
    requests,
    async getToken(request) {
      requests.push(request);
      return answers[Math.min(requests.length, answers.length) - 1] as OAuth2Token;
    },
  };
}

const rawFetch: HttpFetch = async () => new Response("unused");
const request = () => ({ fetch: rawFetch });

async function until(condition: () => boolean): Promise<void> {
  for (let hops = 0; !condition(); hops++) {
    if (hops > 100) {
      throw new Error("the condition never held");
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

const settle = (): Promise<void> => until(() => true).then(() => new Promise((resolve) => setTimeout(resolve, 0)));

type Listener = (event: { readonly data: unknown }) => void;

/**
 * A fake BroadcastChannel network: a message reaches every other open channel of its name, cloned, on
 * a microtask. While `connected` is false, a message posted is lost.
 */
function createBus() {
  const channels = new Set<{ readonly name: string; readonly listeners: Set<Listener> }>();
  const types: string[] = [];
  const state = { connected: true };
  const open = (name: string): TokenCoordinatorChannel => {
    const channel = { name, listeners: new Set<Listener>() };
    channels.add(channel);
    return {
      postMessage(message) {
        types.push((message as { type: string }).type);
        if (!state.connected) {
          return;
        }
        queueMicrotask(() => {
          for (const other of [...channels]) {
            if (other !== channel && other.name === name) {
              for (const listener of [...other.listeners]) {
                listener({ data: structuredClone(message) });
              }
            }
          }
        });
      },
      addEventListener: (_type, listener) => channel.listeners.add(listener),
      removeEventListener: (_type, listener) => channel.listeners.delete(listener),
      close: () => channels.delete(channel),
    };
  };
  return { open, types, state };
}

/** A fake LockManager: one holder per name, waiters granted in order. */
function createLocks(): TokenCoordinatorLocks {
  const waiting = new Map<string, Array<() => void>>();
  const busy = new Set<string>();
  const next = (name: string): void => waiting.get(name)?.shift()?.();
  return {
    request<T>(name: string, _options: { readonly signal?: AbortSignal }, callback: (lock: unknown) => Promise<T>) {
      return new Promise<T>((resolve, reject) => {
        const queue = waiting.get(name) ?? [];
        waiting.set(name, queue);
        queue.push(() => {
          busy.add(name);
          void Promise.resolve()
            .then(() => callback(null))
            .then(resolve, reject)
            .finally(() => {
              busy.delete(name);
              next(name);
            });
        });
        if (!busy.has(name)) {
          next(name);
        }
      });
    },
  };
}

afterEach(() => {
  resetCoordinatorRealm();
});

function openTabs() {
  const time = createManualTime(START);
  const bus = createBus();
  const locks = createLocks();
  function open(source: OAuth2TokenSource) {
    resetCoordinatorRealm();
    const coordinator = createTokenCoordinator({
      scope: "api",
      source,
      clock: time.clock,
      scheduler: time.scheduler,
      locks,
      channel: bus.open,
    });
    const events: SignedOutEvent[] = [];
    coordinator.signedOut.on((event) => events.push(event));
    const resumed: ResumedEvent[] = [];
    coordinator.resumed.on((event) => resumed.push(event));
    return { coordinator, events, resumed };
  }
  return { time, bus, open };
}

test("a tab that signed out at a lower generation than it held resumes on a resume at the sign-out's generation", async () => {
  const { time, bus, open } = openTabs();
  const a = open(scriptedSource({ accessToken: "a1", expiresAt: START + HOUR }));
  const first = a.coordinator.token(request());
  await until(() => time.pendingSleeps === 1);
  await time.advance(500);
  await first;
  const b = open(
    scriptedSource(
      { accessToken: "b1", expiresAt: START + HOUR },
      { accessToken: "b2", expiresAt: START + HOUR },
      { accessToken: "b3", expiresAt: START + HOUR },
    ),
  );
  expect((await b.coordinator.token(request())).token.accessToken).toBe("a1");

  bus.state.connected = false;
  await b.coordinator.refresh(request(), 1);
  await b.coordinator.refresh(request(), 2);
  bus.state.connected = true;
  expect(a.coordinator.current()?.generation).toBe(1);
  expect(b.coordinator.current()?.generation).toBe(3);

  await a.coordinator.signOut();
  await settle();
  expect(a.events).toEqual([{ reason: "requested", generation: 2 }]);
  expect(b.events.map((e) => e.reason)).toEqual(["requested"]);

  a.coordinator.resume();
  await settle();
  const pending = b.coordinator.token(request()).then(
    (token) => token,
    (error: unknown) => error,
  );
  await settle();
  await time.advance(500);
  const outcome = await pending;

  expect(isOAuth2SignedOutError(outcome)).toBe(false);
  expect((outcome as { token: OAuth2Token }).token.accessToken).toBe("b3");
});

test("a sibling tab follows a resume in another tab: once that tab signs back in, the sibling's requests get its token", async () => {
  const { time, bus, open } = openTabs();
  /** A tab's request that asks its siblings first, waits out the ask and refreshes. */
  async function askingRequest(coordinator: { token(r: ReturnType<typeof request>): Promise<unknown> }) {
    const pending = coordinator.token(request());
    await until(() => time.pendingSleeps === 1);
    await time.advance(500);
    return pending;
  }

  const sourceA = scriptedSource({ accessToken: "a1", expiresAt: START + HOUR }, { accessToken: "a2", expiresAt: START + HOUR });
  const a = open(sourceA);
  await askingRequest(a.coordinator);
  const sourceB = scriptedSource({ accessToken: "b1" });
  const b = open(sourceB);
  expect((await b.coordinator.token(request())).token.accessToken).toBe("a1");

  await a.coordinator.signOut();
  await settle();
  expect(a.events.map((e) => e.reason)).toEqual(["requested"]);
  expect(b.events.map((e) => e.reason)).toEqual(["requested"]);

  a.coordinator.resume();
  const signedBackIn = (await askingRequest(a.coordinator)) as { token: OAuth2Token; generation: number };
  await settle();
  expect(signedBackIn.token.accessToken).toBe("a2");
  expect(bus.types.at(-1)).toBe("token");

  let outcome: unknown;
  try {
    outcome = await b.coordinator.token(request());
  } catch (error) {
    outcome = error;
  }

  expect(isOAuth2SignedOutError(outcome)).toBe(false);
  expect(["a2", "b1"]).toContain((outcome as { token: OAuth2Token }).token.accessToken);
  expect(b.events.map((e) => e.reason)).toEqual(["requested"]);
});

/** Two tabs sharing a1 at generation 1, both signed out by `a` at generation 2. */
async function signedOutPair() {
  const tabs = openTabs();
  const a = tabs.open(scriptedSource({ accessToken: "a1", expiresAt: START + HOUR }));
  const first = a.coordinator.token(request());
  await until(() => tabs.time.pendingSleeps === 1);
  await tabs.time.advance(500);
  await first;
  const b = tabs.open(scriptedSource({ accessToken: "b1", expiresAt: START + HOUR }));
  await b.coordinator.token(request());
  await a.coordinator.signOut();
  await settle();
  return { ...tabs, a, b };
}

test("a signed-out sibling resumed by a broadcast fires resumed once with the resume's generation", async () => {
  const { a, b } = await signedOutPair();
  expect(b.events).toEqual([{ reason: "requested", generation: 2 }]);

  a.coordinator.resume();
  await settle();
  a.coordinator.resume();
  await settle();

  expect(b.resumed).toEqual([{ generation: 2 }]);
});

test("a resume the sibling ignores, older than its sign-out, fires nothing", async () => {
  const { bus, b } = await signedOutPair();
  const stale = bus.open("vipengele.http.token-coordinator:api");

  stale.postMessage({ type: "resumed", tab: "elsewhere", generation: 1 });
  await settle();

  expect(b.resumed).toEqual([]);
  expect(isOAuth2SignedOutError(await b.coordinator.token(request()).catch((error: unknown) => error))).toBe(true);
});

test("a closed handle's resume of the signed-out state it left in the slot reaches a signed-out sibling, which signs back in", async () => {
  const { time, open } = openTabs();
  const b = open(scriptedSource({ accessToken: "b1", expiresAt: START + HOUR }, { accessToken: "b2", expiresAt: START + HOUR }));
  const first = b.coordinator.token(request());
  await until(() => time.pendingSleeps === 1);
  await time.advance(500);
  await first;
  const a = open(scriptedSource({ accessToken: "a1", expiresAt: START + HOUR }));
  expect((await a.coordinator.token(request())).token.accessToken).toBe("b1");
  await a.coordinator.signOut();
  await settle();
  expect(b.events.map((e) => e.reason)).toEqual(["requested"]);
  a.coordinator.close();

  a.coordinator.resume();
  await settle();

  expect(a.resumed).toEqual([{ generation: 2 }]);
  expect(b.resumed).toEqual([{ generation: 2 }]);
  const pending = b.coordinator.token(request()).then(
    (token) => token,
    (error: unknown) => error,
  );
  await until(() => time.pendingSleeps === 1);
  await time.advance(500);
  const outcome = await pending;
  expect(isOAuth2SignedOutError(outcome)).toBe(false);
  expect((outcome as { token: OAuth2Token }).token.accessToken).toBe("b2");
});

test("a resume whose one-shot channel fails to open still resumes this realm", async () => {
  const time = createManualTime(START);
  const bus = createBus();
  let failing = false;
  const channel = (name: string): TokenCoordinatorChannel => {
    if (failing) {
      throw new Error("no channel");
    }
    return bus.open(name);
  };
  const source = scriptedSource({ accessToken: "a1" }, { accessToken: "a2" });
  const options = { scope: "api", source, clock: time.clock, scheduler: time.scheduler, locks: null, channel, askTimeoutMs: 0 };
  const a = createTokenCoordinator(options);
  const resumed: ResumedEvent[] = [];
  a.resumed.on((event) => resumed.push(event));
  await a.token(request());
  await a.signOut();
  a.close();
  failing = true;

  a.resume();

  expect(resumed).toEqual([{ generation: 2 }]);
  expect(bus.types).not.toContain("resumed");
  failing = false;
  const next = createTokenCoordinator(options);
  expect((await next.token(request())).token.accessToken).toBe("a2");
  next.close();
});

test("a resume heard while signed in fires nothing", async () => {
  const { bus, open } = openTabs();
  const b = open(scriptedSource({ accessToken: "b1" }));
  const sibling = bus.open("vipengele.http.token-coordinator:api");

  sibling.postMessage({ type: "resumed", tab: "elsewhere", generation: 5 });
  await settle();

  expect(b.resumed).toEqual([]);
  expect(b.events).toEqual([]);
});
