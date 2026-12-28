import { type SerializedError, serializeError } from "@vipengele/ts-core-common";

const NOT_AN_ERROR = "A value that is not an Error was thrown. Its content is withheld.";

/**
 * A thrown value and the chain behind it as console text: each error's type, message and stack, as
 * they are. An error's `code` and other properties, and a thrown value that is not an Error, can
 * hold a secret and are left out.
 */
export function printable(thrown: unknown): string {
  return textOf(serializeError(thrown, { maxStringLength: Number.POSITIVE_INFINITY }));
}

function textOf(error: SerializedError): string {
  const lines = [error.synthetic ? NOT_AN_ERROR : ownText(error)];
  if (error.cause !== undefined) {
    lines.push(`Caused by: ${textOf(error.cause)}`);
  }
  error.errors?.forEach((entry, index) => {
    lines.push(`errors[${index}]: ${textOf(entry)}`);
  });
  return lines.join("\n");
}

/** V8 starts a stack with `<type>: <message>`, or the type alone for an empty message; Firefox and Safari do not. */
function ownText({ type, message, stack }: SerializedError): string {
  const header = message === "" ? type : `${type}: ${message}`;
  if (!stack) {
    return header;
  }
  return `${stack}\n`.startsWith(`${header}\n`) ? stack : `${header}\n${stack}`;
}
