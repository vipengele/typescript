// biome-ignore-all lint/security/noSecrets: the redaction fixtures are URL and header strings, flagged only for their entropy
import * as executionContext from "@vipengele/ts-core-common/execution-context";
import {
  DateTimeParseError as CoreDateTimeParseError,
  Instant as CoreInstant,
  InvalidDateTimeError as CoreInvalidDateTimeError,
  LocalDate as CoreLocalDate,
  LocalDateTime as CoreLocalDateTime,
  LocalTime as CoreLocalTime,
  UnknownZoneError as CoreUnknownZoneError,
  ZonedDateTime as CoreZonedDateTime,
  ZoneId as CoreZoneId,
  ZoneResolutionError as CoreZoneResolutionError,
  isDateTimeParseError as coreIsDateTimeParseError,
  isInvalidDateTimeError as coreIsInvalidDateTimeError,
  isUnknownZoneError as coreIsUnknownZoneError,
  isZoneResolutionError as coreIsZoneResolutionError,
} from "@vipengele/ts-core-common/types/date-time";
import * as http from "@vipengele/ts-core-http";
import * as openapiClient from "@vipengele/ts-core-openapi-client";
import * as resilience from "@vipengele/ts-core-resilience";
import { expect, test } from "vitest";
import type {
  Attributes,
  AttributesInput,
  AttributeValue,
  Breadcrumb,
  BreadcrumbInput,
  ContextKey,
  DateSegment,
  DateSegmentType,
  DateTimeSegment,
  DateTimeSegmentType,
  DateTimeTryParseResult,
  DeriveOptions,
  Detector,
  Disambiguation,
  HourCycle,
  IsoDayOfWeek,
  IsoWeekday,
  MaskOptions,
  NameStyle,
  NormalizeAttributesOptions,
  Principal,
  PseudonymizeOptions,
  RedactStringOptions,
  SecurityContext,
  SpanLike,
  TimeSegment,
  TimeSegmentType,
  Upstream,
  ZonedDateTimeOptions,
} from "./index";
import * as umbrella from "./index";
import {
  awsAccessKey,
  bearerToken,
  composePolicies,
  contextKey,
  creditCard,
  DateTimeParseError,
  email,
  ExecutionContext,
  githubToken,
  Instant,
  InvalidDateTimeError,
  isDateTimeParseError,
  isExecutionContext,
  isInvalidDateTimeError,
  isUnknownZoneError,
  isZoneResolutionError,
  jwt,
  LocalDate,
  LocalDateTime,
  Locale,
  LocalTime,
  maskKeepLast,
  Numeric,
  normalizeAttributes,
  pseudonymize,
  redact,
  redactHeaders,
  redactQueryString,
  redactUrl,
  Scope,
  secretKeys,
  stripeKey,
  upstreamIdKey,
  userPrincipal,
  UnknownZoneError,
  VipengeleError,
  valueDetectors,
  ZonedDateTime,
  ZoneId,
  ZoneResolutionError,
} from "./index";

test("Numeric resolves from @vipengele/ts-core-common and round-trips a number", () => {
  const locale = new Locale("en-US");

  expect(Numeric.parse(Numeric.format(1234.5, locale), locale)).toBe(1234.5);
});

test("Locale resolves from @vipengele/ts-core-common/locale and exposes its calendar conventions", () => {
  const locale = new Locale("en-us");
  const style: NameStyle = "long";
  const firstDay: IsoWeekday = locale.firstDayOfWeek;
  const cycle: HourCycle = locale.hourCycle;

  expect(locale.tag).toBe("en-US");
  expect(firstDay).toBe(7);
  expect(["h11", "h12"]).toContain(cycle);
  expect(locale.monthNames(style)[0]).toBe("January");
});

