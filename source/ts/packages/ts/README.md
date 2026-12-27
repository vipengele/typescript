# @vipengele/ts

The batteries-included umbrella package of the vipengele TypeScript framework. It re-exports the
public surface of the `@vipengele/ts-core-*` packages from one entry point, so an application
depends on a single package. It re-exports:

- `Numeric`, `Locale` (with `HourCycle`, `IsoWeekday`, `NameStyle`) and the date-time values
  `LocalDate`, `LocalTime`, `LocalDateTime`, `Instant`, `ZoneId` and `ZonedDateTime` (with
  `DateTimeParseError`, `InvalidDateTimeError`, `UnknownZoneError`, `ZoneResolutionError`,
  `isDateTimeParseError`, `isInvalidDateTimeError`, `isUnknownZoneError`, `isZoneResolutionError` and
  the `DateSegment`, `DateSegmentType`, `DateTimeSegment`, `DateTimeSegmentType`, `TimeSegment`,
  `TimeSegmentType`, `DateTimeTryParseResult`, `Disambiguation`, `IsoDayOfWeek` and `ZonedDateTimeOptions` types);
- `Scope` (`resource` and `setResource`), `normalizeAttributes` (with its types) and `VipengeleError`;
- the execution context: `ExecutionContext`, `contextKey`, `requestIdKey`, `upstreamIdKey`,
  `upstreamServiceKey`, `userPrincipal`, `systemPrincipal`, `isExecutionContext`,
  `isValidCorrelationId`, `isValidServiceName`, `InvalidContextKeyError`, `InvalidEntryPointError`,
  `InvalidPrincipalError`, `RootContextStartedError`, `SecurityContextError` with their guards, and
  the `Breadcrumb`, `BreadcrumbInput`, `ContextKey`, `DeriveOptions`, `Principal`, `SecurityContext`, `SpanLike` and `Upstream` types;
- from redaction, `redact`, `secretKeys`, `composePolicies`, `redactUrl`, `redactQueryString` and
  `redactHeaders` (with `RedactionPolicy`, `KeyMatcher`, `RedactOptions`, `RedactStringOptions`,
  `Replacement`);
- the root of `@vipengele/ts-core-http` (`HttpClient`, `filter`, `Order`, the OAuth2 and resilience
  filters, `HttpStatusError` and the other errors with their guards, and their types) and the root of
  `@vipengele/ts-core-resilience` (`createRetry`, `createTimeout`, `createCircuitBreaker`,
  `createRateLimiter`, `createBulkhead`, `compose`, `createRegistry`, `defaultRegistry`, the
  `ResilienceError` family and their types);
- the root of `@vipengele/ts-core-openapi-client` (`createOpenApiClient`, `OpenApiRequestError` and
  `OpenApiUnexpectedAnswerError` with their guards, and the `ApiShape`, `FromOpenApiTypescript`,
  `OpenApiAnswer`, `OpenApiClient`, `OpenApiClientOptions`, `OpenApiRequest`, `OperationShape` and
  `ParameterStyle` types).

Runtime detection, the logger, the error reporter, the http `./logging` and `./response-cache`
sub-paths are not re-exported; import them from `@vipengele/ts-core-common/runtime`,
`@vipengele/ts-core-observability`, `@vipengele/ts-core-http/logging` and
`@vipengele/ts-core-http/response-cache`.

```sh
pnpm add @vipengele/ts
```

Runs in the browser and in Node 24+. ESM only, side-effect free.

## Execution context

