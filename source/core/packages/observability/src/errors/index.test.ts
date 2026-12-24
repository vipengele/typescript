import type { Clock, Level } from "@vipengele/ts-core-common";
import type { Breadcrumb as CommonBreadcrumb, ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { type Resource as CommonResource, Scope } from "@vipengele/ts-core-common/scope";
import type { RedactionPolicy } from "@vipengele/ts-core-redaction";
import { expect, expectTypeOf, test } from "vitest";
import type { DropReason as DeliveryDropReason } from "../delivery/delivery";
import type { Sink } from "../logger/record";
import type {
  AutoBreadcrumbsOptions,
  Breadcrumb,
  CaptureOptions,
  ClickBreadcrumbsOptions,
  ConsoleBreadcrumbsOptions,
  ContextFields,
  DropReason,
  ErrorEvent,
  ErrorEventProcessor,
  ExitPolicy,
  FetchBreadcrumbsOptions,
  GlobalErrorEventLike,
  GlobalEventTarget,
  GlobalHandlersOptions,
  GlobalProcess,
  GlobalRejectionEventLike,
  HttpTransportOfflineOptions,
  HttpTransportOptions,
  Integration,
  IntegrationCaptureContext,
  IntegrationHost,
  LoggerSinkOptions,
  NavigationBreadcrumbsOptions,
  OtlpTransport,
  OtlpTransportDropReason,
  OtlpTransportOfflineOptions,
  OtlpTransportOptions,
  RateLimitOptions,
  Reporter,
  ReporterBuilder,
  Resource,
  XhrBreadcrumbsOptions,
} from "./index";
import * as entry from "./index";

test("the entry point exports the reporter, the built-in transports and the builder", () => {
  expect(entry.createReporter).toBeTypeOf("function");
  expect(entry.createConsoleTransport).toBeTypeOf("function");
  expect(entry.createHttpTransport).toBeTypeOf("function");
  expect(entry.createOtlpTransport).toBeTypeOf("function");
  expect(entry.createTestTransport).toBeTypeOf("function");
  expect(entry.ReporterBuilder).toBeTypeOf("function");
});

test("the entry point exports the reporter's config error and its guard", () => {
  const error = new entry.ReporterConfigError("nope");

  expect(error.code).toBe("observability.errors.config");
  expect(entry.isReporterConfigError(error)).toBe(true);
});

test("the entry point re-exports the shared Scope, not its internal snapshot", () => {
  expect(entry.Scope).toBe(Scope);
  expect(entry.Scope.setResource).toBeTypeOf("function");
  expect("snapshot" in entry).toBe(false);
});

test("the entry point exports the Resource type", () => {
  expectTypeOf<Resource>().toEqualTypeOf<CommonResource>();
});

test("the entry point exports the Breadcrumb type an Error Event's trail holds", () => {
  expectTypeOf<Breadcrumb>().toEqualTypeOf<CommonBreadcrumb>();
  expectTypeOf<ErrorEvent["breadcrumbs"]>().toEqualTypeOf<Breadcrumb[] | undefined>();
});

test("a capture takes a context first, and an Error Event carries its fields", () => {
  expectTypeOf<Reporter["captureException"]>().parameters.toEqualTypeOf<[ExecutionContext, unknown, CaptureOptions?]>();
  expectTypeOf<Reporter["captureMessage"]>().parameters.toEqualTypeOf<[ExecutionContext, string, Level?]>();
  expectTypeOf<ErrorEvent>().toExtend<ContextFields>();
});

test("the exported ErrorEvent is the framework's type, not the DOM one", () => {
  expectTypeOf<ErrorEvent>().not.toEqualTypeOf<globalThis.ErrorEvent>();
});

test("the entry point exports the integration contract the builder accepts", () => {
  expectTypeOf<ReporterBuilder["add"]>().parameter(0).toEqualTypeOf<Integration>();
  expectTypeOf<Integration["setup"]>().parameter(0).toEqualTypeOf<IntegrationHost>();
  expectTypeOf<IntegrationHost["capture"]>().parameter(0).toEqualTypeOf<ExecutionContext>();
  expectTypeOf<IntegrationHost["capture"]>().parameter(2).toEqualTypeOf<IntegrationCaptureContext>();
});

test("the entry point exports the globalHandlers integration and its options", () => {
  expect(entry.globalHandlers).toBeTypeOf("function");
  expectTypeOf(entry.globalHandlers).parameter(0).toEqualTypeOf<GlobalHandlersOptions>();
  expectTypeOf(entry.globalHandlers).returns.toEqualTypeOf<Integration>();
  expectTypeOf<GlobalHandlersOptions["onUncaught"]>().toEqualTypeOf<ExitPolicy>();
  expectTypeOf<GlobalHandlersOptions["eventTarget"]>().toEqualTypeOf<GlobalEventTarget | undefined>();
  expectTypeOf<GlobalHandlersOptions["process"]>().toEqualTypeOf<GlobalProcess | undefined>();
  expectTypeOf<GlobalErrorEventLike>().not.toEqualTypeOf<globalThis.ErrorEvent>();
  expectTypeOf<GlobalRejectionEventLike["reason"]>().toEqualTypeOf<unknown>();
});

test("the entry point exports the processor and rate limit types the builder accepts", () => {
  expectTypeOf<ReporterBuilder["addProcessor"]>().parameter(0).toEqualTypeOf<ErrorEventProcessor>();
  expectTypeOf<ReporterBuilder["beforeSend"]>().parameter(0).toEqualTypeOf<ErrorEventProcessor>();
  expectTypeOf<ReporterBuilder["rateLimit"]>().parameter(0).toEqualTypeOf<false | RateLimitOptions>();
  expectTypeOf<ErrorEventProcessor>().toEqualTypeOf<(event: ErrorEvent) => ErrorEvent | null>();
});

test("the entry point exports the OTLP transport's options, drop reasons and return type", () => {
  expectTypeOf(entry.createOtlpTransport).parameter(0).toEqualTypeOf<OtlpTransportOptions>();
  expectTypeOf(entry.createOtlpTransport).returns.toEqualTypeOf<OtlpTransport>();
  expectTypeOf<OtlpTransport>().toExtend<entry.Transport>();
  expectTypeOf<Parameters<NonNullable<OtlpTransportOptions["onDrop"]>>[0]>().toEqualTypeOf<OtlpTransportDropReason>();
  expectTypeOf<OtlpTransportDropReason>().toEqualTypeOf<DeliveryDropReason | "offline-full">();
  expectTypeOf<NonNullable<OtlpTransportOptions["offline"]>>().toEqualTypeOf<true | OtlpTransportOfflineOptions>();
  expectTypeOf<OtlpTransportOfflineOptions>().toEqualTypeOf<{
    readonly maxEntries?: number;
    readonly maxBytes?: number;
    readonly indexedDB?: IDBFactory;
  }>();
});

test("the entry point exports the HTTP transport's config error, guard and types", () => {
  const error = new entry.HttpTransportConfigError("nope");

  expect(error.code).toBe("observability.errors.http-transport.config");
  expect(entry.isHttpTransportConfigError(error)).toBe(true);
  expectTypeOf(entry.createHttpTransport).parameter(0).toEqualTypeOf<HttpTransportOptions>();
  expectTypeOf<DropReason>().toEqualTypeOf<
    "queue-full" | "too-large" | "retries-exhausted" | "rejected" | "unsendable" | "closed" | "unload-budget" | "offline-full"
  >();
  expectTypeOf<NonNullable<HttpTransportOptions["offline"]>>().toEqualTypeOf<true | HttpTransportOfflineOptions>();
  expectTypeOf<HttpTransportOfflineOptions>().toEqualTypeOf<{
    readonly maxEntries?: number;
    readonly maxBytes?: number;
    readonly indexedDB?: IDBFactory;
  }>();
});

test("the entry point exports the logger sink's options, the Reporter member that takes them", () => {
  expectTypeOf<entry.Reporter["loggerSink"]>().parameter(0).toEqualTypeOf<LoggerSinkOptions | undefined>();
  expectTypeOf<entry.Reporter["loggerSink"]>().returns.toEqualTypeOf<Sink>();
  expectTypeOf<LoggerSinkOptions>().toEqualTypeOf<{ readonly minLevel?: Level; readonly breadcrumbs?: boolean }>();
  expect(entry.createReporter().loggerSink().write).toBeTypeOf("function");
});

test("the entry point exports the autoBreadcrumbs integration and its options", () => {
  expect(entry.autoBreadcrumbs).toBeTypeOf("function");
  expect(entry.autoBreadcrumbs().name).toBe("autoBreadcrumbs");
  expect("createAutoBreadcrumbs" in entry).toBe(false);
  expectTypeOf(entry.autoBreadcrumbs).parameters.toEqualTypeOf<[options?: AutoBreadcrumbsOptions]>();
  expectTypeOf(entry.autoBreadcrumbs).returns.toEqualTypeOf<Integration>();
  expectTypeOf<AutoBreadcrumbsOptions>().toEqualTypeOf<{
    readonly console?: boolean | ConsoleBreadcrumbsOptions;
    readonly fetch?: boolean | FetchBreadcrumbsOptions;
    readonly xhr?: boolean | XhrBreadcrumbsOptions;
    readonly navigation?: boolean | NavigationBreadcrumbsOptions;
    readonly clicks?: boolean | ClickBreadcrumbsOptions;
    readonly redaction?: RedactionPolicy;
    readonly clock?: Clock;
  }>();
  expectTypeOf<ClickBreadcrumbsOptions>().toEqualTypeOf<{ readonly selectorAttributes?: readonly string[] }>();
  expectTypeOf<ConsoleBreadcrumbsOptions>().toEqualTypeOf<{ readonly [option: string]: never }>();
  expectTypeOf<FetchBreadcrumbsOptions>().toEqualTypeOf<{ readonly [option: string]: never }>();
  expectTypeOf<XhrBreadcrumbsOptions>().toEqualTypeOf<{ readonly [option: string]: never }>();
  expectTypeOf<NavigationBreadcrumbsOptions>().toEqualTypeOf<{ readonly [option: string]: never }>();
});
