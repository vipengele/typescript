import { HttpServerConfigError, RequestRefusedError } from "../errors";
import type { ServerRequest } from "../pipeline";

// The authority of a target in absolute form.
const absolute = /^[a-z][a-z0-9+.-]*:\/\/([^/?]*)/i;

// A name or an IP literal, and a port. Two Host headers are joined by a comma, which it does not hold.
const authority = /^([a-z0-9._-]+|\[[0-9a-f:.]+\])(?::\d+)?$/i;

// No DNS name has a last label of digits or is bracketed, so nobody can own one that is served as an IP literal.
const ipLiteral = /^(?:\[.+\]|\d{1,3}(?:\.\d{1,3}){3})$/;

/**
 * Reads the hosts of a builder call, in lower case.
 *
 * @throws HttpServerConfigError when one is not a name or an IP literal, with or without a port.
 */
export function readHosts(hosts: readonly string[]): readonly string[] {
  return hosts.map((host) => {
    if (typeof host !== "string" || !authority.test(host)) {
      throw new HttpServerConfigError(`an allowed host must be a name with or without a port, not ${JSON.stringify(host)}`);
    }
    return host.toLowerCase();
  });
}

/**
 * Returns the host stage: it refuses a request for a host that is not `localhost`, an IP literal or in `allowed`.
 * The authority of a target in absolute form is the host, whatever the `Host` header says (RFC 9112, section
 * 3.2.2). A request that names no host at all passes, since a browser always names one.
 */
export function createHostCheck(allowed: ReadonlySet<string>): (request: Pick<ServerRequest, "target" | "headers">) => void {
  return ({ target, headers }) => {
    const sent = (absolute.exec(target)?.[1] ?? headers.get("Host"))?.toLowerCase();
    if (sent === undefined) {
      return;
    }
    const name = authority.exec(sent)?.[1];
    if (name === undefined || !(name === "localhost" || ipLiteral.test(name) || allowed.has(name) || allowed.has(sent))) {
      throw new RequestRefusedError({ status: 421, code: "misdirected_request", message: "the server does not serve this host" });
    }
  };
}