An `ExecutionContext` stands for one execution — a request, a job, a start-up — and is passed as an
argument. Every one descends from `ExecutionContext.root()`. The
[execution context guide](https://github.com/vipengele/typescript/blob/main/docs/guides/execution-context.md)
covers it in full.

```ts
import { contextKey, ExecutionContext, userPrincipal } from "@vipengele/ts";

const orderId = contextKey<string>("order_id");

const request = ExecutionContext.root().newUnitOfWork("GET /orders");
request.authenticate(userPrincipal("u-42"));
request.set(orderId, "o-9");

const query = request.child("load order");
query.correlationId === request.correlationId; // true
query.get(orderId); // "o-9"
query.security?.principal_id; // "u-42"
```

## Numeric

Locale-aware `parse`, `tryParse` and `format` for numbers. Each takes a `Locale` and falls back to
`Locale.default()` when it is omitted.

```ts
import { Locale, Numeric } from "@vipengele/ts";

const de = new Locale("de-DE");

Numeric.format(1234.5, de); // "1.234,5"
Numeric.parse("1.234,5", de); // 1234.5
Numeric.tryParse("abc", de); // { success: false }
```

## Locale

A BCP 47 language tag and the calendar and clock conventions it carries. `Locale.default()` is the
runtime's own locale. Month names run January..December and weekday names Monday..Sunday, whatever
the locale's own first day of the week; `firstDayOfWeek` is ISO-numbered, 1 (Monday) through 7
(Sunday).

```ts
import { Locale } from "@vipengele/ts";

const locale = new Locale("en-us");

locale.tag; // "en-US"
locale.uses24Hour; // false
locale.hourCycle; // "h12"
locale.firstDayOfWeek; // 7
locale.monthNames("long")[0]; // "January"
locale.weekdayNames("short")[0]; // "Mon"
Locale.default(); // the runtime's locale
```

## Dates and times

`LocalDate`, `LocalTime` and `LocalDateTime` are validated, immutable, zoneless civil values with
ISO 8601 `parse`, `tryParse` and `toString`, `LocalDate` and `LocalDateTime` arithmetic, and
`now()`. `format`, `parseLocalized` and `tryParseLocalized` take a `Locale` and fall back to
`Locale.default()`; `LocalDate#segments` returns the locale's date pattern as `year`, `month`, `day`
and `literal` segments, and `LocalTime#segments` its time pattern as `hour`, `minute`, `second`,
`dayPeriod` and `literal` segments; `LocalDateTime#segments` joins the two patterns. A time is hour
and minute unless `{ seconds: true }` is passed to `format`, `parseLocalized`, `tryParseLocalized`
or `segments` on a `LocalTime` or a `LocalDateTime`; `LocalTime.dayPeriods` returns the locale's AM
and PM labels.

```ts
import { LocalDate, LocalTime, Locale } from "@vipengele/ts";

const de = new Locale("de-DE");
const date = LocalDate.of(2024, 3, 9);

date.toString(); // "2024-03-09"
date.format(de); // "09.03.2024"
date.plusDays(30).toString(); // "2024-04-08"
LocalDate.parseLocalized("09.03.2024", de).equals(date); // true
LocalDate.tryParse("2024-02-30"); // { success: false }
date.segments(new Locale("en-US")).map((s) => s.type); // ["month", "literal", "day", "literal", "year"]

LocalTime.of(15, 30).format(new Locale("en-US")); // "03:30 PM" (the space is the locale's own)
LocalTime.of(15, 30, 15).format(de, { seconds: true }); // "15:30:15"
LocalTime.of(15, 30).segments(de).map((s) => s.type); // ["hour", "literal", "minute"]
```

Invalid fields throw an `InvalidDateTimeError` and unparseable text a `DateTimeParseError`; check
them with `isInvalidDateTimeError` and `isDateTimeParseError`.

`Instant` is a point on the UTC timeline to the nanosecond, and `ZoneId` a named IANA time zone that
reports its UTC offset at an `Instant`. `ZoneId.of` throws an `UnknownZoneError` for an unknown name
or a UTC-offset id; check it with `isUnknownZoneError`.

```ts
import { Instant, ZoneId } from "@vipengele/ts";

const instant = Instant.parse("2024-07-01T00:00:00Z");

instant.toEpochMilli(); // 1719792000000
ZoneId.of("Europe/Berlin").offsetSecondsAt(instant); // 7200
```

`ZonedDateTime` is a date and time of day in a `ZoneId`, with the offset it reads in there.
`LocalDateTime#atZone`, `LocalDate#atStartOfDay` and `Instant#atZone` build one. A time the zone
skips (a gap) or reads twice (an overlap) is settled by the `disambiguation` option, one of
`compatible` (the default), `earlier`, `later` or `reject`:

| Mode         | Gap (a skipped time)                       | Overlap (a time read twice)  |
| ------------ | ------------------------------------------ | ---------------------------- |
| `compatible` | moves forward by the gap's length          | the earlier instant          |
| `earlier`    | moves back by the gap's length             | the earlier instant          |
| `later`      | moves forward by the gap's length          | the later instant            |
| `reject`     | throws a `ZoneResolutionError`             | throws a `ZoneResolutionError` |

`reject` throws a `ZoneResolutionError`; check it with `isZoneResolutionError`. `atStartOfDay` passes
the disambiguation straight through, so `earlier` moves a skipped midnight back into the previous
date.

```ts
import { LocalDateTime, ZonedDateTime, ZoneId } from "@vipengele/ts";

const berlin = ZoneId.of("Europe/Berlin");
const skipped = LocalDateTime.parse("2026-03-29T02:30");

skipped.atZone(berlin).toString(); // "2026-03-29T03:30+02:00[Europe/Berlin]"
skipped.atZone(berlin, { disambiguation: "earlier" }).toString(); // "2026-03-29T01:30+01:00[Europe/Berlin]"
```

`plusDays`, `minusDays`, `plusMonths` and `minusMonths` move the local date and re-read it in the
zone, so a day across a spring-forward is 23 hours; `plusHours`, `plusMinutes`, `plusSeconds`,
`plusNanos` and their `minus` forms move the instant exactly. `toString` and `parse` use the strict
ISO form `2026-10-01T14:30+02:00[Europe/Berlin]`: the offset must be one the zone reads that time in,
and in an overlap it picks the reading.

```ts
const meeting = ZonedDateTime.parse("2026-10-01T14:30+02:00[Europe/Berlin]");

meeting.toInstant().toString(); // "2026-10-01T12:30:00Z"
meeting.plusDays(30).toString(); // "2026-10-31T14:30+01:00[Europe/Berlin]"
```
