/** A path of a document, such as `/pets/{id}`. */
export type PathTemplate = {
  /** The path as the document writes it. */
  readonly path: string;
  /** The path with each parameter written `{}`: equal for paths that match the same requests. */
  readonly shape: string;
  /** The names of the parameters, in order. */
  readonly names: readonly string[];
};

// What a request path carries unescaped, and escapes as clients write them, in upper case. Text is compared
// with the path as sent, so other text matches no ordinary request.
const literalText = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@[\]/]|%[0-9A-F]{2})*$/;

/** Returns the template, or why `path` is none that can be served. */
export function parsePathTemplate(path: string): PathTemplate | string {
  if (!path.startsWith("/")) {
    return `path ${path} does not start with a slash`;
  }
  const names: string[] = [];
  const shape = path.replace(/\{([^{}]*)\}/g, (_, name: string) => {
    names.push(name);
    return "{}";
  });
  const literal = shape.replaceAll("{}", "");
  if (/[{}]/.test(literal)) {
    return `path ${path} has unbalanced braces`;
  }
  if (!literalText.test(literal)) {
    return `path ${path} has literal text that a request path carries percent-encoded, with upper-case hex digits`;
  }
  const unsupported = names.find((name) => name === "" || /[:/]|\*$/.test(name));
  if (unsupported !== undefined) {
    return `path ${path} has the unsupported parameter {${unsupported}}`;
  }
  if (new Set(names).size < names.length) {
    return `path ${path} has one parameter twice`;
  }
  return { path, shape, names };
}