test("the date-time values are the @vipengele/ts-core-common/types/date-time exports", () => {
  expect(LocalDate).toBe(CoreLocalDate);
  expect(LocalTime).toBe(CoreLocalTime);
  expect(LocalDateTime).toBe(CoreLocalDateTime);
  expect(InvalidDateTimeError).toBe(CoreInvalidDateTimeError);
  expect(DateTimeParseError).toBe(CoreDateTimeParseError);
  expect(isInvalidDateTimeError).toBe(coreIsInvalidDateTimeError);
  expect(isDateTimeParseError).toBe(coreIsDateTimeParseError);
  expect(ZoneId).toBe(CoreZoneId);
  expect(Instant).toBe(CoreInstant);
  expect(UnknownZoneError).toBe(CoreUnknownZoneError);
  expect(isUnknownZoneError).toBe(coreIsUnknownZoneError);
  expect(ZonedDateTime).toBe(CoreZonedDateTime);
  expect(ZoneResolutionError).toBe(CoreZoneResolutionError);
  expect(isZoneResolutionError).toBe(coreIsZoneResolutionError);
});

test("ZonedDateTime resolves a skipped time under a disambiguation and reports it through the umbrella guard", () => {
  const berlin = ZoneId.of("Europe/Berlin");
  const skipped = LocalDateTime.parse("2026-03-29T02:30");
  const options: ZonedDateTimeOptions = { disambiguation: "earlier" satisfies Disambiguation };

  expect(skipped.atZone(berlin).toString()).toBe("2026-03-29T03:30+02:00[Europe/Berlin]");
  expect(ZonedDateTime.of(skipped, berlin, options).toString()).toBe("2026-03-29T01:30+01:00[Europe/Berlin]");
  expect(isZoneResolutionError(captured(() => skipped.atZone(berlin, { disambiguation: "reject" })))).toBe(true);
});

test("LocalDate formats and segments a date in a locale", () => {
  const date = LocalDate.of(2026, 2, 3);
  const locale = new Locale("en-US");
  const segments: DateSegment[] = date.segments(locale);
  const types: DateSegmentType[] = segments.map((segment) => segment.type);
  const parsed: DateTimeTryParseResult<LocalDate> = LocalDate.tryParse("2026-02-03");
  const weekday: IsoDayOfWeek = date.dayOfWeek;

  expect(date.format(locale)).toBe("02/03/2026");
  expect(types).toEqual(["month", "literal", "day", "literal", "year"]);
  expect(parsed.success).toBe(true);
  expect(weekday).toBe(2);
});

test("LocalTime segments a time and names the day periods in a locale", () => {
  const locale = new Locale("en-US");
  const segments: TimeSegment[] = LocalTime.of(14, 5).segments(locale);
  const types: TimeSegmentType[] = segments.map((segment) => segment.type);

  const coreTypes = CoreLocalTime.of(14, 5)
    .segments(locale)
    .map((segment) => segment.type);

  expect(types).toEqual(coreTypes);
  expect(types).toContain("hour");
  expect(LocalTime.dayPeriods(locale)).toEqual(CoreLocalTime.dayPeriods(locale));
  expect(LocalTime.dayPeriods(locale)).toEqual({ am: "AM", pm: "PM" });
});

test("LocalDateTime segments a date and time in a locale and takes the seconds option", () => {
  const locale = new Locale("en-US");
  const dateTime = LocalDateTime.of(LocalDate.of(2026, 2, 3), LocalTime.of(14, 5, 9));
  const segments: DateTimeSegment[] = dateTime.segments(locale, { seconds: true });
  const types: DateTimeSegmentType[] = segments.map((segment) => segment.type);

  expect(segments.map((segment) => segment.value).join("")).toBe(dateTime.format(locale, { seconds: true }));
  expect(types).toContain("second");
  expect(dateTime.segments(locale).map((segment) => segment.type)).not.toContain("second");
});

test("the date-time errors are raised and recognised through the umbrella guards", () => {
  expect(() => LocalDate.of(2026, 2, 30)).toThrow(InvalidDateTimeError);
  expect(isInvalidDateTimeError(captured(() => LocalDate.of(2026, 2, 30)))).toBe(true);
  expect(isDateTimeParseError(captured(() => LocalDate.parse("nope")))).toBe(true);
});

