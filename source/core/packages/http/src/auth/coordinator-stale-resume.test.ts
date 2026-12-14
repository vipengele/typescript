import { createManualTime } from "@vipengele/ts-core-common/testing";
import { afterEach, expect, test } from "vitest";
import type { HttpFetch } from "../context";
import { isOAuth2SignedOutError } from "../errors/http-errors";
import { createTokenCoordinator, type ResumedEvent } from "./coordinator";
import { resetCoordinatorRealm } from "./coordinator-realm";
import type { OAuth2Token, OAuth2TokenRequest, OAuth2TokenSource } from "./token";

const START = Date.parse("2040-01-01T00:00:00Z");

/** A source answering every request with one token, recording each request; it has no `signOut`. */
function scriptedSource(answer: OAuth2Token): OAuth2TokenSource & { requests: OAuth2TokenRequest[] } {
  const requests: OAuth2TokenRequest[] = [];
  return {
    requests,
    async getToken(request) {
      requests.push(request);
      return answer;
    },
  };
}

const rawFetch: HttpFetch = async () => new Response("unused");
const request = () => ({ fetch: rawFetch });

const outcomeOf = (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    (value) => value,
    (error: unknown) => error,
  );

afterEach(() => {
  resetCoordinatorRealm();
});

test("a closed handle's resume() leaves a later coordinator's sign-out in place, firing nothing and calling no source", async () => {
  const time = createManualTime(START);
  const common = { scope: "api", clock: time.clock, scheduler: time.scheduler, locks: null, channel: null } as const;
  const s1 = scriptedSource({ accessToken: "one" });
  const one = createTokenCoordinator({ ...common, source: s1 });
  one.close();

  const s2 = scriptedSource({ accessToken: "two" });
  const two = createTokenCoordinator({ ...common, source: s2 });
  const resumed: ResumedEvent[] = [];
  two.resumed.on((event) => resumed.push(event));
  expect((await two.token(request())).token.accessToken).toBe("two");
  expect(s2.requests).toHaveLength(1);

  await two.signOut();
  expect(isOAuth2SignedOutError(await outcomeOf(() => two.token(request())))).toBe(true);

  one.resume();

  expect(resumed).toEqual([]);
  expect(isOAuth2SignedOutError(await outcomeOf(() => two.token(request())))).toBe(true);
  expect(s2.requests).toHaveLength(1);
  two.close();
});
