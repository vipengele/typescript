import type { RedactionPolicy } from "./key-matcher";
import { resolveLimits, truncateString } from "./limits";
import { formDecode, type RedactStringOptions } from "./query-string";
import { redactUrl } from "./url";

const SCHEME_CHARACTER = /[A-Za-z0-9+.-]/;

const ASCII_LETTER = /[A-Za-z]/;

/** A character that ends a URL in text. `(`, `)` and `'` do not: URL serialisation leaves them unencoded in userinfo and the query. */
const URL_TERMINATOR = /[\s"<>]/;

const SENTENCE_PUNCTUATION = ".,;:!";

/** A parameter's `=` and its value, up to the next parameter, the fragment or the end of the URL. */
const PARAMETER_VALUE = /=([^&#\s"<>]*)/g;

/** A scheme's last character and its `:`, the `:` written or percent-encoded. One character, so the test stays linear. */
const SCHEME_COLON = /[a-z0-9+.-](?::|%3a)/i;

/** A surrogate with no pair, which `encodeURIComponent` throws on. */
const LONE_SURROGATE = /\p{Surrogate}/u;

/**
 * `text` with every URL-shaped run — a scheme starting with a letter, `://`, then everything up to
 * whitespace, `"`, `<` or `>`, or, when `cutAtNextScheme` is set, up to the scheme of the next
 * `scheme://` — passed through `redactUrl`. Trailing sentence punctuation, a `)` with no `(` to close
 * and a `'` with no `'` to pair stay outside the URL. One linear scan: every character is walked a
 * bounded number of times, so a long text cannot stall the caller.
 */
function redactUrlRuns(text: string, cutAtNextScheme: boolean, options: RedactStringOptions): string {
  const pieces: string[] = [];
  let copied = 0;
  let scanned = 0;
  for (let separator = text.indexOf("://"); separator !== -1; separator = text.indexOf("://", scanned)) {
    let start = separator;
    // Stops at or after `scanned`: what precedes it is the text's start, a "/", a terminator or another non-scheme character.
    while (SCHEME_CHARACTER.test(text.charAt(start - 1))) {
      start--;
    }
    while (start < separator && !ASCII_LETTER.test(text.charAt(start))) {
      start++;
    }
    if (start === separator) {
      scanned = separator + 3;
      continue;
    }
    const next = cutAtNextScheme ? text.indexOf("://", separator + 3) : -1;
    const limit = next === -1 ? text.length : next;
    let end = separator + 3;
    let opens = 0;
    let closes = 0;
    let quotes = 0;
    for (; end < limit && !URL_TERMINATOR.test(text.charAt(end)); end++) {
      const character = text.charAt(end);
      opens += character === "(" ? 1 : 0;
      closes += character === ")" ? 1 : 0;
      quotes += character === "'" ? 1 : 0;
    }
    if (next !== -1 && end === next) {
      // Stops at the "/" of "://" at the latest.
      while (SCHEME_CHARACTER.test(text.charAt(end - 1))) {
        end--;
      }
    }
    let urlEnd = end;
    // The "/" of "://" reaches the `break`, so the trim never passes it.
    for (;;) {
      const character = text.charAt(urlEnd - 1);
      if (character === ")" && closes > opens) {
        closes--;
      } else if (character === "'" && quotes % 2 === 1) {
        quotes--;
      } else if (!SENTENCE_PUNCTUATION.includes(character)) {
        break;
      }
      urlEnd--;
    }
    pieces.push(text.slice(copied, start), redactUrl(text.slice(start, urlEnd), options));
    copied = urlEnd;
    scanned = end;
  }
  pieces.push(text.slice(copied));
  return pieces.join("");
}

/** `text` read whole, then cut at each next `scheme://`, as {@link redactUrlsInText} describes. */
function redactLiteralUrls(text: string, options: RedactStringOptions): string {
  return redactUrlRuns(redactUrlRuns(text, false, options), true, options);
}

/**
 * `text` with the URLs in every parameter value that holds a percent escape and a scheme's colon
 * redacted. Such a value is form-decoded once, read both as one whole URL and as text, redacted and
 * percent-encoded again; one in which nothing is redacted is kept byte-for-byte. A value that cannot be decoded, or encoded again, cannot be checked,
 * so it is replaced whole.
 */
function redactEncodedUrls(text: string, options: RedactStringOptions): string {
  return text.replace(PARAMETER_VALUE, (parameter: string, value: string) => {
    if (!value.includes("%") || !SCHEME_COLON.test(value)) return parameter;
    const decoded = formDecode(value);
    if (decoded === undefined || LONE_SURROGATE.test(decoded)) return "=[REDACTED]";
    const redacted = redactLiteralUrls(redactUrl(decoded, options), options);
    return redacted === decoded ? parameter : `=${encodeURIComponent(redacted)}`;
  });
}

/**
 * Returns `text`, such as an error's message or stack, with every URL in it that has a `scheme://`
 * redacted as {@link redactUrl} redacts one, and the rest kept as written. The result is cut to 8192
 * UTF-16 code units, suffixed with `"…[truncated]"`, after redaction, and no URL's parameters are
 * dropped, so no cut hides a secret from the scan.
 *
 * The text is read two ways: each run whole, which catches a query parameter after a nested URL and a
 * `://` inside a query value or a password, then each run cut at the next `scheme://`, which catches
 * the userinfo of a nested or glued URL. A secret either reading finds is replaced; `[REDACTED]` holds
 * no `://`, so the second reading finds no URL the first one made. A nested URL in a query value whose
 * own password holds an unencoded `://` can still leak, and text glued before a URL with no path can be
 * redacted with it.
 *
 * Last, a parameter value holding a percent escape and a scheme's colon is decoded once, read both as one
 * whole URL and as a text of its own and, when that changes it, percent-encoded again, so its markers
 * read `%5BREDACTED%5D`. One that cannot be decoded becomes `[REDACTED]`. A URL encoded more than once is not found. Encoding a value turns an
 * `@` in it into `%40`, so done any earlier this would hide the userinfo of a URL whose password holds a `=`.
 */
export function redactUrlsInText(text: string, policy: RedactionPolicy): string {
  const options: RedactStringOptions = {
    policy,
    maxStringLength: Number.POSITIVE_INFINITY,
    maxBreadth: Number.POSITIVE_INFINITY,
  };
  return truncateString(redactEncodedUrls(redactLiteralUrls(text, options), options), resolveLimits());
}
