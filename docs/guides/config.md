# Using `@vipengele/ts-core-config`

A guide to building a service's configuration once, at start-up. The
[package README](../../source/core/packages/config/README.md) is the reference for keys, values and
layers. The umbrella `@vipengele/ts` does not re-export this package.

## Four layers

The defaults declare every key and its type. Each layer after them replaces what came before, key by
key.

```ts
import { argumentsLayer, environmentLayer, loadConfiguration } from "@vipengele/ts-core-config";
import { yamlFileLayer } from "@vipengele/ts-core-config/file";

const defaults = {
  name: "orders",
  debug: false,
  server: { host: "127.0.0.1", port: 8080, maxRetries: 3 },
  allowedOrigins: ["http://localhost:3000"],
};

export const { value: config, sources } = loadConfiguration(
  defaults,
  yamlFileLayer("config.yaml"),
  environmentLayer("APP", process.env),
  argumentsLayer(process.argv.slice(2), { aliases: { p: "server.port" } }),
);

console.log(config);
console.log(sources);
```

With this `config.yaml`:

```yaml
server:
  host: 0.0.0.0
  port: 80
allowed_origins:
  - https://shop.example.com
  - https://admin.example.com
```

`APP_SERVER_MAX_RETRIES=5 node main.ts --p 9090 --debug` prints:

```text
{
  name: 'orders',
  debug: true,
  server: { host: '0.0.0.0', port: 9090, maxRetries: 5 },
  allowedOrigins: [ 'https://shop.example.com', 'https://admin.example.com' ]
}
Map(6) {
  'name' => 'defaults',
  'debug' => 'argument --debug',
  'server.host' => 'config.yaml:2',
  'server.port' => 'argument --p',
  'server.max_retries' => 'env APP_SERVER_MAX_RETRIES',
  'allowed_origins' => 'config.yaml:4'
}
```

`config` has the shape and the property names of the defaults, and is deeply frozen. Its type is that
of the defaults with each value widened to what the loader keeps: a literal such as
`"info" | "debug"` is `string`, a number or boolean literal is `number` or `boolean`, and a tuple or
`as const` list is a list of any length. Check a narrower set of values yourself.
`sources` maps each key to where its value came from. Log it to see why a setting is what it is.

The package never reads `process.env` or `process.argv`. You hand a layer what it reads. Pass
`process.argv.slice(2)`: the first two items are the Node executable and the script, and the layer
refuses a positional argument.

## Names

A key is the path of a default, in dotted snake_case: `server.maxRetries` is `server.max_retries`.

| Layer | `server.max_retries` is written |
|---|---|
| YAML file | `max_retries` under `server`, or `server.max_retries` |
| Environment, prefix `APP` | `APP_SERVER_MAX_RETRIES` |
| Environment, prefix `""` | `SERVER_MAX_RETRIES` |
| Arguments | `--server.max_retries=5` or `--server.max_retries 5` |

In a file key and an argument name, case, `-` and `_` do not count inside a segment, so
`--Server.max-retries` and `--server.maxRetries` name the same key. A `.` always separates levels.
An environment name is matched exactly, and only the names of declared keys are looked up.

A boolean argument can stand alone, as `--debug`. It never takes the next argument, so write
`--debug=false`. A repeated argument takes the last. An alias gives a key a second argument name.
There are no single-dash arguments.

## Values

A default is a string, a finite number, a boolean, a nested plain object, or an array of strings,
numbers or booleans. An empty array holds strings, whatever its declared type: `[] as number[]` is
typed `number[]` but is loaded as strings.

- A number is a finite decimal. An empty string, hex and `Infinity` are refused.
- A boolean is `true`, `false`, `1` or `0`, ignoring case.
- A string is taken as written, so `1.10` in YAML stays `"1.10"`.
- A list is a YAML list, or text split on `,` with each item trimmed. Empty text is an empty list. A
  later layer replaces a list whole.
- An environment variable set to `""` is a value.

A missing file and an empty one set nothing. In a file, `null`, `~` and a key with nothing after it
are errors, and so is a key the defaults do not declare. Put a space after each colon: in
`{password:x}` the whole of `password:x` is one key with no value.

## Errors

A load reports every problem of the defaults and of all layers in one `ConfigurationError`, one line
for each. This `start.ts` loads the first example, saved as `main.ts`, and prints them:

```ts
import { isConfigurationError } from "@vipengele/ts-core-config";

try {
  await import("./main.ts");
} catch (error) {
  if (!isConfigurationError(error)) {
    throw error;
  }
  console.error(error.message);
  process.exitCode = 1;
}
```

With `server.prot: 80` and `debug: yes` in `config.yaml`,
`APP_SERVER_PORT=abc node start.ts --server.prot=1 -v` prints:

```text
config.yaml:1: unknown key in "server"
debug: invalid boolean "yes" from config.yaml:2
server.port: invalid number "abc" from env APP_SERVER_PORT
argument 1: unknown key in "server"
argument 2: single-dash arguments are not accepted
```

`error.problems` holds the same lines, each as `{ key?, source, message }`.

Only text that is not of the key's number or boolean type is quoted, list items included. The
credentials of a URL in it are masked, and it is JSON-escaped and cut to 100 characters. Any other
secret given to a number or boolean key appears in the error. No other problem quotes a value.

A list given as one string has one problem for each bad item. When masking the whole text changes it,
or the text is longer than the 8192 characters the masking keeps, the error has one problem quoting
the whole text instead: a comma in a password would otherwise split it into pieces that are not
masked.

A name the defaults do not declare is never printed, since it may be a secret in the wrong place, as
in `{password:x}` or `--password:x`. The error gives its location instead: the file and line, the
position of the argument, or the `source` given by a layer of your own. An unknown key also names the
nearest declared section around it, where there is one. Declared keys and sections are named in their
canonical spelling, and an argument given by an alias is named by that alias.

## Workers

A Worker has no file and no command line. Its bindings are the environment, and they arrive with the
request, so load on the first one and keep the result.

```ts
import { environmentLayer, loadConfiguration } from "@vipengele/ts-core-config";

const defaults = { greeting: "Hello", retry: { maxAttempts: 3 } };

let config: typeof defaults | undefined;

export default {
  fetch(_request: Request, env: Record<string, unknown>): Response {
    config ??= loadConfiguration(defaults, environmentLayer("APP", env)).value;
    return new Response(`${config.greeting}, ${config.retry.maxAttempts} attempts`);
  },
};
```

With the variables `APP_GREETING = "Hi"` and `APP_RETRY_MAX_ATTEMPTS = "5"`, it answers
`Hi, 5 attempts`. A number or a boolean, as `"vars": { "APP_RETRY_MAX_ATTEMPTS": 5 }` gives, is read
as its text and converted like a string. A JSON array of these, as
`"vars": { "APP_ALLOWED_ORIGINS": ["https://shop.example.com"] }` gives, sets a list key, one item
each, and is a type error for any other key. A binding of any other kind, such as a KV namespace or an
array holding an object, is ignored.

The root entry carries no YAML parser. Only `@vipengele/ts-core-config/file` imports `yaml`, so a
bundle that does not import it does not carry it. Where there is no file system, as in a browser,
`yamlFileLayer` fails the load with an error that says files cannot be read there.
