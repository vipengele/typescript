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
  /** Where the value comes from, printed in an error as it is: `env APP_PORT`. It holds no undeclared name, which may be a secret. */
  readonly source: string;
}

export interface ConfigurationProblem {
  /** The canonical name of the declared key or section, absent when the problem is about neither. */
  readonly key?: string;
  readonly source: string;
  /** One whole line, naming the source, and the key where there is one. */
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

/**
 * What a loaded `T` is sure to hold. A value is converted to the runtime type of its default, so no
 * literal type or list length holds. The exception is an empty default list: it is loaded as strings
 * whatever its declared item type, so `[] as number[]` is typed `number[]` and holds strings.
 */
type Loaded<T> = T extends string
  ? string
  : T extends number
    ? number
    : T extends boolean
      ? boolean
      : T extends readonly (infer Item)[]
        ? T extends unknown[]
          ? LoadedItem<Item>[]
          : readonly LoadedItem<Item>[]
        : T extends object
          ? { [Name in keyof T]: Loaded<T[Name]> }
          : T;

type LoadedItem<Item> = [Item] extends [never] ? string : Loaded<Item>;

export interface Configuration<T> {
  /**
   * The defaults' shape and property names, each value widened to what the loader keeps, deeply
   * frozen. The exception is an empty default list: it is loaded as strings whatever its declared
   * item type, so `[] as number[]` is typed `number[]` and holds strings.
   */
  readonly value: Loaded<T>;
  /** Canonical key to the source of its value. */
  readonly sources: ReadonlyMap<string, string>;
}
