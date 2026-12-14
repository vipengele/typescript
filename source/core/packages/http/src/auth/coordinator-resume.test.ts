import { createManualTime } from "@vipengele/ts-core-common/testing";
import { afterEach, expect, test } from "vitest";
import type { HttpFetch } from "../context";
import { isOAuth2SignedOutError } from "../errors/http-errors";
import { createTokenCoordinator, type SignedOutEvent, type TokenCoordinatorChannel, type TokenCoordinatorLocks } from "./coordinator";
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

/** A fake BroadcastChannel network: a message reaches every other open channel of its name, cloned, on a microtask. */
function createBus() {
  const channels = new Set<{ readonly name: string; readonly listeners: Set<Listener> }>();
  const types: string[] = [];
  const open = (name: string): TokenCoordinatorChannel => {
    const channel = { name, listeners: new Set<Listener>() };
    channels.add(channel);
    return {
      postMessage(message) {
        types.push((message as { type: string }).type);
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
  return { open, types };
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

test("a sibling tab follows a resume in another tab: once that tab signs back in, the sibling's requests get its token", async () => {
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
    return { coordinator, events };
  }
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
