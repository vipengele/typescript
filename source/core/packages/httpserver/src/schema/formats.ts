/**
 * The formats a schema can ask for. The texts come from requests and can be long, so no pattern here can match
 * one text in more than one way, and a rule that would need such a pattern is written out.
 */
export const formats: ReadonlyMap<string, (text: string) => boolean> = new Map([
  ["date-time", isDateTime],
  ["date", isDate],
  ["time", isTime],
  ["email", isEmail],
  ["uuid", (text: string) => /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(text)],
  ["uri", isUri],
  ["ipv4", isIpv4],
  ["ipv6", isIpv6],
  ["hostname", isHostname],
]);

/** RFC 3339, whose `T` can be in either case. */
function isDateTime(text: string): boolean {
  return /^t$/i.test(text.charAt(10)) && isDate(text.slice(0, 10)) && isTime(text.slice(11));
}

function isDate(text: string): boolean {
  const [, year, month, day] = (/^(\d{4})-(\d\d)-(\d\d)$/.exec(text) ?? []).map(Number) as [number, number, number, number];
  return month >= 1 && month <= 12 && day >= 1 && day <= daysIn(month, year);
}

function daysIn(month: number, year: number): number {
  if (month === 2) {
    return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function isTime(text: string): boolean {
  const match = /^(\d\d):(\d\d):(\d\d)(?:\.\d+)?(?:z|([+-])(\d\d):(\d\d))$/i.exec(text);
  if (match === null) {
    return false;
  }
  const [hour, minute, second] = match.slice(1, 4).map(Number) as [number, number, number];
  const [offsetHour, offsetMinute] = match.slice(5).map((part) => Number(part ?? 0)) as [number, number];
  if (hour > 23 || minute > 59 || second > 60 || offsetHour > 23 || offsetMinute > 59) {
    return false;
  }
  if (second < 60) {
    return true;
  }
  // A leap second is the last of a day in UTC, whatever it is in the offset.
  const offset = (offsetHour * 60 + offsetMinute) * (match[4] === "-" ? -1 : 1);
  return (hour * 60 + minute - offset + 1) % (24 * 60) === 0;
}

/** RFC 5321, with the lengths it allows. */
function isEmail(text: string): boolean {
  const at = text.lastIndexOf("@");
  if (at < 0 || at > 64 || text.length > 254) {
    return false;
  }
  const domain = text.slice(at + 1);
  return isLocalPart(text.slice(0, at)) && (isHostname(domain) || isAddressLiteral(domain));
}

function isLocalPart(text: string): boolean {
  return /^(?:[\w!#$%&'*+/=?^`{|}~-]+(?:\.[\w!#$%&'*+/=?^`{|}~-]+)*|"(?:[ !#-[\]-~]|\\[ -~])*")$/.test(text);
}

function isAddressLiteral(text: string): boolean {
  if (!text.startsWith("[") || !text.endsWith("]")) {
    return false;
  }
  const address = text.slice(1, -1);
  return /^ipv6:/i.test(address) ? isIpv6(address.slice(5)) : isIpv4(address);
}

/** RFC 1123. */
function isHostname(text: string): boolean {
  return text.length <= 253 && text.split(".").every((label) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label));
}

function isIpv4(text: string): boolean {
  return /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?!$)|$)){4}$/.test(text);
}

/** RFC 4291, without a zone. */
function isIpv6(text: string): boolean {
  // The longest address ends in an IPv4 one.
  if (text.length > "ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255".length) {
    return false;
  }
  const tail = text.slice(text.lastIndexOf(":") + 1);
  // An IPv4 address stands for the last two groups.
  const halves = (isIpv4(tail) ? `${text.slice(0, -tail.length)}0:0` : text).split("::");
  const groups = halves.flatMap((half) => (half === "" && halves.length === 2 ? [] : half.split(":")));
  const complete = halves.length === 2 ? groups.length < 8 : halves.length === 1 && groups.length === 8;
  return complete && groups.every((group) => /^[\da-f]{1,4}$/i.test(group));
}

/** An absolute URI of RFC 3986, with or without a fragment. */
function isUri(text: string): boolean {
  const scheme = /^[a-z][a-z\d+.-]*:/i.exec(text)?.[0];
  if (scheme === undefined || /[^\w.~!$&'()*+,;=:@/?#[\]%-]|%(?![\da-f]{2})/i.test(text)) {
    return false;
  }
  const [beforeFragment, ...fragments] = text.slice(scheme.length).split("#") as [string, ...string[]];
  const hierarchy = beforeFragment.replace(/\?.*$/, "");
  const authority = hierarchy.startsWith("//") ? (hierarchy.split("/", 3)[2] as string) : undefined;
  const afterAuthority = authority === undefined ? beforeFragment : beforeFragment.slice(authority.length + 2);
  return (
    fragments.length <= 1 &&
    // Only an address in the authority has brackets.
    !/[[\]]/.test(afterAuthority + fragments.join("")) &&
    (authority === undefined || isAuthority(authority))
  );
}

/** Judges an authority by its structure, every character of it being one a URI can have. */
function isAuthority(text: string): boolean {
  const [host, ...userinfo] = text.split("@").reverse() as [string, ...string[]];
  if (userinfo.length > 1 || /[[\]]/.test(userinfo.join(""))) {
    return false;
  }
  const [, address, name] = /^(?:\[([^[\]]*)\]|([^:[\]]*))(?::\d*)?$/.exec(host) ?? [];
  return name !== undefined || (address !== undefined && (isIpv6(address) || /^v[\da-f]+\.[\w.~!$&'()*+,;=:-]+$/i.test(address)));
}
