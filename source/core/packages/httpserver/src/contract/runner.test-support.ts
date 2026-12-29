import { userPrincipal } from "@vipengele/ts-core-common/execution-context";
import { expect } from "vitest";
import { bearerAuthenticator, type CorsOptions, type Handler, HttpServer, isHttpServerStartupError, RequestRefusedError } from "../index";
import type { Behaviour, CaseFile, CaseRequest, ContractCase } from "./cases.test-support";
import { compare, type Outcome } from "./compare.test-support";

/**
 * Sends a request to a built server, the target exactly as written and no header added that changes the
 * answer. The headers hold the `Host`, and the body is sent with its length.
 */
export type Send = (server: HttpServer, request: CaseRequest) => Promise<Response>;

/** Sends a request the way a host adapter hands it over. */
export const sendToHandle: Send = (server, { method, target, headers, body }) => {
  const sent = new Headers(headers);
  if (body !== undefined) {
    sent.set("Content-Length", String(new TextEncoder().encode(body).length));
  }
  return server.handle({ method, target, headers: sent, body: body === undefined ? null : new Blob([body]).stream() });
};

/** The members of a case's `server` that the builder is configured with. A case with another cannot run. */
const SUPPORTED_SERVER_MEMBERS: ReadonlySet<string> = new Set([
  "authenticator",
  "authorizer",
  "allowedHosts",
  "allowedOrigins",
  "cors",
  "maxBodyBytes",
]);

export function unsupportedServerMembers({ server = {} }: ContractCase): string[] {
  return Object.keys(server).filter((name) => !SUPPORTED_SERVER_MEMBERS.has(name));
}

/** Builds the server of a case and fails unless what comes of the case is what it expects. */
export async function runCase({ documents }: CaseFile, testCase: ContractCase, send: Send): Promise<void> {
  const calls: Outcome["calls"][number][] = [];
  const handlerOf =
    ({ respond, refuse }: Behaviour, catchAll: boolean): Handler =>
    async (_, { operation }) => {
      calls.push({ operation: `${operation.method} ${operation.path}`, catchAll });
      if (refuse !== undefined) {
        throw new RequestRefusedError({ status: refuse.status, code: refuse.code, message: "refused" });
      }
      const { status, contentType, body } = respond as NonNullable<Behaviour["respond"]>;
      // Bytes, since a Response gives a string a content type of its own.
      return new Response(body ? new TextEncoder().encode(body) : null, {
        status,
        headers: contentType ? { "Content-Type": contentType } : {},
      });
    };

  const asked: Outcome["asked"][number][] = [];

  const build = () => {
    const builder = HttpServer.builder().documents(...testCase.documents.map((name) => documents[name]));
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
      readonly cors?: CorsOptions;
      readonly authenticator?: readonly string[];
      readonly authorizer?: Readonly<Record<string, string>>;
    };
    builder.allowedHosts(...allowedHosts).allowedOrigins(...allowedOrigins);
    if (cors !== undefined) {
      builder.cors(cors);
    }
    if (tokens !== undefined) {
      builder.authenticator(bearerAuthenticator(async (_, token) => (tokens.includes(token) ? userPrincipal(token) : undefined)));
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
  };

  if (testCase.startup !== undefined) {
    let thrown: unknown;
    try {
      build();
    } catch (error) {
      thrown = error;
    }
    const kinds = isHttpServerStartupError(thrown) ? thrown.problems.map((problem) => problem.kind) : thrown;
    expect(Array.isArray(kinds) ? [...new Set<string>(kinds)].sort() : kinds, "the kinds of problem").toEqual(
      [...testCase.startup.problems].sort(),
    );
    return;
  }

  const request = testCase.request as CaseRequest;
  const hasHost = Object.keys(request.headers ?? {}).some((name) => name.toLowerCase() === "host");
  const headers = hasHost ? { ...request.headers } : { Host: "localhost", ...request.headers };
  const response = await send(build(), { ...request, headers });
  await compare(request, testCase.expect as NonNullable<ContractCase["expect"]>, { response, calls, asked });
}
