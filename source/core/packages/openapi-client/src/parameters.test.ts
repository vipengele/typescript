// biome-ignore-all lint/security/noSecrets: the expected query strings are high-entropy text, not secrets
import { describe, expect, it } from "vitest";
import { isOpenApiRequestError } from "./errors";
import { type ParameterStyles, type ParameterValues, writeParameters } from "./parameters";

const COLOR = {
  primitive: "blue",
  array: ["blue", "black", "brown"],
  object: { R: 100, G: 200, B: 150 },
} as const;

type Kind = keyof typeof COLOR;

/** What `writeParameters` throws. */
function refusalOf(path: string, values: ParameterValues, styles?: ParameterStyles) {
  try {
    writeParameters("get", path, values, styles);
  } catch (error) {
    if (isOpenApiRequestError(error)) {
      return error;
    }
    throw error;
  }
  throw new Error("the parameters were written");
}

const query = (color: unknown, styles?: ParameterStyles) => writeParameters("get", "/t", { query: { color } }, styles).url;
const inPath = (color: unknown, explode?: boolean) =>
  writeParameters("get", "/t/{color}", { path: { color } }, explode === undefined ? {} : { path: { color: { explode } } }).url;
const inHeader = (color: unknown, explode?: boolean) =>
  writeParameters("get", "/t", { header: { color } }, explode === undefined ? {} : { header: { color: { explode } } }).headers;

describe("the simple style", () => {
  it.each<[Kind, boolean, string]>([
    ["primitive", false, "blue"],
    ["primitive", true, "blue"],
    ["array", false, "blue,black,brown"],
    ["array", true, "blue,black,brown"],
    ["object", false, "R,100,G,200,B,150"],
    ["object", true, "R=100,G=200,B=150"],
  ])("writes %s with explode %s in the path and in a header", (kind, explode, expected) => {
    expect(inPath(COLOR[kind], explode)).toBe(`/t/${expected}`);
    expect(inHeader(COLOR[kind], explode)).toEqual([["color", expected]]);
  });

  it("does not explode unless told to", () => {
    expect(inPath(COLOR.object)).toBe("/t/R,100,G,200,B,150");
    expect(inHeader(COLOR.object)).toEqual([["color", "R,100,G,200,B,150"]]);
  });
});

describe("the query styles", () => {
  it.each<[string, boolean, Kind, string]>([
    ["form", false, "primitive", "color=blue"],
    ["form", false, "array", "color=blue,black,brown"],
    ["form", false, "object", "color=R,100,G,200,B,150"],
    ["form", true, "primitive", "color=blue"],
    ["form", true, "array", "color=blue&color=black&color=brown"],
    ["form", true, "object", "R=100&G=200&B=150"],
    ["spaceDelimited", false, "array", "color=blue%20black%20brown"],
    ["spaceDelimited", false, "object", "color=R%20100%20G%20200%20B%20150"],
    ["pipeDelimited", false, "array", "color=blue|black|brown"],
    ["pipeDelimited", false, "object", "color=R|100|G|200|B|150"],
    ["deepObject", true, "object", "color[R]=100&color[G]=200&color[B]=150"],
  ])("writes %s with explode %s of %s", (style, explode, kind, expected) => {
    const styles = { query: { color: { style, explode } } } as ParameterStyles;
    expect(query(COLOR[kind], styles)).toBe(`/t?${expected}`);
  });

  it("is form with explode by default", () => {
    expect(query(COLOR.array)).toBe("/t?color=blue&color=black&color=brown");
  });

  it.each<[string, boolean, Kind]>([
    ["spaceDelimited", false, "primitive"],
    ["spaceDelimited", true, "array"],
    ["spaceDelimited", true, "object"],
    ["pipeDelimited", false, "primitive"],
    ["pipeDelimited", true, "array"],
    ["deepObject", true, "primitive"],
    ["deepObject", true, "array"],
    ["deepObject", false, "object"],
  ])("refuses %s with explode %s of %s, which the style table leaves undefined", (style, explode, kind) => {
    const styles = { query: { color: { style, explode } } } as ParameterStyles;
    expect(refusalOf("/t", { query: { color: COLOR[kind] } }, styles)).toMatchObject({ location: "query", parameter: "color" });
  });

  it("writes several parameters in the order given, encoding names and values", () => {
    const { url } = writeParameters("get", "/t", { query: { "a b": "&=+", é: ["ü", "/?#"], f: { "k&": "%2e" } } });
    expect(url).toBe("/t?a%20b=%26%3D%2B&%C3%A9=%C3%BC&%C3%A9=%2F%3F%23&k%26=%252e");
  });

  it("encodes the keys of a deep object", () => {
    expect(query({ "a]b": "c" }, { query: { color: { style: "deepObject", explode: true } } })).toBe("/t?color[a%5Db]=c");
  });
});

