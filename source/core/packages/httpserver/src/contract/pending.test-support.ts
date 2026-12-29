/**
 * The cases that cannot pass, listed by file under the last capability they need that the server lacks.
 * A listed case is run and has to fail; one whose `server` the builder cannot be configured with is not
 * run.
 */
export const PENDING: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {};
