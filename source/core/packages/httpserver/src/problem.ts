import type { RequestRefusedError } from "./errors";

// The titles of Go's `http.StatusText`; any other status has an empty one.
const titles: Readonly<Record<number, string>> = {
  200: "OK",
  201: "Created",
  202: "Accepted",
  203: "Non-Authoritative Information",
  204: "No Content",
  205: "Reset Content",
  206: "Partial Content",
  207: "Multi-Status",
  208: "Already Reported",
  226: "IM Used",
  300: "Multiple Choices",
  301: "Moved Permanently",
  302: "Found",
  303: "See Other",
  304: "Not Modified",
  305: "Use Proxy",
  307: "Temporary Redirect",
  308: "Permanent Redirect",
  400: "Bad Request",
  401: "Unauthorized",
  402: "Payment Required",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  406: "Not Acceptable",
  407: "Proxy Authentication Required",
  408: "Request Timeout",
  409: "Conflict",
  410: "Gone",
  411: "Length Required",
  412: "Precondition Failed",
  413: "Request Entity Too Large",
  414: "Request URI Too Long",
  415: "Unsupported Media Type",
  416: "Requested Range Not Satisfiable",
  417: "Expectation Failed",
  418: "I'm a teapot",
  421: "Misdirected Request",
  422: "Unprocessable Entity",
  423: "Locked",
  424: "Failed Dependency",
  425: "Too Early",
  426: "Upgrade Required",
  428: "Precondition Required",
  429: "Too Many Requests",
  431: "Request Header Fields Too Large",
  451: "Unavailable For Legal Reasons",
  500: "Internal Server Error",
  501: "Not Implemented",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
  505: "HTTP Version Not Supported",
  506: "Variant Also Negotiates",
  507: "Insufficient Storage",
  508: "Loop Detected",
  510: "Not Extended",
  511: "Network Authentication Required",
};

/** Whether `status` can be the status of a response. */
export function isFinalStatus(status: number): boolean {
  return Number.isInteger(status) && status >= 200 && status <= 599;
}

/** Whether a response of `status` can have no body. */
export function forbidsBody(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
}

/**
 * The problem details (RFC 9457) answer of a refused request. A status no response can have is
 * answered 500. A `Cache-Control` of the refusal wins over `no-store`; a redirection gets none of the
 * refusal's headers. The server sends every response with `X-Content-Type-Options: nosniff`.
 */
export function problemResponse(refusal: RequestRefusedError, instance: string, requestId: string): Response {
  const status = isFinalStatus(refusal.status) ? refusal.status : 500;
  const headers = new Headers(status >= 300 && status <= 399 ? undefined : refusal.headers);
  headers.delete("Content-Length");
  headers.delete("Transfer-Encoding");
  if (!headers.has("Cache-Control")) {
    headers.set("Cache-Control", "no-store");
  }
  if (!headers.has("X-Content-Type-Options")) {
    headers.set("X-Content-Type-Options", "nosniff");
  }
  headers.set("Content-Type", "application/problem+json");
  const body = {
    type: "about:blank",
    title: titles[status] ?? "",
    status,
    detail: refusal.message,
    instance,
    code: refusal.code,
    request_id: requestId,
    errors: refusal.errors.length === 0 ? undefined : refusal.errors.map(({ in: place, path, message }) => ({ in: place, path, message })),
  };
  return new Response(forbidsBody(status) ? null : JSON.stringify(body), { status, headers });
}
