import { build } from "esbuild";
import { afterAll, beforeAll, expect, test } from "vitest";

// The built package in real workerd, without `nodejs_compat`: the Worker passes neither `fetch` nor
// `clock`, and a second service answers its outbound requests in place of Google.

// The package compiles without Node's types, so the parts of the built-ins used here are typed by hand.
type Output = { on(event: "data", listener: (chunk: unknown) => void): void };
type Workerd = {
  readonly stderr: Output;
  readonly stdio: readonly unknown[];
  on(event: "error", listener: (error: Error) => void): void;
  on(event: "exit", listener: (code: number | null) => void): void;
  kill(): void;
};
type Builtins = {
  (id: "node:child_process"): { spawn(command: string, args: string[], options: { stdio: string[] }): Workerd };
  (
    id: "node:fs/promises",
  ): {
    mkdtemp(prefix: string): Promise<string>;
    rm(path: string, options: { recursive: true; force: true }): Promise<void>;
    writeFile(path: string, data: string): Promise<void>;
  };
  (id: "node:module"): { createRequire(from: string): (id: "workerd") => { default: string } };
  (id: "node:os"): { tmpdir(): string };
  (id: "node:url"): { fileURLToPath(url: URL): string };
};

const builtin = (globalThis as unknown as { process: { getBuiltinModule: Builtins } }).process.getBuiltinModule;
const { spawn } = builtin("node:child_process");
const { mkdtemp, rm, writeFile } = builtin("node:fs/promises");
const { fileURLToPath } = builtin("node:url");
// The package's default export is the path of the platform's binary.
const workerdBinary = builtin("node:module").createRequire(import.meta.url)("workerd").default;

const KEYS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const AUDIENCE = "client-1.apps.googleusercontent.com";
const EMAIL = "eve@acme.com";
const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) };

const WORKER = `
import { createGoogleIdTokenVerifier } from "@vipengele/ts-core-auth/google";

const verifier = createGoogleIdTokenVerifier({ audiences: ["${AUDIENCE}"], allowedEmails: ["${EMAIL}"] });

export default {
  async fetch(request) {
    return Response.json(await verifier.verify(await request.text()));
  },
};
`;

const google = (jwks: string): string => `
export default {
  fetch(request) {
    return request.url === "${KEYS_URL}"
      ? new Response(${JSON.stringify(jwks)}, { headers: { "cache-control": "public, max-age=3600" } })
      : new Response(null, { status: 404 });
  },
};
`;

const CONFIG = `
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = (
      modules = [(name = "worker.js", esModule = embed "worker.js")],
      compatibilityDate = "2026-12-01",
      globalOutbound = "google",
    )),
    (name = "google", worker = (
      modules = [(name = "google.js", esModule = embed "google.js")],
      compatibilityDate = "2026-12-01",
    )),
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")],
);
`;

const now = Math.floor(Date.now() / 1000);
const claims = { iss: "https://accounts.google.com", sub: "1234567890", aud: AUDIENCE, iat: now, email: EMAIL, email_verified: true };

let googleKey: CryptoKeyPair;
let otherKey: CryptoKeyPair;
let directory: string;
let workerd: Workerd | undefined;
let url: string;

const base64Url = (bytes: ArrayBuffer | Uint8Array): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

const encodeJson = (value: unknown): string => base64Url(new TextEncoder().encode(JSON.stringify(value)));

async function sign(exp: number, key = googleKey.privateKey): Promise<string> {
  const content = `${encodeJson({ alg: "RS256", kid: "k1" })}.${encodeJson({ ...claims, exp })}`;
  return `${content}.${base64Url(await crypto.subtle.sign(RSA.name, key, new TextEncoder().encode(content)))}`;
}

/** Starts workerd and resolves to the port it reports on its control descriptor. */
function serve(config: string): Promise<number> {
  const child = spawn(workerdBinary, ["serve", config, "--control-fd=3"], { stdio: ["ignore", "ignore", "pipe", "pipe"] });
  workerd = child;
  return new Promise((resolve, reject) => {
    let errors = "";
    child.stderr.on("data", (chunk) => {
      errors += chunk;
    });
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`workerd exited with ${code}: ${errors}`)));
    (child.stdio[3] as Output).on("data", (chunk) => resolve((JSON.parse(String(chunk)) as { port: number }).port));
  });
}

async function verify(token: string): Promise<unknown> {
  const response = await fetch(url, { method: "POST", body: token });
  return response.json();
}

beforeAll(async () => {
  googleKey = await crypto.subtle.generateKey(RSA, true, ["sign", "verify"]);
  otherKey = await crypto.subtle.generateKey(RSA, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", googleKey.publicKey);
  directory = await mkdtemp(`${builtin("node:os").tmpdir()}/ts-core-auth-workerd-`);

  await build({
    stdin: { contents: WORKER, resolveDir: fileURLToPath(new URL("../..", import.meta.url)) },
    bundle: true,
    format: "esm",
    platform: "neutral",
    outfile: `${directory}/worker.js`,
  });
  await writeFile(`${directory}/google.js`, google(JSON.stringify({ keys: [{ ...jwk, kid: "k1", use: "sig" }] })));
  await writeFile(`${directory}/config.capnp`, CONFIG);

  url = `http://127.0.0.1:${await serve(`${directory}/config.capnp`)}`;
}, 30_000);

afterAll(async () => {
  workerd?.kill();
  await rm(directory, { recursive: true, force: true });
});

test("a good token returns its claims", async () => {
  const exp = now + 3600;

  expect(await verify(await sign(exp))).toEqual({ ok: true, claims: { ...claims, exp } });
});

test("an expired token is refused", async () => {
  expect(await verify(await sign(now - 3600))).toEqual({ ok: false, reason: "expired" });
});

test("a token signed by another key is refused", async () => {
  expect(await verify(await sign(now + 3600, otherKey.privateKey))).toEqual({ ok: false, reason: "signature" });
});
