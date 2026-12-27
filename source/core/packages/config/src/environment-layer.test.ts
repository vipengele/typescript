import { expect, test } from "vitest";
import { environmentLayer, loadConfiguration } from "./index";

const defaults = { server: { maxRetries: 3 }, name: "x" };

test("a key is read from its prefixed upper snake_case name", () => {
  const { value, sources } = loadConfiguration(defaults, environmentLayer("APP", { APP_SERVER_MAX_RETRIES: "5", SERVER_MAX_RETRIES: "9" }));

  expect(value.server.maxRetries).toBe(5);
  expect(sources.get("server.max_retries")).toBe("env APP_SERVER_MAX_RETRIES");
});

test("an empty prefix adds no leading underscore", () => {
  const layer = environmentLayer("", { SERVER_MAX_RETRIES: "5", _NAME: "no" });

  expect(loadConfiguration(defaults, layer).value).toEqual({ server: { maxRetries: 5 }, name: "x" });
});

test("only the names of declared keys are looked up", () => {
  const layer = environmentLayer("APP", { APP_SERVER: "1", APP_OTHER: "2", APP_server_max_retries: "3" });

  expect(loadConfiguration(defaults, layer).value).toEqual(defaults);
});

test("an empty variable is a value", () => {
  expect(loadConfiguration(defaults, environmentLayer("APP", { APP_NAME: "" })).value.name).toBe("");
});

test("a value that is not a string is ignored", () => {
  const layer = environmentLayer("APP", { APP_NAME: { get: () => "kv" }, APP_SERVER_MAX_RETRIES: 7 });

  expect(loadConfiguration(defaults, layer).value).toEqual(defaults);
});

test("an inherited property is not a variable", () => {
  const layer = environmentLayer("APP", Object.create({ APP_NAME: "inherited" }) as Record<string, unknown>);

  expect(loadConfiguration(defaults, layer).value.name).toBe("x");
});
