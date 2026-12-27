import { type Alias, isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument, visit } from "yaml";
import { keyMatcher, matchedKey } from "../keys";
import type { ConfigurationKey, ConfigurationLayer, ConfigurationProblem, ConfigurationValue, LayerReading } from "../types";

interface FileSystem {
  readFileSync(path: string, encoding: "utf8"): string;
}

/** The built-in, reached without a `node:` import, or `undefined` in a runtime that has none. */
function fileSystem(): FileSystem | undefined {
  const runtime = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  return runtime?.getBuiltinModule?.("node:fs") as FileSystem | undefined;
}

// The parser's own messages can quote the file, so only its error codes are used.
function reasonFor(code: string): string {
  if (code === "MULTIPLE_DOCS") {
    return "a second document is not accepted";
  }
  return code === "TAG_RESOLVE_FAILED" ? "an explicit tag is not accepted" : `invalid YAML (${code})`;
}

function readText(path: string, text: string, keys: readonly ConfigurationKey[]): LayerReading {
  const values: ConfigurationValue[] = [];
  const problems: ConfigurationProblem[] = [];
  const lines = new LineCounter();
  // `schema` holds against a `%YAML 1.1` directive, which would turn `<<` into a merge. `logLevel`
  // keeps the parser off the console, and unlike "silent" still reports a second document.
  const document = parseDocument(text, {
    lineCounter: lines,
    logLevel: "error",
    prettyErrors: false,
    schema: "core",
    uniqueKeys: false,
  });

  const at = (node: unknown): string => {
    const [offset] = (node as { range: [number, ...number[]] }).range;
    return `${path}:${lines.linePos(offset).line}`;
  };
  const report = (node: unknown, reason: string, key?: string): void => {
    const source = at(node);
    problems.push({ ...(key === undefined ? {} : { key }), source, message: `${source}: ${reason}` });
  };

  for (const error of document.errors) {
    report({ range: error.pos }, reasonFor(error.code));
  }
  if (problems.length > 0) {
    return { values, problems };
  }

  let expanding: Alias | undefined;
  visit(document, {
    Node(_, node) {
      if (node.tag !== undefined) {
        report(node, "an explicit tag is not accepted");
      }
    },
    Alias(_, alias) {
      const expand = alias.toJSON;
      alias.toJSON = (argument, context) => {
        expanding = alias;
        return expand.call(alias, argument, context);
      };
    },
  });
  if (problems.length > 0) {
    return { values, problems };
  }
  // The conversion is run for the parser's limit on alias expansion, which makes following the aliases
  // below safe.
  try {
    document.toJS({ mapAsMap: true });
  } catch {
    report(expanding, expanding?.resolve(document) === undefined ? "unresolved alias" : "too many aliases");
    return { values, problems };
  }

  const resolve = (node: unknown): unknown => (isAlias(node) ? node.resolve(document) : node);
  const match = keyMatcher(keys);
  const given = new Set<string>();
  const open = new Set<unknown>();

  // A name that is no declared key or section may hold a value: `{password:x}` in a flow mapping is one
  // key with no value. Such a name is left out of the problem.
  const reportNamed = (node: unknown, key: string, named: (quoted: string) => string, unnamed: string): void => {
    const found = match(key);
    if (found === undefined || found.kind === "nested") {
      report(node, unnamed);
    } else {
      report(node, named(JSON.stringify(key)), key);
    }
  };
  const duplicate = (node: unknown, key: string): void => {
    reportNamed(node, key, (quoted) => `duplicate key ${quoted}`, "a duplicate key");
  };
  const valueless = (node: unknown, key: string): void => {
    reportNamed(node, key, (quoted) => `key ${quoted} without a value`, "a key without a value");
  };

  const set = (node: unknown, key: string, value: string | readonly string[]): void => {
    const matched = matchedKey(key);
    if (given.has(matched)) {
      duplicate(node, key);
    } else {
      given.add(matched);
      values.push({ key, text: value, source: at(node) });
    }
  };

  const listItems = (items: readonly unknown[], key: string): readonly string[] => {
    const texts: string[] = [];
    for (const item of items) {
      const node = resolve(item);
      if (!isScalar(node)) {
        report(item, `key ${JSON.stringify(key)} has a list or mapping inside its list`, key);
      } else if (node.value === null) {
        report(item, `key ${JSON.stringify(key)} has a list item without a value`, key);
      } else {
        texts.push(node.source as string);
      }
    }
    return texts;
  };

  const mapping = (items: readonly { key: unknown; value: unknown }[], prefix: string): void => {
    const names = new Set<string>();
    for (const pair of items) {
      const nameNode = resolve(pair.key);
      if (!isScalar(nameNode)) {
        report(pair.key, "a key must be a scalar");
        continue;
      }
      const name = nameNode.source as string;
      const key = prefix + name;
      if (names.has(name)) {
        duplicate(pair.key, key);
        continue;
      }
      names.add(name);
      const node = resolve(pair.value);
      if (name === "<<") {
        report(pair.key, `unknown key ${JSON.stringify(key)}`, key);
      } else if (isMap(node) && node.items.length > 0) {
        if (open.has(node)) {
          report(pair.value, "recursive alias", key);
        } else {
          open.add(node);
          mapping(node.items, `${key}.`);
          open.delete(node);
        }
      } else if (isMap(node)) {
        // An empty mapping sets nothing in a section; an unknown name is left for the loader to refuse.
        const found = match(key);
        if (found === undefined) {
          set(pair.key, key, "");
        } else if (found.kind !== "section") {
          valueless(pair.key, key);
        }
      } else if (isSeq(node)) {
        set(pair.key, key, listItems(node.items, key));
      } else if (!isScalar(node) || node.value === null) {
        valueless(pair.key, key);
      } else {
        set(pair.key, key, node.source as string);
      }
    }
  };

  const top = document.contents;
  if (isMap(top)) {
    open.add(top);
    mapping(top.items, "");
  } else if (top !== null && !(isScalar(top) && top.value === null && top.source === "")) {
    report(top, "the top level must be a mapping");
  }
  return { values, problems };
}

/**
 * Reads a YAML file, synchronously and on each `read`. `server: {port: 80}` and `server.port: 80` are
 * the same key, and a scalar is handed on as it is written. A missing file sets nothing. Where there
 * is no file system, such as a browser, the layer only reports that.
 */
export function yamlFileLayer(path: string): ConfigurationLayer {
  const failed = (reason: string): LayerReading => ({ values: [], problems: [{ source: path, message: `${path}: ${reason}` }] });
  return {
    read(keys) {
      const files = fileSystem();
      if (files === undefined) {
        return failed("files cannot be read in this runtime");
      }
      let text: string;
      try {
        text = files.readFileSync(path, "utf8");
      } catch (error) {
        const { code } = error as { code?: string };
        return code === "ENOENT" ? { values: [], problems: [] } : failed(`cannot be read (${code})`);
      }
      return readText(path, text, keys);
    },
  };
}
