# @vipengele/ts-core-config

Typed service configuration, built once at start-up from declared defaults, a YAML file, the
environment and the command line.

| Entry point | What it holds |
|-------------|---------------|
| `@vipengele/ts-core-config` | `loadConfiguration`, `environmentLayer`, `argumentsLayer`, `ConfigurationError`, `CONFIGURATION_ERROR_CODE`, `isConfigurationError` and the types |
| `@vipengele/ts-core-config/file` | `yamlFileLayer` |

```sh
pnpm add @vipengele/ts-core-config
```

ESM only, side-effect free. The package does not read `process.env` or `process.argv`: a layer is
handed what it reads. Only `./file` imports the `yaml` package.

The four layers working together, errors and Workers are in the
[usage guide](https://github.com/vipengele/typescript/blob/main/docs/guides/config.md).

## `loadConfiguration`

```ts
import { environmentLayer, loadConfiguration } from "@vipengele/ts-core-config";

const { value, sources } = loadConfiguration(
  { server: { port: 8080 } },
  environmentLayer("APP", { APP_SERVER_PORT: "9090" }),
);

value.server.port; // 9090
sources.get("server.port"); // "env APP_SERVER_PORT"
```

`loadConfiguration(defaults, ...layers)` returns `{ value, sources }`. The defaults declare every key
and its type, and are not modified. A later layer wins over an earlier one, key by key. `value` has
the shape and property names of the defaults and is deeply frozen. `sources` maps each key to
`defaults` or to the source of its value.

The type of `value` is that of the defaults with each value widened to what the loader keeps: a
literal such as `"info" | "debug"` is `string`, a number or boolean literal is `number` or `boolean`,
and a tuple or `as const` list is a list of any length. Check a narrower set of values yourself.

It throws a `ConfigurationError`, code `config.invalid`, whose `problems` hold every problem found as
`{ key?, source, message }`. The message has one line for each. Test for it with
`isConfigurationError`. Only text that is not of the key's number or boolean type is quoted: the
credentials of a URL in it are masked, and it is JSON-escaped and cut to 100 characters. Any other
secret in it is shown. A list given as one string that has a bad item, and that the masking or its
length limit changes, is quoted whole, in one problem. A name the defaults do not declare is never printed, since it may be a secret
in the wrong place: the error gives its location. A declared key is named in its canonical spelling.

## Keys

A key is the path of a default in dotted snake_case: `server.maxRetries` is `server.max_retries`.
Case, `-` and `_` inside a segment are ignored when a file key or an argument name is matched. A `.`
always separates levels. Two defaults with the same matched key or the same environment name, such as
`a.b_c` and `a_b.c`, fail the load, and so does a property name that contains a `.`.

## Values

| Default | Accepted text |
|---------|---------------|
| string | any, as written |
| finite number | a finite decimal; not an empty string, hex or `Infinity` |
| boolean | `true`, `false`, `1` or `0`, ignoring case |
| array of one of these | a list, or text split on `,` with each item trimmed; empty text is an empty list |

A list of numbers or booleans needs at least one default item to be converted and checked. An empty
array holds strings, whatever its declared type: `[] as number[]` is typed `number[]` but is loaded
as strings.

A nested plain object declares nested keys. Any other default fails the load. A later layer replaces
a list whole. Text for a key that declares nested keys, or nested keys under a key that holds a
value, is a type error.

## Layers

### `environmentLayer(prefix, variables)`

Reads `server.max_retries` from `<prefix>_SERVER_MAX_RETRIES`, or from `SERVER_MAX_RETRIES` with an
empty prefix. It looks up only the names of declared keys. A variable set to `""` is a value. A number
or a boolean is read as its text and converted like a string. An array of strings, numbers and
booleans is a list: each item is read as its text, without splitting on commas, and an empty array is
an empty list. Any other value that is not a string, an array holding anything else included, is
ignored.

### `argumentsLayer(args, options?)`

Reads `--key=value`, `--key value`, and `--key` alone for a boolean, which never takes the next
argument. A repeated key takes the last. `options.aliases` maps an argument name, without its dashes,
to a key. An unknown key, a missing value, a single dash and a positional argument are errors.

An error names an argument by its declared key or alias, `argument --server.port`, and any other by
its position. An unknown key also names the nearest declared section around it, as in
`argument 3: unknown key in "server"`, or is `argument 3: unknown key` where there is none.

### `yamlFileLayer(path)`

Reads one YAML document, synchronously. `server.port: 80` and `port: 80` under `server` are the same
key. A scalar is taken as written, so `version: 1.10` is `1.10`, and `yes` is not a boolean. Aliases
are followed within the parser's limit.

A missing file and an empty one set nothing. These are errors, with the path and, where the file was
read, the line: a file that cannot be read, invalid YAML, a second document, a top level that is not
a mapping, a duplicate key, an unknown key (`<<` included), a key or list item without a value
(`null` and `~` included), a list or mapping inside a list, a key that is not a scalar, an explicit
tag, and an alias that is unresolved, recursive or expands too far. Where there is no file system,
the layer reports that files cannot be read.

An unknown key is reported by its line and the nearest declared section around it, as in
`config.yaml:12: unknown key in "server"`, or `config.yaml:12: unknown key` where there is none.

### Your own layer

A `ConfigurationLayer` is `{ read(keys) }`. `keys` lists each declared key and its type, and `read`
returns `{ values, problems }`, each value as text with its `source`. An error prints the `source` of
a value and the layer's own problems as they are, so keep undeclared names out of both. A value under
an unknown key is reported by its `source`, as in `vault: unknown key in "database"`, or
`vault: unknown key` where no declared section is around it.
