// What a request path carries unescaped, beside the `%` of an escape.
const unescaped = /[^A-Za-z0-9\-._~!$&'()*+,;=:@[\]/%]+/g;

const brokenEscape = /%(?![0-9A-Fa-f]{2})/;

const escapes = /(?:%[0-9A-Fa-f]{2})+/g;

// The scheme and authority of a target in absolute form.
const origin = /^[A-Za-z][A-Za-z0-9+.-]*:(?:\/\/[^/]*)?/;

/** The path of a request target as sent: without the query, and without the scheme and authority of the absolute form. */
export function pathOfTarget(target: string): string {
  return (target.split("?", 1)[0] as string).replace(origin, "");
}

/** The query of a request target as sent, without its `?`: empty when there is none. */
export function queryOfTarget(target: string): string {
  const start = target.indexOf("?");
  return start < 0 ? "" : target.slice(start + 1);
}

/** Whether every `%` of `text` begins an escape. */
export function isEscapedWell(text: string): boolean {
  return !brokenEscape.test(text);
}

/** Escapes the characters a request path does not carry as they are, keeping the escapes it has. */
export function escapePath(path: string): string {
  return path.replace(unescaped, (run) =>
    Array.from(new TextEncoder().encode(run), (byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join(""),
  );
}

/** Decodes the escapes of `text` as UTF-8, a byte that is none becoming U+FFFD. A `%` that begins no escape stays. */
export function decodePath(text: string): string {
  return text.replace(escapes, (run) =>
    new TextDecoder("utf-8", { ignoreBOM: true }).decode(Uint8Array.from(run.slice(1).split("%"), (byte) => Number.parseInt(byte, 16))),
  );
}
