import type { HttpClient } from "@vipengele/ts-core-http";
import type { ParameterStyles } from "./parameters";
import { createRequest, type OpenApiClient, type OpenApiClientOptions } from "./request";
import type { ApiShape, Method } from "./shape";

/**
 * A client for the API `Api` describes, sending every call through `http`: its base URL, filters and
 * `fetch` apply to them as to any other request.
 */
export function createOpenApiClient<Api extends ApiShape>(http: HttpClient, options?: OpenApiClientOptions<Api>): OpenApiClient<Api> {
  const styles: Readonly<Record<string, ParameterStyles | undefined>> = { ...(options?.styles as object | undefined) };
  const start = (method: Method) => (path: string) => {
    const operation = `${method.toUpperCase()} ${path}`;
    return createRequest({
      http,
      method,
      path,
      styles: Object.hasOwn(styles, operation) ? styles[operation] : undefined,
      values: {},
      handled: [],
      attributes: [],
    });
  };
  return {
    get: start("get"),
    put: start("put"),
    post: start("post"),
    patch: start("patch"),
    delete: start("delete"),
    head: start("head"),
    options: start("options"),
  } as unknown as OpenApiClient<Api>;
}
