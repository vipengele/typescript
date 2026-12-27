/** A declared key that holds a value: its canonical dotted snake_case name and the type of that value. */
export interface ConfigurationKey {
  readonly key: string;
  readonly type: "string" | "number" | "boolean" | "list";
}

/** One value a layer has for a key, as text; a list may also come as its items. */
export interface ConfigurationValue {
  /** Matched against the declared keys ignoring case, and `-` and `_` within a segment. */
  readonly key: string;
  readonly text: string | readonly string[];
  /** Where the value comes from, as an error names it: `env APP_PORT`. */
  readonly source: string;
}

export interface ConfigurationProblem {
  readonly key?: string;
  readonly source: string;
  /** One whole line, naming the key and the source. */
  readonly message: string;
}

export interface LayerReading {
  readonly values: readonly ConfigurationValue[];
  readonly problems: readonly ConfigurationProblem[];
}

/** One place configuration values come from. */
export interface ConfigurationLayer {
  read(keys: readonly ConfigurationKey[]): LayerReading;
}

export interface Configuration<T> {
  /** The defaults' shape and property names, deeply frozen. */
  readonly value: T;
  /** Canonical key to the source of its value. */
  readonly sources: ReadonlyMap<string, string>;
}