function captured(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

test("redact resolves from @vipengele/ts-core-redaction and redacts a matched key", () => {
  expect(redact({ password: "x" }, { keys: ["password"] })).toEqual({ password: "[REDACTED]" });
});

test("secretKeys resolves from @vipengele/ts-core-redaction and redacts a secret key", () => {
  expect(redact({ password: "x", name: "n" }, secretKeys)).toEqual({ password: "[REDACTED]", name: "n" });
});

test("redactUrl resolves from @vipengele/ts-core-redaction and redacts a matched query parameter", () => {
  const options: RedactStringOptions = { policy: secretKeys };

  expect(redactUrl("https://u:p@h/?token=x", options)).toBe("https://[REDACTED]:[REDACTED]@h/?token=[REDACTED]");
});

test("redactQueryString resolves from @vipengele/ts-core-redaction and redacts a matched query parameter", () => {
  expect(redactQueryString("?token=x&a=1")).toBe("?token=[REDACTED]&a=1");
});

test("redactHeaders resolves from @vipengele/ts-core-redaction and redacts a matched header", () => {
  expect(redactHeaders({ Authorization: "Bearer x", Accept: "a" })).toEqual({ Authorization: "[REDACTED]", Accept: "a" });
});

test("composePolicies resolves from @vipengele/ts-core-redaction and composes policies end to end", () => {
  const policy = composePolicies(secretKeys, { keys: [{ segments: "ssn" }], except: ["tokenCount"] });

  expect(redact({ password: "x", ssn: "1", tokenCount: 3 }, policy)).toEqual({
    password: "[REDACTED]",
    ssn: "[REDACTED]",
    tokenCount: 3,
  });
});

test("valueDetectors resolves from @vipengele/ts-core-redaction and redacts a value inside a string", () => {
  const policy = composePolicies(secretKeys, { keys: [], detectors: valueDetectors });

  expect(redact({ message: "contact alice@example.com today" }, policy)).toEqual({ message: "contact [REDACTED] today" });
});

test("jwt resolves from @vipengele/ts-core-redaction as a detector", () => {
  const detector: Detector = jwt;

  expect(detector.pattern.test(["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxIn0", "c2ln"].join("."))).toBe(true);
});

test("bearerToken resolves from @vipengele/ts-core-redaction as a detector", () => {
  expect(bearerToken.pattern.test("Bearer abc.def")).toBe(true);
});

test("creditCard resolves from @vipengele/ts-core-redaction as a detector with a validator", () => {
  expect(creditCard.pattern.test("4242 4242 4242 4242")).toBe(true);
  expect(creditCard.validate?.("4242 4242 4242 4242")).toBe(true);
});

test("email resolves from @vipengele/ts-core-redaction as a detector", () => {
  expect(email.pattern.test("alice@example.com")).toBe(true);
});

test("awsAccessKey resolves from @vipengele/ts-core-redaction as a detector", () => {
  expect(awsAccessKey.pattern.test(["AKIA", "IOSFODNN7EXAMPLE"].join(""))).toBe(true);
});

test("githubToken resolves from @vipengele/ts-core-redaction as a detector", () => {
  expect(githubToken.pattern.test(`ghp_${"a".repeat(36)}`)).toBe(true);
});

test("stripeKey resolves from @vipengele/ts-core-redaction as a detector", () => {
  expect(stripeKey.pattern.test(`sk_live_${"a".repeat(24)}`)).toBe(true);
});

test("maskKeepLast resolves from @vipengele/ts-core-redaction and masks all but the last characters", () => {
  const options: MaskOptions = { maskChar: "#" };

  expect(redact({ card: "4242424242424242" }, { keys: ["card"] }, { replacement: maskKeepLast(4) })).toEqual({ card: "**** 4242" });
  expect(redact({ card: "4242424242424242" }, { keys: ["card"] }, { replacement: maskKeepLast(4, options) })).toEqual({
    card: "#### 4242",
  });
});

test("pseudonymize resolves from @vipengele/ts-core-redaction and yields a deterministic token", () => {
  const options: PseudonymizeOptions = { key: "k" };
  const replacement = pseudonymize(options);
  const first = redact({ id: "alice" }, { keys: ["id"] }, { replacement });
  const second = redact({ id: "alice" }, { keys: ["id"] }, { replacement });

  expect(first).toEqual(second);
  expect((first as { id: string }).id).toMatch(/^pseud_[0-9a-f]{16}$/);
});

test("VipengeleError resolves from @vipengele/ts-core-common", () => {
  class TestError extends VipengeleError {
    readonly code = "test_error";
  }

  const error = new TestError("boom");

  expect(error).toBeInstanceOf(Error);
  expect(error.code).toBe("test_error");
});

test("Scope resolves from @vipengele/ts-core-common/scope and reads back the Resource it is given", () => {
  Scope.setResource({ "service.name": "checkout" });

  expect(Scope.resource()["service.name"]).toBe("checkout");
});

test("Breadcrumb and BreadcrumbInput resolve from @vipengele/ts-core-common/execution-context and describe a recorded step", () => {
  const input: BreadcrumbInput = { message: "clicked", category: "ui", level: "info", data: { id: 1 }, time: 5 };

  const crumb: Breadcrumb = { time: input.time ?? 0, message: input.message, category: input.category, level: input.level };

  expect(crumb).toEqual({ time: 5, message: "clicked", category: "ui", level: "info" });
});

test("normalizeAttributes resolves from @vipengele/ts-core-common and produces an AttributeValue-safe record", () => {
  const input: AttributesInput = { at: new Date(0), name: "value" };
  const options: NormalizeAttributesOptions = { maxDepth: 6 };

  const result: Attributes = normalizeAttributes(input, options);
  const at: AttributeValue | undefined = result.at;

  expect(result).toEqual({ at: "1970-01-01T00:00:00.000Z", name: "value" });
  expect(at).toBe("1970-01-01T00:00:00.000Z");
});

test("every public value on @vipengele/ts-core-common/execution-context is re-exported unchanged", () => {
  const internal = new Set([
    "contextBreadcrumbs",
    "contextProperties",
    "CORRELATION_ID_HEADER",
    "REQUEST_ID_HEADER",
    "UPSTREAM_ID_HEADER",
    "UPSTREAM_SERVICE_HEADER",
  ]);

  for (const [name, value] of Object.entries(executionContext)) {
    if (internal.has(name)) {
      expect(umbrella, name).not.toHaveProperty(name);
    } else {
      expect(umbrella, name).toHaveProperty(name, value);
    }
  }
});

test("ExecutionContext resolves as a value and a type, continuing a caller under a principal with a typed property", () => {
  const region: ContextKey<string> = contextKey<string>("region");
  const upstream: Upstream = { correlationId: "op-1", upstreamId: "caller-1" };
  const options: DeriveOptions = { serviceName: "billing" };
  const principal: Principal = userPrincipal("u-42");
  const span: SpanLike = { spanContext: () => ({ traceId: "t", spanId: "s", traceFlags: 1 }) };

  const context: ExecutionContext = ExecutionContext.root().continueFrom(upstream, "GET /orders", options);
  context.authenticate(principal);
  context.set(region, "eu-west");
  const child = context.withSpan(span).child("load order");
  const security: SecurityContext | undefined = child.security;

  expect(isExecutionContext(child)).toBe(true);
  expect(child.correlationId).toBe("op-1");
  expect(child.serviceName).toBe("billing");
  expect(child.get(region)).toBe("eu-west");
  expect(child.get(upstreamIdKey)).toBe("caller-1");
  expect(child.span).toBe(span);
  expect(security?.principal_id).toBe("u-42");
});

test("every value on the @vipengele/ts-core-http root is re-exported unchanged", () => {
  for (const [name, value] of Object.entries(http)) {
    expect(umbrella, name).toHaveProperty(name, value);
  }
});

test("every value on the @vipengele/ts-core-openapi-client root is re-exported unchanged", () => {
  for (const [name, value] of Object.entries(openapiClient)) {
    expect(umbrella, name).toHaveProperty(name, value);
  }
});

test("every value on the @vipengele/ts-core-resilience root is re-exported unchanged", () => {
  for (const [name, value] of Object.entries(resilience)) {
    expect(umbrella, name).toHaveProperty(name, value);
  }
});
