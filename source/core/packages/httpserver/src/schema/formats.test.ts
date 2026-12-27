import { describe, expect, it } from "vitest";
import { formats } from "./formats";

const cases: Record<string, { valid: string[]; invalid: string[] }> = {
  "date-time": {
    valid: ["2024-02-29T10:20:30Z", "1963-06-19t08:30:06.283185z", "1998-12-31T15:59:60.123-08:00"],
    invalid: ["", "2024-02-29", "2024-02-29 10:20:30Z", "2023-02-29T10:20:30Z", "2024-02-29T10:20:30", "1998-12-31T22:59:60Z"],
  },
  date: {
    valid: ["2024-02-29", "2000-02-29", "2023-04-30", "2023-12-31", "0000-01-01"],
    invalid: [
      ...["2023-02-29", "1900-02-29", "2023-04-31", "2023-01-32", "2023-00-01", "2023-13-01", "2023-01-00", "2023-1-01"],
      ...["1963-06-1\u09ea", "2023-01-01\n"],
    ],
  },
  time: {
    valid: ["10:20:30Z", "23:59:60z", "01:29:60+01:30", "00:29:60-23:30", "15:59:60-08:00", "08:30:06.5+00:20"],
    invalid: [
      ...["24:00:00Z", "00:60:00Z", "00:00:61Z", "01:02:03+24:00", "01:02:03+00:60", "12:00:00", "12:00:00.Z", "1\u09e8:00:00Z"],
      ...["22:59:60Z", "23:58:60Z", "23:59:60+01:00", "23:59:60-00:30", "08:30:06Z+00:30"],
    ],
  },
  email: {
    valid: [
      ...["a@example.com", "te~s.t@localhost", '"joe @ \\"bloggs"@example.com', "a@[127.0.0.1]", "a@[IPv6:::1]"],
      `${"a".repeat(64)}@example.com`,
    ],
    invalid: [
      ...["someone", "@example.com", ".a@example.com", "a.@example.com", "a..b@example.com", 'a"b@example.com', '"a"b"@example.com'],
      ...["a@", "a@invalid=domain.com", "a@[127.0.0.300]", "a@[::1]", "a@[127.0.0.1", "a b@example.com", "\u00e9@example.com"],
      ...[`${"a".repeat(65)}@example.com`, `a@${"a.".repeat(126)}a`],
    ],
  },
  uuid: {
    valid: ["123e4567-e89b-12d3-a456-426614174000", "2EB8AA08-aa98-11ea-B4AA-73B441D16380"],
    invalid: ["123e4567", "123e4567-e89b12d3-a456-426614174000", "g23e4567-e89b-12d3-a456-426614174000"],
  },
  uri: {
    valid: [
      ...["https://example.com/a", "http://-.~_!$&'()*+,;=:%40:80%2f::::::@example.com:80", "ldap://[2001:db8::7]/c=GB?one?two"],
      ...["urn:a:b", "a:", "file:///a", "http://[v1.a:b]:8/", "a:b?c?d#e?f/g", "http://a?b/c", "mailto:a@b.c"],
    ],
    invalid: [
      ...["relative/path", "//a.b", "", "1a:b", "a,b:c", "http://a b", "http://a/\\", "a:%4", "a:%zz", "a:b#c#d", "http://\u00e9/"],
      ...[
        "a:[b]",
        "http://a/[b]",
        "http://a?[",
        "http://a#]",
        "http://[::1",
        "http://a]",
        "http://[1.2.3.4]",
        "http://[::1]a",
        "http://a:b",
      ],
      ...["http://a@b@c", "http://[@b", "http://[v1.]"],
    ],
  },
  ipv4: {
    valid: ["192.0.2.1", "0.0.0.0", "255.255.255.255"],
    invalid: ["192.0.2.256", "192.0.2", "1.2.3.4.5", "01.2.3.4", "1.2.3.4.", "1.2.3.\u09ea", ""],
  },
  ipv6: {
    valid: [
      ...["2001:db8::1", "::", "::1", "d6::", "1:2:3:4:5:6:7:8", "::ffff:192.168.0.1", "1:2:3:4:5:6:7::"],
      "ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255",
    ],
    invalid: [
      ...["", "1", "192.0.2.1", "12345::", "1::2::3", ":::", "1:2:3:4:5:::8", "1:2:3:4:5:6:7", "1:2:3:4:5:6:7:", ":2:3:4:5:6:7:8"],
      ...["1:2:3:4:5:6:7:8:9", "1:2:3:4::5:6:7:8", "1:2:3:4:5:6:7:1.2.3.4", "1::1.2.3", "1.2.3.4::", "fe80::a%eth1", "::g", "::1 "],
    ],
  },
  hostname: {
    valid: ["api.example.com", "a", "xn--4gbwdl.xn--wgbh1c", `${"a".repeat(63)}.com`, `${"a.".repeat(126)}a`],
    invalid: ["-api.example.com", "api-.example.com", "a_b", "a..b", "a.", "", `${"a".repeat(64)}.com`, `${"a.".repeat(126)}aa`],
  },
};

it("the formats are those of the contract", () => {
  expect([...formats.keys()]).toEqual(Object.keys(cases));
});

describe.each(Object.entries(cases))("%s", (name, { valid, invalid }) => {
  const is = formats.get(name) as (text: string) => boolean;

  it.each(valid)("accepts %j", (text) => expect(is(text)).toBe(true));
  it.each(invalid)("refuses %j", (text) => expect(is(text)).toBe(false));

  // Quadratic time on texts this long exceeds the time limit many times over.
  it("judges a long text in time that grows with its length", () => {
    const starts = ["", "2024-02-29T10:20:30.", "10:20:30.", '"', "a@", "a@[ipv6:", "a:", "a://", "a://[", "a://[v1.", "a:?", "::"];
    for (const start of starts) {
      for (const part of ["1", "a", ".", ":", "-", "a.", "a:", "%41", "\\a", "@", "?", "#", "/", "["]) {
        const text = `${start}${part.repeat(300_000 / part.length)}`;
        is(text);
        is(`${text}\n`);
      }
    }
  }, 20_000);
});