describe("an object's names in the query", () => {
  const deep = { style: "deepObject", explode: true } as const;

  it.each<[string, Record<string, unknown>, ParameterStyles?]>([
    ["a sibling after it", { filter: { owner: "secret" }, owner: "u" }],
    ["a sibling before it", { owner: "u", filter: { owner: "secret" } }],
    ["a sibling given as undefined", { filter: { owner: "secret" }, owner: undefined }],
    ["a sibling whose name is encoded", { "a b": "u", filter: { "a b": "secret" } }],
    ["another object", { other: { owner: "u" }, filter: { owner: "secret" } }],
    ["a sibling named like a deep object's", { "filter[owner]": "u", filter: { owner: "secret" } }, { query: { filter: deep } }],
    ["a deep object's", { other: { a: "u" }, filter: { "other[a]": "secret" } }, { query: { other: deep } }],
  ])("are refused when one is the name of %s", (_, values, styles) => {
    const error = refusalOf("/t", { query: values }, styles);
    expect(error).toMatchObject({ location: "query", parameter: "filter" });
    expect(error.cause).toBeUndefined();
    expect(`${error.message} ${error.stack} ${JSON.stringify(error)}`).not.toMatch(/secret|owner/);
  });

  it.each<[string, Record<string, unknown>, ParameterStyles?]>([
    ["/things?action=list", { filter: { action: "delete" } }],
    ["/?list={x}#top", { filter: { list: "other" } }],
    ["/things?a%20b=1", { filter: { "a b": "2" } }],
    ["/things?filter[owner]=u", { filter: { owner: "v" } }, { query: { filter: deep } }],
    ["/things?filter=all", { filter: "mine" }],
  ])("are refused when the query of %s holds one", (path, query, styles) => {
    expect(refusalOf(path, { path: { x: "1" }, query }, styles)).toMatchObject({ location: "query", parameter: "filter" });
  });

  it("are written beside the template's query when it does not hold them", () => {
    const { url } = writeParameters("get", "/things?action=list#action", { query: { filter: { state: "open" } } });
    expect(url).toBe("/things?action=list&state=open#action");
  });

  it("are written when no other parameter has them, its own name among them", () => {
    const { url } = writeParameters("get", "/t", { query: { owner: "u", filter: { filter: 1, state: "open" } } });
    expect(url).toBe("/t?owner=u&filter=1&state=open");
  });
});

