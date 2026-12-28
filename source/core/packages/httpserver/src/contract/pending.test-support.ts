const SHAPES = "request and response shapes";
const AUTH = "authentication and hardening";

/**
 * The cases that cannot pass, listed by file under the last capability they need that the server lacks.
 * A listed case is run and has to fail; one whose `server` the builder cannot be configured with is not
 * run.
 */
export const PENDING: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  boundary: {
    [AUTH]: [
      "an allowed host is served",
      "a host that is not allowed is misdirected",
      "an allowed origin is served",
      "an origin that is not allowed is forbidden",
      "a preflight of a secured operation needs no credentials",
      "OPTIONS without the preflight headers needs credentials",
    ],
  },
  responses: {
    [SHAPES]: [
      "a JSON response that does not match its schema is an internal error",
      "a JSON response that repeats a name is an internal error",
      "an undeclared success status is an internal error",
      "an undeclared redirect status is an internal error",
      "an undeclared content type is an internal error",
      "an undeclared client error in another content type is an internal error",
      "an undeclared server error in another content type is an internal error",
      "HEAD is checked as its GET",
    ],
  },
  routing: {
    [AUTH]: [
      "an authenticated caller gets not found for an undeclared path",
      "an authenticated caller gets method not allowed for an undeclared method",
      "the liveness probe needs no credentials",
      "the readiness probe needs no credentials",
      "the status endpoint is an undeclared path to an authenticated caller",
      "the status endpoint needs credentials",
    ],
  },
  security: {
    [AUTH]: [
      "a secured operation refuses a caller without credentials",
      "a secured operation refuses credentials the authenticator does not accept",
      "an unknown path is unauthorized without credentials",
      "an undeclared method is unauthorized without credentials",
      "an undeclared method of an open path is unauthorized without credentials",
      "HEAD of a secured operation is unauthorized without credentials",
      "an operation with no security in effect is open",
      "an empty security list opens an operation",
      "an open operation serves an escaped path value without credentials",
      "an open path value is percent-decoded after matching",
      "credentials are checked before the body is validated",
      "credentials are checked before the body is limited",
      "an operation without security inherits that of the document",
      "the security of an operation replaces that of the document",
      "the authorizer is given every alternative in order",
      "the authorizer is given every scheme and scope of an alternative",
      "the authorizer is given a scheme without scopes",
      "the authorizer is given an empty alternative",
      "the authorizer is given the GET operation for HEAD",
      "a caller the authorizer refuses is forbidden",
      "an empty alternative does not overrule the authorizer",
      "without an authorizer a secured operation is unauthorized",
      "without an authorizer an open operation is served",
      "without an authenticator a secured operation is unauthorized",
      "an open operation of a secured server checks the request",
      "an empty alternative beside others does not open the operation",
      "a refused caller is forbidden when the body is invalid",
      "a refused caller is forbidden when the body is too large",
      "an authorizer that cannot tell is an internal error",
      "a handler refusing an authorized caller is forbidden",
      "a query parameter that carries the key of a scheme is declared",
      "beside the key of a scheme an undeclared query parameter is refused",
      "the key of a scheme the operation does not name is undeclared",
    ],
  },
};
