const ORIGINS = "hosts, origins and CORS";

/**
 * The cases that cannot pass, listed by file under the last capability they need that the server lacks.
 * A listed case is run and has to fail; one whose `server` the builder cannot be configured with is not
 * run.
 */
export const PENDING: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  boundary: {
    [ORIGINS]: [
      "an allowed host is served",
      "a host that is not allowed is misdirected",
      "an allowed origin is served",
      "an origin that is not allowed is forbidden",
      "a preflight of a secured operation needs no credentials",
      "OPTIONS without the preflight headers needs credentials",
    ],
  },
};