describe("values", () => {
  it("writes numbers, booleans and big integers", () => {
    expect(query([0, false, 2n])).toBe("/t?color=0&color=false&color=2");
  });

  it("writes an empty string as an empty value", () => {
    expect(query("")).toBe("/t?color=");
    expect(inHeader("")).toEqual([["color", ""]]);
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["an empty array", []],
    ["an empty object", {}],
    ["an array of nothing", [undefined, null]],
    ["an object of nothing", { a: undefined, b: null }],
  ])("omits %s from the query and headers, and counts it as missing in the path", (_, value) => {
    expect(writeParameters("get", "/t", { query: { q: value }, header: { h: value } })).toEqual({ url: "/t", headers: [] });
    expect(refusalOf("/t/x{id}", { path: { id: value } })).toMatchObject({ location: "path", parameter: "id" });
  });

  it("leaves undefined and null items and members out", () => {
    // biome-ignore lint/suspicious/noSparseArray: a hole is left out like undefined
    expect(query(["a", , null, undefined, "b"])).toBe("/t?color=a&color=b");
    expect(inHeader({ a: undefined, b: 1, c: null }, true)).toEqual([["color", "b=1"]]);
  });

  it("writes an object that has no prototype", () => {
    expect(query(Object.assign(Object.create(null), { a: 1 }))).toBe("/t?a=1");
  });

  it.each([
    ["a date", new Date(0)],
    ["a map", new Map([["a", 1]])],
    ["a function", () => "a"],
    ["a symbol", Symbol("a")],
    ["a nested array", [["a"]]],
    ["an object in an array", [{ a: 1 }]],
    ["a nested object", { a: { b: 1 } }],
    ["an array in an object", { a: [1] }],
  ])("refuses %s in every location", (_, value) => {
    expect(refusalOf("/t/{v}", { path: { v: value } })).toMatchObject({ location: "path", parameter: "v" });
    expect(refusalOf("/t", { query: { v: value } })).toMatchObject({ location: "query", parameter: "v" });
    expect(refusalOf("/t", { header: { v: value } })).toMatchObject({ location: "header", parameter: "v" });
  });
});

