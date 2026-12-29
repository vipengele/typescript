// Builds the server of a case. It imports no test library and takes the package as an argument, so that a
// Worker can bundle it with the built package.
import { userPrincipal } from "@vipengele/ts-core-common/execution-context";
import type * as Package from "../index";
import type { Behaviour, CaseFile, ContractCase, Question } from "./cases.test-support";
import type { Outcome } from "./compare.test-support";

/** What a built server is seen to do: the handlers that run and what the authorizer is asked. */
export type Observed = { readonly calls: Outcome["calls"][number][]; readonly asked: Question[] };

/** Builds the server of a case with `api`, and has it record into `observed`. */
export function buildCaseServer(
  api: typeof Package,
  documents: CaseFile["documents"],
  testCase: ContractCase,
  { calls, asked }: Observed,
): Package.HttpServer {
  const handlerOf =
    ({ respond, refuse }: Behaviour, catchAll: boolean): Package.Handler =>
    async (_, { operation }) => {
      calls.push({ operation: `${operation.method} ${operation.path}`, catchAll });
      if (refuse !== undefined) {
        throw new api.RequestRefusedError({ status: refuse.status, code: refuse.code, message: "refused" });
      }
      const { status, contentType, body } = respond as NonNullable<Behaviour["respond"]>;
      // Bytes, since a Response gives a string a content type of its own.
      return new Response(body ? new TextEncoder().encode(body) : null, {
        status,
        headers: contentType ? { "Content-Type": contentType } : {},
      });
    };

  const builder = api.HttpServer.builder().documents(...testCase.documents.map((name) => documents[name]));
  for (const behaviour of testCase.handlers ?? []) {
    const [method, path] = behaviour.operation.split(" ") as [string, string];
    builder.handler(method, path, handlerOf(behaviour, false));
  }
  if (testCase.server?.maxBodyBytes !== undefined) {
    builder.maxBodyBytes(testCase.server.maxBodyBytes as number);
  }
  const {
    authenticator: tokens,
    authorizer: decisions,
    allowedHosts = [],
    allowedOrigins = [],
    cors,
  } = (testCase.server ?? {}) as {
    readonly allowedHosts?: readonly string[];
    readonly allowedOrigins?: readonly string[];
    readonly cors?: Package.CorsOptions;
    readonly authenticator?: readonly string[];
    readonly authorizer?: Readonly<Record<string, string>>;
  };
  builder.allowedHosts(...allowedHosts).allowedOrigins(...allowedOrigins);
  if (cors !== undefined) {
    builder.cors(cors);
  }
  if (tokens !== undefined) {
    builder.authenticator(api.bearerAuthenticator(async (_, token) => (tokens.includes(token) ? userPrincipal(token) : undefined)));
  }
  if (decisions !== undefined) {
    builder.authorizer((_, { id }, { method, path, security }) => {
      asked.push({ caller: id, operation: `${method} ${path}`, security });
      if (decisions[id] === "fail") {
        throw new Error("the authorizer cannot tell");
      }
      return decisions[id] === "allow";
    });
  }
  if (testCase.catchAll !== undefined) {
    builder.catchAll(handlerOf(testCase.catchAll, true));
  }
  return builder.build();
}

/**
 * The kinds of problem `build` fails to start with, each once and sorted: `undefined` when it starts, and
 * the text of what it throws when that is no start-up error.
 */
export function problemsOf(api: typeof Package, build: () => unknown): readonly string[] | string | undefined {
  try {
    build();
  } catch (error) {
    return api.isHttpServerStartupError(error) ? [...new Set<string>(error.problems.map(({ kind }) => kind))].sort() : String(error);
  }
  return undefined;
}
