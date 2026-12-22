import { createManualTime } from "@vipengele/ts-core-common/testing";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { isAuthConfigError } from "../errors/auth-errors";
import { createGoogleIdTokenVerifier } from "./index";
import type { GoogleIdTokenVerifierOptions } from "./index";

const KEYS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const NOW_MS = 1_800_000_000_000;
const NOW = NOW_MS / 1000;
const AUDIENCE = "client-1.apps.googleusercontent.com";
const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) };

type Json = Record<string, unknown>;

let googleKey: CryptoKeyPair;
let otherKey: CryptoKeyPair;

beforeAll(async () => {
  googleKey = await crypto.subtle.generateKey(RSA, true, ["sign", "verify"]);
  otherKey = await crypto.subtle.generateKey(RSA, true, ["sign", "verify"]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

const encodeText = (text: string): string => base64Url(new TextEncoder().encode(text));
const encodeJson = (value: unknown): string => encodeText(JSON.stringify(value));

const claims = (overrides: Json = {}): Json => ({
  iss: "https://accounts.google.com",
  sub: "1234567890",
  aud: AUDIENCE,
  exp: NOW + 3600,
  iat: NOW,
  email: "eve@acme.com",
  email_verified: true,
  ...overrides,
});

/** Signs the two parts exactly as given, so a test controls every byte of them. */
async function signParts(header: string, payload: string, key = googleKey.privateKey): Promise<string> {
  const signature = await crypto.subtle.sign(key.algorithm.name, key, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${base64Url(new Uint8Array(signature))}`;
}

/** A property overridden with `undefined` is left out of the token. */
function sign(payload: Json = {}, header: Json = {}, key?: CryptoKey): Promise<string> {
  return signParts(encodeJson({ alg: "RS256", kid: "k1", typ: "JWT", ...header }), encodeJson(claims(payload)), key);
}

async function publicJwk(pair: CryptoKeyPair, kid: string): Promise<Json> {
  const { kty, n, e } = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { kty, n, e, kid, use: "sig", alg: "RS256" };
}

const keysResponse = (keys: unknown, headers: Record<string, string> = { "cache-control": "public, max-age=3600" }): Response =>
  new Response(JSON.stringify({ keys }), { headers });

/** A `fetch` that serves `googleKey` as `k1` until told otherwise. */
const servingFetch = () => vi.fn<typeof globalThis.fetch>(async () => keysResponse([await publicJwk(googleKey, "k1")]));

function setup(options: Partial<GoogleIdTokenVerifierOptions> = {}) {
  const time = createManualTime(NOW_MS);
  const fetch = servingFetch();
  const verifier = createGoogleIdTokenVerifier({
    audiences: [AUDIENCE],
    allowedEmails: ["eve@acme.com"],
    fetch,
    clock: time.clock,
    ...options,
  });
  return { time, fetch, verifier };
}

const refused = (reason: string) => ({ ok: false, reason });
const accepted = expect.objectContaining({ ok: true });

describe("an accepted token", () => {
  test("gives its payload as the claims", async () => {
    const { verifier } = setup();

    expect(await verifier.verify(await sign({ hd: "acme.com", name: "Ève" }))).toEqual({
      ok: true,
      claims: claims({ hd: "acme.com", name: "Ève" }),
    });
  });

  test.each([
    ["the issuer without a scheme", { iss: "accounts.google.com" }],
    ["the second of the audiences", { aud: "client-2" }],
    ["an exp inside the leeway", { exp: NOW - 59 }],
    ["an nbf inside the leeway", { nbf: NOW + 60 }],
  ])("may have %s", async (_name, payload) => {
    const { verifier } = setup({ audiences: [AUDIENCE, "client-2"] });

    expect(await verifier.verify(await sign(payload))).toEqual(accepted);
  });
});

describe("a token that is not well formed", () => {
  const header = encodeJson({ alg: "RS256", kid: "k1" });
  const payload = encodeJson(claims());

  test.each<[string, unknown]>([
    ["is not a string", undefined],
    ["is empty", ""],
    ["has two parts", `${header}.${payload}`],
    ["has four parts", `${header}.${payload}.c2ln.c2ln`],
    ["has a header outside the base64url alphabet", `${header}=.${payload}.c2ln`],
    ["has a payload outside the base64url alphabet", `${header}.${payload}+/.c2ln`],
    ["has a signature outside the base64url alphabet", `${header}.${payload}.c2 ln`],
    ["has a part of an impossible length", `${header}.${payload}.c2lnc`],
    ["has a header that is not JSON", `${encodeText("nope")}.${payload}.c2ln`],
    ["has a payload that is not UTF-8", `${header}.${base64Url(new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]))}.c2ln`],
    ["has a header that is an array", `${encodeJson([])}.${payload}.c2ln`],
    ["has a payload that is null", `${header}.${encodeJson(null)}.c2ln`],
    ["has a payload that is a string", `${header}.${encodeJson("claims")}.c2ln`],
  ])("is malformed when it %s", async (_name, token) => {
    const { verifier, fetch } = setup();

    expect(await verifier.verify(token as string)).toEqual(refused("malformed"));
    expect(fetch).not.toHaveBeenCalled();
  });

  test.each([
    ["a crit header", { crit: ["exp"] }],
    ["no kid", { kid: undefined }],
    ["a kid that is not a string", { kid: 1 }],
  ])("is malformed with %s, though its signature is good", async (_name, extra) => {
    const { verifier, fetch } = setup();

    expect(await verifier.verify(await sign({}, extra))).toEqual(refused("malformed"));
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("a token signed with anything but RS256", () => {
  test("is refused for alg none", async () => {
    const { verifier, fetch } = setup();
    const token = `${encodeJson({ alg: "none", kid: "k1" })}.${encodeJson(claims())}.`;

    expect(await verifier.verify(token)).toEqual(refused("unsupported-algorithm"));
    expect(fetch).not.toHaveBeenCalled();
  });

  test("is refused for HS256 keyed with the public key", async () => {
    const { verifier, fetch } = setup();
    const secret = await crypto.subtle.exportKey("spki", googleKey.publicKey);
    const hmac = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);

    expect(await verifier.verify(await sign({}, { alg: "HS256" }, hmac))).toEqual(refused("unsupported-algorithm"));
    expect(fetch).not.toHaveBeenCalled();
  });

  test.each(["rs256", undefined])("is refused for alg %s", async (alg) => {
    expect(await setup().verifier.verify(await sign({}, { alg }))).toEqual(refused("unsupported-algorithm"));
  });
});

describe("a signature that does not verify", () => {
  test("is refused when another key signed under the same kid", async () => {
    expect(await setup().verifier.verify(await sign({}, {}, otherKey.privateKey))).toEqual(refused("signature"));
  });

  test("is refused when the payload was changed after signing", async () => {
    const [header, , signature] = (await sign({ email: "mallory@acme.com" })).split(".");

    expect(await setup().verifier.verify(`${header}.${encodeJson(claims())}.${signature}`)).toEqual(refused("signature"));
  });

  test("is refused when it is empty", async () => {
    const [header, payload] = (await sign()).split(".");

    expect(await setup().verifier.verify(`${header}.${payload}.`)).toEqual(refused("signature"));
  });
});

describe("the claims of a well signed token", () => {
  test.each<[string, string, Json]>([
    ["issuer", "another issuer", { iss: "https://accounts.google.com.evil.net" }],
    ["issuer", "no issuer", { iss: undefined }],
    ["expired", "an exp at the leeway", { exp: NOW - 60 }],
    ["expired", "no exp", { exp: undefined }],
    ["expired", "an exp that is a string", { exp: String(NOW + 3600) }],
    ["not-yet-valid", "an nbf beyond the leeway", { nbf: NOW + 61 }],
    ["not-yet-valid", "an nbf that is a string", { nbf: String(NOW) }],
    ["audience", "another audience", { aud: "client-2" }],
    ["audience", "no audience", { aud: undefined }],
    ["audience", "an array holding an accepted audience", { aud: [AUDIENCE] }],
    ["email-unverified", "no email_verified", { email_verified: undefined }],
    ["email-unverified", "email_verified false", { email_verified: false }],
    ["email-unverified", 'email_verified "true"', { email_verified: "true" }],
    ["email-not-allowed", "no email", { email: undefined }],
    ["email-not-allowed", "an email that is not a string", { email: ["eve@acme.com"] }],
    ["email-not-allowed", "another email", { email: "mallory@acme.com" }],
  ])("are refused as %s for %s", async (reason, _name, payload) => {
    expect(await setup().verifier.verify(await sign(payload))).toEqual(refused(reason));
  });

  test("are refused as expired for an exp too large to be finite", async () => {
    const payload = encodeText(JSON.stringify(claims({ exp: 0 })).replace('"exp":0', '"exp":1e999'));
    const token = await signParts(encodeJson({ alg: "RS256", kid: "k1" }), payload);

    expect(await setup().verifier.verify(token)).toEqual(refused("expired"));
  });

  test("are refused as expired by a clock that gives NaN", async () => {
    const { verifier } = setup({ clock: () => Number.NaN });

    expect(await verifier.verify(await sign())).toEqual(refused("expired"));
  });

  test("expire while the verifier lives", async () => {
    const { verifier, time } = setup();
    const token = await sign({ exp: NOW + 10 });

    expect(await verifier.verify(token)).toEqual(accepted);
    await time.advance(70_000);
    expect(await verifier.verify(token)).toEqual(refused("expired"));
  });
});

describe("allowed emails", () => {
  const verifyEmail = async (allowed: string | RegExp, email: string) =>
    setup({ allowedEmails: ["first@acme.com", allowed] }).verifier.verify(await sign({ email }));

  test.each<[string | RegExp, string]>([
    ["Eve@ACME.com", "eVe@acme.COM"],
    [/.+@acme\.com/, "EVE@Acme.com"],
    [/.+@ACME\.com/i, "eve@acme.com"],
    [/^eve@acme\.com$/, "eve@acme.com"],
    [/\p{L}+@acme\.com/u, "eve@acme.com"],
    ["Zoé@acme.com", "ZOÉ@acme.com"],
    [/zoé@acme\.com/u, "ZOÉ@acme.com"],
  ])("%s accepts %s", async (allowed, email) => {
    expect(await verifyEmail(allowed, email)).toEqual(accepted);
  });

  test.each<[string | RegExp, string]>([
    ["eve@acme.com", "eve@acme.com.evil.net"],
    ["eve@acme.com", "steve@acme.com"],
    [/@acme\.com/, "eve@acme.com.evil.net"],
    [/@acme\.com/, "eve@acme.com"],
    [/.+@acme\.com/, "eve@acme.com.evil.net"],
    [/eve@acme\.com|bob@acme\.com/, "eve@acme.com.evil.net"],
    [/eve@acme\.com|bob@acme\.com/, "mallory+bob@acme.com"],
    [/^.+@acme\.com$/m, "eve@acme.com\n@evil.net"],
    [/.+@acme\.com/, ""],
    ["kim@acme.com", "\u212Aim@acme.com"],
    [/kim@acme\.com/u, "\u212Aim@acme.com"],
    [/sam@acme\.com/u, "\u017Fam@acme.com"],
    [/[^@]+@acme\.com/, "mallory\neve@acme.com"],
    [/[^@]+@acme\.com/, "x\u2028eve@acme.com"],
  ])("%s refuses %j", async (allowed, email) => {
    expect(await verifyEmail(allowed, email)).toEqual(refused("email-not-allowed"));
  });

  test.each([/.+@acme\.com/g, /.+@acme\.com/y])("%s gives the same answer every time", async (allowed) => {
    const { verifier } = setup({ allowedEmails: [allowed] });
    const token = await sign();

    expect(await verifier.verify(token)).toEqual(accepted);
    expect(await verifier.verify(token)).toEqual(accepted);
  });
});

describe("the key cache", () => {
  test("asks Google's URL with nothing but a signal, once while the keys are fresh", async () => {
    const { verifier, fetch, time } = setup();
    const token = await sign();

    await verifier.verify(token);
    await time.advance(3_599_999);
    await verifier.verify(await sign({ exp: NOW + 7200 }));

    expect(fetch.mock.calls).toEqual([[KEYS_URL, { signal: expect.any(AbortSignal) }]]);
  });

  test.each<[string, Record<string, string>, number]>([
    ["max-age", { "cache-control": "public, max-age=1000, must-revalidate" }, 1000],
    ["max-age less Age", { "cache-control": "max-age=1000", age: "400" }, 600],
    ["max-age when Age is not a number", { "cache-control": "max-age=1000", age: "-400" }, 1000],
    ["300 seconds without Cache-Control", {}, 300],
    ["300 seconds without max-age", { "cache-control": "public, s-maxage=1000" }, 300],
  ])("keeps keys for %s", async (_name, headers, seconds) => {
    const { verifier, fetch, time } = setup();
    fetch.mockImplementation(async () => keysResponse([await publicJwk(googleKey, "k1")], headers));
    const token = await sign();

    await verifier.verify(token);
    await time.advance(seconds * 1000 - 1);
    expect(await verifier.verify(token)).toEqual(accepted);
    expect(fetch).toHaveBeenCalledTimes(1);

    await time.advance(1);
    expect(await verifier.verify(token)).toEqual(accepted);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("counts the lifetime from the start of the fetch", async () => {
    const { verifier, fetch, time } = setup();
    fetch.mockImplementation(async () => {
      await time.advance(5_000);
      return keysResponse([await publicJwk(googleKey, "k1")], { "cache-control": "max-age=1000" });
    });
    const token = await sign();

    await verifier.verify(token);
    await time.advance(995_000);
    await verifier.verify(token);

    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("uses keys that arrive already past their lifetime for the call that fetched them only", async () => {
    const { verifier, fetch } = setup();
    fetch.mockImplementation(async () => keysResponse([await publicJwk(googleKey, "k1")], { "cache-control": "max-age=10", age: "20" }));
    const token = await sign();

    expect(await verifier.verify(token)).toEqual(accepted);
    expect(await verifier.verify(token)).toEqual(accepted);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("never uses keys past their lifetime when the refresh fails", async () => {
    const { verifier, fetch, time } = setup();
    const token = await sign({ exp: NOW + 7200 });
    await verifier.verify(token);
    fetch.mockRejectedValue(new TypeError("offline"));

    await time.advance(3_600_000);

    expect(await verifier.verify(token)).toEqual(refused("keys-unavailable"));
    expect(await verifier.verify(token)).toEqual(refused("keys-unavailable"));
  });

  test("does not outlive a clock set back to before the fetch", async () => {
    let now = NOW_MS;
    const { verifier, fetch } = setup({ clock: () => now });
    const token = await sign();
    await verifier.verify(token);

    now -= 1;
    await verifier.verify(token);

    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("keeps a set fetched after the clock is set back", async () => {
    let now = NOW_MS;
    const { verifier, fetch } = setup({ clock: () => now });
    const token = await sign();
    await verifier.verify(token);

    now -= 1000;
    await verifier.verify(token);
    expect(await verifier.verify(token)).toEqual(accepted);

    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("keeps the set of the fetch that started last when an earlier one settles after it", async () => {
    const { verifier, fetch } = setup();
    const token = await sign();
    const rotated = await sign({}, { kid: "k2" }, otherKey.privateKey);
    const oldKeys = [await publicJwk(googleKey, "k1")];
    const newKeys = [...oldKeys, await publicJwk(otherKey, "k2")];
    let settleSlow!: (response: Response) => void;
    const slow = new Promise<Response>((resolve) => {
      settleSlow = resolve;
    });
    fetch.mockReturnValueOnce(slow);

    const pending = verifier.verify(token);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(await verifier.verify(token)).toEqual(accepted);
    fetch.mockImplementation(async () => keysResponse(newKeys));
    expect(await verifier.verify(rotated)).toEqual(accepted);

    settleSlow(keysResponse(oldKeys));
    expect(await pending).toEqual(accepted);

    expect(await verifier.verify(rotated)).toEqual(accepted);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  test("does not pause fetching when an earlier fetch fails after a later one succeeds", async () => {
    const { verifier, fetch } = setup();
    const token = await sign();
    let failSlow!: (error: Error) => void;
    const slow = new Promise<Response>((_resolve, reject) => {
      failSlow = reject;
    });
    fetch.mockReturnValueOnce(slow);

    const pending = verifier.verify(token);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(await verifier.verify(token)).toEqual(accepted);
    failSlow(new TypeError("offline"));
    expect(await pending).toEqual(refused("keys-unavailable"));

    fetch.mockImplementation(async () => keysResponse([await publicJwk(otherKey, "k2")]));
    expect(await verifier.verify(await sign({}, { kid: "k2" }, otherKey.privateKey))).toEqual(accepted);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  test("lets concurrent calls without keys each fetch", async () => {
    const { verifier, fetch } = setup();
    const token = await sign();

    expect(await Promise.all([verifier.verify(token), verifier.verify(token)])).toEqual([accepted, accepted]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("is not shared between verifiers", async () => {
    const fetch = servingFetch();
    const token = await sign();

    await setup({ fetch }).verifier.verify(token);
    await setup({ fetch }).verifier.verify(token);

    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe("a kid the keys do not hold", () => {
  test("is an unknown key when a first fetch does not bring it", async () => {
    const { verifier, fetch } = setup();

    expect(await verifier.verify(await sign({}, { kid: "k2" }))).toEqual(refused("unknown-key"));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("is found by a refetch once Google rotates its keys", async () => {
    const { verifier, fetch } = setup();
    await verifier.verify(await sign());
    fetch.mockImplementation(async () => keysResponse([await publicJwk(otherKey, "k2")]));

    expect(await verifier.verify(await sign({}, { kid: "k2" }, otherKey.privateKey))).toEqual(accepted);
    expect(fetch).toHaveBeenCalledTimes(2);

    // The withdrawn key is gone with the set that held it.
    expect(await verifier.verify(await sign())).toEqual(refused("unknown-key"));
  });

  test("refetches at most once every 60 seconds, however many calls name one", async () => {
    const { verifier, fetch, time } = setup();
    const unknown = await sign({}, { kid: "k2" });
    await verifier.verify(await sign());

    expect(await Promise.all([verifier.verify(unknown), verifier.verify(unknown)])).toEqual([
      refused("unknown-key"),
      refused("unknown-key"),
    ]);
    await time.advance(59_999);
    expect(await verifier.verify(unknown)).toEqual(refused("unknown-key"));
    expect(fetch).toHaveBeenCalledTimes(2);

    await time.advance(1);
    expect(await verifier.verify(unknown)).toEqual(refused("unknown-key"));
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  test("leaves the fresh keys usable when its refetch fails", async () => {
    const { verifier, fetch } = setup();
    const token = await sign();
    const unknown = await sign({}, { kid: "k2" });
    await verifier.verify(token);
    fetch.mockRejectedValue(new TypeError("offline"));

    expect(await verifier.verify(unknown)).toEqual(refused("keys-unavailable"));
    expect(await verifier.verify(unknown)).toEqual(refused("keys-unavailable"));
    expect(await verifier.verify(token)).toEqual(accepted);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe("keys that cannot be had", () => {
  test.each<[string, () => Promise<Response>]>([
    ["a fetch that rejects", () => Promise.reject(new TypeError("offline"))],
    [
      "a fetch that throws",
      () => {
        throw new TypeError("illegal invocation");
      },
    ],
    ["a 503", async () => new Response("down", { status: 503 })],
    ["a 203 holding good keys", async () => new Response(await keysResponse([await publicJwk(googleKey, "k1")]).text(), { status: 203 })],
    ["a body that is not JSON", async () => new Response("<html>")],
    ["a body that is null", async () => new Response("null")],
    ["a body without keys", async () => new Response("{}")],
    ["an empty key list", async () => keysResponse([])],
    ["a key that is not an object", async () => keysResponse([null])],
    ["a key that is not RSA", async () => keysResponse([{ ...(await publicJwk(googleKey, "k1")), kty: "EC" }])],
    ["an encryption key", async () => keysResponse([{ ...(await publicJwk(googleKey, "k1")), use: "enc" }])],
    ["a key with no stated use", async () => keysResponse([{ ...(await publicJwk(googleKey, "k1")), use: undefined }])],
    ["a key without a kid", async () => keysResponse([{ ...(await publicJwk(googleKey, "k1")), kid: undefined }])],
    ["a key for another algorithm", async () => keysResponse([{ ...(await publicJwk(googleKey, "k1")), alg: "RS512" }])],
  ])("are unavailable after %s, and are not asked for again for 10 seconds", async (_name, respond) => {
    const { verifier, fetch, time } = setup();
    fetch.mockImplementation(respond);
    const token = await sign();

    expect(await verifier.verify(token)).toEqual(refused("keys-unavailable"));
    fetch.mockImplementation(servingFetch());
    await time.advance(9_999);
    expect(await verifier.verify(token)).toEqual(refused("keys-unavailable"));
    expect(fetch).toHaveBeenCalledTimes(1);

    await time.advance(1);
    expect(await verifier.verify(token)).toEqual(accepted);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("are unavailable when no answer comes in 10 seconds, and the pause starts then", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { verifier, fetch, time } = setup();
    fetch.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    const token = await sign();
    const settled = vi.fn();
    const pending = verifier.verify(token);
    void pending.then(settled);

    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).not.toHaveBeenCalled();
    await time.advance(10_000);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual(refused("keys-unavailable"));

    await time.advance(9_999);
    expect(await verifier.verify(token)).toEqual(refused("keys-unavailable"));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("leave no timer behind once the fetch settles", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    expect(await setup().verifier.verify(await sign())).toEqual(accepted);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("do not include a set of which one key imports", async () => {
    const { verifier, fetch } = setup();
    fetch.mockImplementation(async () => keysResponse([{ kty: "RSA", use: "sig", kid: "bad" }, await publicJwk(googleKey, "k1")]));

    expect(await verifier.verify(await sign())).toEqual(accepted);
  });
});

test("fetch and the clock default to the runtime's", async () => {
  const fetch = servingFetch();
  vi.stubGlobal("fetch", fetch);
  vi.useFakeTimers({ toFake: ["Date"], now: NOW_MS });
  const verifier = createGoogleIdTokenVerifier({ audiences: [AUDIENCE], allowedEmails: ["eve@acme.com"] });
  const token = await sign();

  expect(await verifier.verify(token)).toEqual(accepted);
  expect(fetch).toHaveBeenCalledTimes(1);

  vi.setSystemTime(NOW_MS + 3_660_000);
  expect(await verifier.verify(token)).toEqual(refused("expired"));
});

describe("configuration", () => {
  const good = { audiences: [AUDIENCE], allowedEmails: ["eve@acme.com"] };

  test.each<[string, string, unknown]>([
    ["audiences", "missing", undefined],
    ["audiences", "a bare string", AUDIENCE],
    ["audiences", "empty", []],
    ["audiences", "holding an empty string", [AUDIENCE, ""]],
    ["audiences", "holding an expression", [/client/]],
    // biome-ignore lint/suspicious/noSparseArray: the hole is what the case is about.
    ["audiences", "holding a hole", [AUDIENCE, , "client-2"]],
    ["allowedEmails", "missing", undefined],
    ["allowedEmails", "a bare expression", /.+@acme\.com/],
    ["allowedEmails", "empty", []],
    ["allowedEmails", "holding an empty string", ["secret@acme.com", ""]],
    ["allowedEmails", "holding neither a string nor an expression", ["secret@acme.com", 7]],
  ])("with %s %s throws an AuthConfigError naming the option and no value", (option, _name, value) => {
    let error: unknown;
    try {
      createGoogleIdTokenVerifier({ ...good, [option]: value } as GoogleIdTokenVerifierOptions);
    } catch (thrown) {
      error = thrown;
    }

    expect(isAuthConfigError(error)).toBe(true);
    expect((error as Error).message).toContain(option);
    expect((error as Error).message).not.toMatch(/acme|client-/);
  });

  test("is read once, so changing the lists afterwards changes nothing", async () => {
    const audiences = [AUDIENCE];
    const allowedEmails = ["eve@acme.com"];
    const { verifier } = setup({ audiences, allowedEmails });
    audiences.push("client-2");
    allowedEmails.push("mallory@acme.com");

    expect(await verifier.verify(await sign({ aud: "client-2" }))).toEqual(refused("audience"));
    expect(await verifier.verify(await sign({ email: "mallory@acme.com" }))).toEqual(refused("email-not-allowed"));
  });
});