describe("the path", () => {
  it.each(["/", "?", "#", "\\", "%2e%2e", "%2F", "a b", "é€😀", "\t\n\r", "...", "a.", ";=&,"])("keeps %j within its segment", (value) => {
    const { url } = writeParameters("get", "/a/{id}/b", { path: { id: value } });
    const segments = new URL(url, "http://api.test").pathname.split("/");
    expect(segments.map(decodeURIComponent)).toEqual(["", "a", value, "b"]);
  });

  it("keeps every ASCII character within its segment and query value", () => {
    const value = String.fromCharCode(...Array.from({ length: 128 }, (_, code) => code));
    const url = new URL(writeParameters("get", "/a/{id}/b", { path: { id: value }, query: { q: value } }).url, "http://api.test");
    expect(url.pathname.split("/").map(decodeURIComponent)).toEqual(["", "a", value, "b"]);
    expect(url.searchParams.get("q")).toBe(value);
    expect(url.hash).toBe("");
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["/a/{id}/b", { id: "" }, "id"],
    ["/a/{id}/b", { id: "." }, "id"],
    ["/a/{id}", { id: ".." }, "id"],
    ["/a/{x}{y}/b", { x: ".", y: "." }, "x"],
    ["/a/{x}{y}", { x: "", y: "" }, "x"],
    ["/a/.{y}", { y: "." }, "y"],
    ["/a/%2E{y}", { y: "." }, "y"],
    ["/a/{y}%2e", { y: "" }, "y"],
    ["/a/{id}", { id: [".."] }, "id"],
  ])("refuses to fill %s with %j", (path, values, parameter) => {
    expect(refusalOf(path, { path: values })).toMatchObject({ location: "path", parameter });
  });

  describe.each(["/buckets/{bucket}/{key}#acl", "/buckets/{bucket}/{key}?uploads", "/buckets/{bucket}\\{key}"])("of %s", (path) => {
    const pathnameOf = (url: string) => new URL(url, "http://api.test").pathname;

    it.each(["..", ".", ""])("refuses %j, which would change the route", (key) => {
      expect(refusalOf(path, { path: { bucket: "b", key } })).toMatchObject({ location: "path", parameter: "key" });
      expect(pathnameOf(path.replace("{bucket}", "b").replace("{key}", key))).toMatch(/^\/buckets\/(b\/)?$/);
    });

    it("takes an ordinary value", () => {
      const { url } = writeParameters("get", path, { path: { bucket: "b", key: "k" } });
      expect(url).toBe(path.replace("{bucket}", "b").replace("{key}", "k"));
      expect(pathnameOf(url)).toBe("/buckets/b/k");
    });
  });

  it.each(["..", ".", ""])("takes %j after the template's first ? or #, where it is no segment", (x) => {
    for (const path of ["/?list={x}", "/?{x}", "/a?b=/{x}", "/a#/{x}", "/a#b?/{x}/c"]) {
      expect(writeParameters("get", path, { path: { x } }).url).toBe(path.replace("{x}", x));
    }
  });

  it.each([
    ["/a#acl", "/a?x=1#acl"],
    ["/a?uploads", "/a?uploads&x=1"],
    ["/a?uploads#acl", "/a?uploads&x=1#acl"],
    ["/a?", "/a?x=1"],
    ["/a#b?", "/a?x=1#b?"],
  ])("writes the query of %s before the fragment, joined to the template's own", (path, expected) => {
    expect(writeParameters("get", path, { query: { x: 1 } }).url).toBe(expected);
    expect(writeParameters("get", path, {}).url).toBe(path);
  });

  it("fills a placeholder whose name holds a ? or #", () => {
    expect(writeParameters("get", "/a/{b?}/{c#}", { path: { "b?": "x", "c#": "y" } }).url).toBe("/a/x/y");
    expect(refusalOf("/a/{b?}", { path: { "b?": ".." } })).toMatchObject({ location: "path", parameter: "b?" });
  });

  it("leaves the template's own segments as they are", () => {
    expect(writeParameters("get", "/a/./{id}//", { path: { id: "x" } }).url).toBe("/a/./x//");
    expect(writeParameters("get", "/a/{x}.{y}", { path: { x: "", y: "json" } }).url).toBe("/a/.json");
  });

  it("refuses a missing parameter", () => {
    expect(refusalOf("/a/{id}", {})).toMatchObject({ location: "path", parameter: "id" });
  });

  it.each(["__proto__", "constructor", "toString"])("reads only its own %s", (name) => {
    expect(refusalOf(`/a/{${name}}`, { path: {} })).toMatchObject({ parameter: name });
    const values = { [name]: "x" };
    expect(writeParameters("get", `/a/{${name}}`, { path: values }, { path: {} }).url).toBe("/a/x");
    expect(writeParameters("get", "/a", { query: values, header: values }, { query: {}, header: {} })).toEqual({
      url: `/a?${name}=x`,
      headers: [[name, "x"]],
    });
  });
});

describe("a header", () => {
  it("is not percent-encoded", () => {
    expect(inHeader("a b/%?é")).toEqual([["color", "a b/%?é"]]);
  });

  it.each(["a\r\nb: c", "a\nb", "a\0b", "€", "\ud800"])("refuses %j", (value) => {
    expect(refusalOf("/t", { header: { h: value } })).toMatchObject({ location: "header", parameter: "h" });
  });

  it("refuses a name Headers refuses", () => {
    expect(refusalOf("/t", { header: { "a b": "c" } })).toMatchObject({ location: "header", parameter: "a b" });
  });
});

describe("a refusal", () => {
  it.each<[string, ParameterValues]>([
    ["path", { path: { id: "secret\ud800" } }],
    ["query", { path: { id: "x" }, query: { id: "secret\ud800" } }],
    ["header", { path: { id: "x" }, header: { id: "secret\n." } }],
  ])("of a %s parameter names the request and not the value", (location, values) => {
    const error = refusalOf("/a/{id}", values);
    expect(error).toMatchObject({ method: "GET", path: "/a/{id}", location, parameter: "id" });
    expect(error.cause).toBeUndefined();
    expect(`${error.message} ${error.stack} ${JSON.stringify(error)}`).not.toContain("secret");
  });
});
