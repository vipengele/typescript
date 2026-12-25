import type { AttributesInput } from "@vipengele/ts-core-common";
import { composePolicies, type RedactionPolicy, redact, redactUrl, redactUrlsInText, valueDetectors } from "@vipengele/ts-core-redaction";
import type { HttpBody } from "../body";

/** The most bytes of a body a record carries as content. */
const MAX_BODY_BYTES = 65_536;

/** How long a response body is read for, in milliseconds. */
const MAX_READ_MS = 1_000;

/** The length `redactUrlsInText` cuts its result to; a longer result is one it cut. */
const URL_PASS_LENGTH = 8_192;

const REDACTED = "[REDACTED]";

/** Leaves a text whole, for the pass that follows. */
const UNCUT = { maxStringLength: Number.POSITIVE_INFINITY, maxBreadth: Number.POSITIVE_INFINITY };

/** The end of a JSON key, its quote written plainly or as the `\u0022` some serialisers put in a stringified document. */
const JSON_KEY = /(?:"|\\u0022)\s*:/;

/**
 * A text starting with `name=value`. A URL's own `=` comes after a `:`, `/`, `?` or `#`, which a name
 * cannot hold, and an `=` or `==` ending the text is base64 padding.
 */
const FORM_START = /^\s*[^\s=:/?#]+=(?!=?\s*$)/;

const PERCENT_ESCAPE = /%[0-9a-f]{2}/i;

const FORM_MEDIA_TYPE = "application/x-www-form-urlencoded";

/** Keys that hold a secret in a body, beyond `secretKeys`, which also matches headers and query parameters. */
const BODY_SECRET_KEYS = [
  "code verifier",
  "assertion",
  "otp",
  "passcode",
  "passphrase",
  "pin",
  "cvv",
  "cvc",
  "ssn",
  "device code",
  "user code",
  "verification uri complete",
  "auth req id",
  "auth code",
  "saml response",
  "totp",
  "mfa code",
  "2fa code",
  "two factor code",
  "one time code",
  "sms code",
  "verification code",
  "confirmation code",
  "login code",
  "reset code",
  "recovery code",
  "recovery codes",
  "backup code",
  "backup codes",
  "security answer",
  "security code",
  "card code",
  "card verification",
  "csc",
].map((segments) => ({ segments }));

/** The top-level names that mark a body as an OAuth request, whose `code` is an authorization code. */
const OAUTH_REQUEST_KEYS = ["grant_type", "grantType", "client_id", "code_verifier", "codeVerifier", "redirect_uri", "redirectUri"];

/**
 * An integer long enough to be a card number. 13 digits are left out: epoch-millisecond timestamps
 * have 13, and about one in ten passes the Luhn check, so a 13-digit card sent as a number is written.
 */
const CARD_LENGTH_INTEGER = /^-?\d{14,19}$/;

/** What is known of a body: its bytes when they were read whole, its size in bytes when that is known. */
export type CapturedBody = { readonly bytes?: Uint8Array; readonly size?: number };

/** The policies a body is redacted with. */
export type BodyRedaction = {
  /** Applied to every URL quoted in a string value or a key. */
  readonly urls: RedactionPolicy;
  /** Applied to the parsed body: `urls` with the body-only keys and `valueDetectors` added. */
  readonly content: RedactionPolicy;
  /** Applied in place of `content` to an OAuth request: `content` with the key `code` added. */
  readonly oauthContent: RedactionPolicy;
};

/** The {@link BodyRedaction} for a filter's `policy`. Compose once per filter: a policy is normalized once per object. */
export function bodyRedaction(policy: RedactionPolicy): BodyRedaction {
  const content = composePolicies(policy, { keys: BODY_SECRET_KEYS, detectors: valueDetectors });
  return { urls: policy, content, oauthContent: composePolicies(content, { keys: ["code"] }) };
}

/** How a body of the given `Content-Type` is parsed, or `undefined` when its content is never logged. */
function parserFor(contentType: string | null): "json" | "form" | undefined {
  const mediaType = (contentType ?? "").replace(/;.*/s, "").trim().toLowerCase();
  if (mediaType === FORM_MEDIA_TYPE) {
    return "form";
  }
  return mediaType === "application/json" || mediaType.endsWith("+json") ? "json" : undefined;
}

/**
 * `text` with every URL in it redacted, at its full length. `redactUrlsInText` cuts its result, and
 * a cut here would hide a secret from the detectors that run next, so each run between the
 * characters that end a URL goes through it alone. A run it cuts even so is replaced whole. It
 * finds a URL by its `://` or by a percent escape, so a relative URL goes through `redactUrl`.
 */
function redactUrls(text: string, policy: RedactionPolicy): string {
  return text.replace(/[^\s"<>]+/g, (written) => {
    const run = written.includes("://") || !/[?#]|\/\//.test(written) ? written : redactUrl(written, { policy, ...UNCUT });
    if (!run.includes("://") && !run.includes("%")) {
      return run;
    }
    const redacted = redactUrlsInText(run, policy);
    return redacted.length > URL_PASS_LENGTH ? REDACTED : redacted;
  });
}

/** Whether `text` holds a JSON or form document, whose keys no key rule is matched against. */
function carriesDocument(text: string): boolean {
  return JSON_KEY.test(text) || FORM_START.test(text);
}

/**
 * `piece`, or the marker when it holds a percent escape and decoding it once shows a secret or
 * leaves it unread: it does not decode, is encoded again, carries a document, or redacts to
 * something else. The decoded text is also read as one URL, since a decoded space would split it.
 */
function redactEscaped(piece: string, redaction: BodyRedaction): string {
  if (!PERCENT_ESCAPE.test(piece)) {
    return piece;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(piece.replaceAll("+", " "));
  } catch {
    return REDACTED;
  }
  if (PERCENT_ESCAPE.test(decoded) || carriesDocument(decoded)) {
    return REDACTED;
  }
  const urlsRedacted = redactUrls(redactUrl(decoded, { policy: redaction.urls }), redaction.urls);
  return redact(urlsRedacted, redaction.content) === decoded ? piece : REDACTED;
}

/**
 * `text`, a string value or a key, without the secrets the detectors cannot see: replaced whole when
 * it carries a document, or else with its URLs and then its percent-encoded pieces redacted. Nothing
 * nested is parsed, so the cost stays linear whatever the nesting.
 */
function redactText(text: string, redaction: BodyRedaction): string {
  if (carriesDocument(text)) {
    return REDACTED;
  }
  return redactUrls(text, redaction.urls).replace(/[^\s"'<>&=?#]+/g, (piece) => redactEscaped(piece, redaction));
}

/** A form as an object of names to values, a repeated name holding an array. `fromEntries` keeps a `__proto__` name an own key. */
function parseForm(text: string, redactValue: (value: string) => string): unknown {
  const fields = new Map<string, string[]>();
  for (const [name, value] of new URLSearchParams(text)) {
    const values = fields.get(name) ?? [];
    values.push(redactValue(value));
    fields.set(name, values);
  }
  return Object.fromEntries([...fields].map(([name, values]) => [name, values.length === 1 ? values[0] : values]));
}

/**
 * `text`, a JSON body, with every number a detector matches written as a string of its digits, for
 * the redaction of the parsed body to replace. The digits are scanned as the body writes them: a
 * parsed integer past 2^53 has lost digits.
 */
function quoteCardNumbers(text: string, policy: RedactionPolicy): string {
  // Strings are consumed whole so that their digits are left alone. The closing quote is optional:
  // were it required, a 64 KiB body of unterminated quotes would be rescanned from each one.
  return text.replace(/"(?:[^"\\]+|\\.)*"?|-?\d[\d.eE+-]*/gs, (token) => {
    if (token.startsWith('"')) {
      return token;
    }
    const digits = /^-?\d+$/.test(token) ? token : String(Number(token));
    return CARD_LENGTH_INTEGER.test(digits) && redact(digits, policy) !== digits ? `"${digits}"` : token;
  });
}

/**
 * `value`, a redacted body, with every object key redacted as text: `redactText`, then the detectors.
 * It takes the redacted copy so that key rules and `except` match the names the body holds. A
 * redacted name another key holds is suffixed `#2`, `#3` and so on, so no entry is lost.
 */
function redactKeys(value: unknown, redaction: BodyRedaction): unknown {
  if (Array.isArray(value)) {
    return value.map((item: unknown) => redactKeys(item, redaction));
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const entries = Object.entries(value);
  const taken = new Set(entries.map(([key]) => key));
  // The last suffix tried per name, so that colliding keys do not probe the same names again.
  const suffixes = new Map<string, number>();
  return Object.fromEntries(
    entries.map(([key, entry]) => {
      const name = redact(redactText(key, redaction), redaction.content, {
        maxStringLength: Number.POSITIVE_INFINITY,
      }) as string;
      let unique = name;
      if (name !== key) {
        let suffix = suffixes.get(name) ?? 1;
        while (taken.has(unique)) {
          unique = `${name}#${++suffix}`;
        }
        suffixes.set(name, suffix);
        taken.add(unique);
      }
      return [unique, redactKeys(entry, redaction)];
    }),
  );
}

/**
 * The attributes describing `body` under `name`: its parsed and redacted content, or its size alone
 * under `<name>_size`, or nothing when neither is known. Never throws: a body that does not decode,
 * parse or redact is described by its size.
 *
 * URLs are redacted before the detectors run: the e-mail detector matches a URL's `password@host`,
 * and with the `@` gone the rest of the userinfo reads as plain text. Strings are cut once, by
 * `redact`, after both passes. Breadth is left to the Logger, whose marker then counts every entry.
 */
export function bodyAttributes(
  name: "http.request.body" | "http.response.body",
  body: CapturedBody,
  contentType: string | null,
  redaction: BodyRedaction,
): AttributesInput {
  const { bytes, size } = body;
  const parser = parserFor(contentType);
  if (bytes !== undefined && bytes.byteLength <= MAX_BODY_BYTES && parser !== undefined) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const redactValue = (value: string): string => redactText(value, redaction);
      const revive = (_key: string, value: unknown): unknown => (typeof value === "string" ? redactValue(value) : value);
      const parsed: unknown =
        parser === "form" ? parseForm(text, redactValue) : JSON.parse(quoteCardNumbers(text, redaction.content), revive);
      const oauth = parsed !== null && OAUTH_REQUEST_KEYS.some((key) => Object.hasOwn(parsed as object, key));
      const policy = oauth ? redaction.oauthContent : redaction.content;
      const redacted = redact(parsed, policy, { maxBreadth: Number.POSITIVE_INFINITY });
      return { [name]: redactKeys(redacted, redaction) };
    } catch {
      // Described by its size.
    }
  }
  return size === undefined ? {} : { [`${name}_size`]: size };
}

/**
 * The attributes describing a request body, read from `body` without consuming it. A stream, an
 * async iterable, a `Blob` and `FormData` are never read; of these only a `Blob` has a known size.
 */
export function requestBodyAttributes(
  body: HttpBody | null | undefined,
  contentType: string | null,
  redaction: BodyRedaction,
): AttributesInput {
  let captured: CapturedBody = {};
  let type = contentType;
  if (typeof body === "string" || body instanceof URLSearchParams) {
    const bytes = new TextEncoder().encode(String(body));
    captured = { bytes, size: bytes.byteLength };
    // `fetch` sends this type itself when the request names none.
    type ??= typeof body === "string" ? null : FORM_MEDIA_TYPE;
  } else if (body instanceof ArrayBuffer) {
    captured = { bytes: new Uint8Array(body), size: body.byteLength };
  } else if (ArrayBuffer.isView(body)) {
    captured = { bytes: new Uint8Array(body.buffer, body.byteOffset, body.byteLength), size: body.byteLength };
  } else if (body instanceof Blob) {
    captured = { size: body.size };
  }
  return bodyAttributes("http.request.body", captured, type, redaction);
}

/**
 * Reads `stream` whole, or resolves `undefined` once it holds more than {@link MAX_BODY_BYTES},
 * {@link MAX_READ_MS} pass or `signal` aborts. Rejects when the stream errors.
 *
 * `stream` is one branch of a tee, whose `cancel` settles only once the other branch is cancelled
 * too: it is never awaited. Cancelling the reader ends a pending `read` at once.
 */
async function readWithin(stream: ReadableStream<Uint8Array>, signal: AbortSignal | undefined): Promise<Uint8Array | undefined> {
  const reader = stream.getReader();
  let stopped = false;
  const stop = (): void => {
    stopped = true;
    reader.cancel().catch(() => undefined);
  };
  const timer = setTimeout(stop, MAX_READ_MS);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (stopped) {
        return undefined;
      }
      if (done) {
        break;
      }
      size += value.byteLength;
      // Negated so that a chunk that is not bytes, whose size is NaN, stops the read as well.
      if (!(size <= MAX_BODY_BYTES)) {
        return undefined;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    stop();
  }
}

/**
 * What a record can say of `response`'s body, read from a clone so the caller's own stays unread.
 * Only a body whose content could be logged is read, and the size comes from `Content-Length` when
 * the read does not finish. That header counts encoded bytes, so it is no size under a
 * `Content-Encoding`. Never rejects, and settles within {@link MAX_READ_MS}.
 */
export async function captureResponseBody(response: Response, signal: AbortSignal | undefined): Promise<CapturedBody> {
  if (response.body === null) {
    return {};
  }
  const { headers } = response;
  const length = headers.get("content-length") ?? "";
  const declared = /^\d+$/.test(length) ? Number(length) : undefined;
  const unread: CapturedBody = headers.has("content-encoding") || !Number.isSafeInteger(declared) ? {} : { size: declared };
  if (parserFor(headers.get("content-type")) === undefined || (declared ?? 0) > MAX_BODY_BYTES || signal?.aborted === true) {
    return unread;
  }
  try {
    const bytes = await readWithin(response.clone().body as ReadableStream<Uint8Array>, signal);
    return bytes === undefined ? unread : { bytes, size: bytes.byteLength };
  } catch {
    return unread;
  }
}
