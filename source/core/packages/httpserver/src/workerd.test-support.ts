import { build } from "esbuild";
import { afterAll, beforeAll } from "vitest";

// The parts of the built-ins used here are typed by hand.
type Output = { on(event: "data", listener: (chunk: unknown) => void): void };
type Workerd = {
  readonly stderr: Output;
  readonly stdio: readonly unknown[];
  on(event: "error", listener: (error: Error) => void): void;
  on(event: "exit", listener: (code: number | null) => void): void;
  kill(): void;
};
type Incoming = {
  readonly statusCode: number;
  readonly rawHeaders: readonly string[];
  on(event: "data", listener: (chunk: Uint8Array<ArrayBuffer>) => void): void;
  on(event: "end", listener: () => void): void;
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
  (
    id: "node:http",
  ): {
    request(
      options: { host: string; port: string; method: string; path: string; headers: Readonly<Record<string, string>> },
      onResponse: (response: Incoming) => void,
    ): { on(event: "error", listener: (error: Error) => void): void; end(body?: string): void };
  };
  (id: "node:module"): { createRequire(from: string): (id: "workerd") => { default: string } };
  (id: "node:os"): { tmpdir(): string };
  (id: "node:url"): { fileURLToPath(url: URL): string };
};

const config = (bindings: Readonly<Record<string, string>>) => `
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = (
      modules = [(name = "worker.js", esModule = embed "worker.js")],
      compatibilityDate = "2026-12-01",
      bindings = [${Object.entries(bindings)
        .map(([name, text]) => `(name = ${JSON.stringify(name)}, text = ${JSON.stringify(text)})`)
        .join(", ")}],
    )),
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")],
);
`;

/**
 * Bundles the module `source`, whose imports are resolved from the directory `from`, and serves it in real
 * workerd, without compatibility flags, with `bindings` as its text bindings, for the tests of the calling
 * file. `url` is set once they run.
 */
export function useWorker(source: string, from: URL, bindings: Readonly<Record<string, string>> = {}): { readonly url: string } {
  const worker = { url: "" };
  const builtin = (globalThis as unknown as { process: { getBuiltinModule: Builtins } }).process.getBuiltinModule;
  const { mkdtemp, rm, writeFile } = builtin("node:fs/promises");
  // The package's default export is the path of the platform's binary.
  const workerdBinary = builtin("node:module").createRequire(import.meta.url)("workerd").default;
  let directory: string;
  let workerd: Workerd | undefined;

  /** Starts workerd and resolves to the port it reports on its control descriptor. */
  const serve = (config: string): Promise<number> => {
    const child = builtin("node:child_process").spawn(workerdBinary, ["serve", config, "--control-fd=3"], {
      stdio: ["ignore", "ignore", "pipe", "pipe"],
    });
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
  };

  beforeAll(async () => {
    directory = await mkdtemp(`${builtin("node:os").tmpdir()}/ts-core-httpserver-workerd-`);
    await build({
      stdin: { contents: source, resolveDir: builtin("node:url").fileURLToPath(from) },
      bundle: true,
      format: "esm",
      platform: "neutral",
      outfile: `${directory}/worker.js`,
    });
    await writeFile(`${directory}/config.capnp`, config(bindings));
    worker.url = `http://127.0.0.1:${await serve(`${directory}/config.capnp`)}`;
  }, 30_000);

  afterAll(async () => {
    workerd?.kill();
    await rm(directory, { recursive: true, force: true });
  });

  return worker;
}

/**
 * Sends a request to the server at `url` with its target and headers as written, which `fetch` does not
 * do: it normalises the one and replaces the `Host` of the other. A body is sent with its length.
 */
export function sendVerbatim(
  url: string,
  {
    method,
    target,
    headers = {},
    body,
  }: { readonly method: string; readonly target: string; readonly headers?: Readonly<Record<string, string>>; readonly body?: string },
): Promise<Response> {
  const builtin = (globalThis as unknown as { process: { getBuiltinModule: Builtins } }).process.getBuiltinModule;
  const { hostname, port } = new URL(url);
  const sent = body === undefined ? headers : { ...headers, "Content-Length": String(new TextEncoder().encode(body).length) };
  return new Promise((resolve, reject) => {
    const request = builtin("node:http").request({ host: hostname, port, method, path: target, headers: sent }, (response) => {
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const answered = new Headers();
        for (let index = 0; index < response.rawHeaders.length; index += 2) {
          answered.append(response.rawHeaders[index] as string, response.rawHeaders[index + 1] as string);
        }
        const content = chunks.length === 0 ? null : new Blob(chunks);
        resolve(new Response(content, { status: response.statusCode, headers: answered }));
      });
    });
    request.on("error", reject);
    request.end(body);
  });
}
