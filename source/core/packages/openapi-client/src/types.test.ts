import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { describe, expect, expectTypeOf, test } from "vitest";
import type { paths } from "./fixtures/api.test-support";
import type { paths as changedPaths } from "./fixtures/changed-api.test-support";
import type { FromOpenApiTypescript } from "./openapi-typescript";
import type { OpenApiAnswer, OpenApiClient, OpenApiClientOptions } from "./request";
import type { OperationShape } from "./shape";

type Api = FromOpenApiTypescript<paths>;
type ChangedApi = FromOpenApiTypescript<changedPaths>;

type Thing = { id: string; name: string };
type NotFound = { code: "thing_missing" };
type Conflict = { code: "name_taken" | "thing_locked" };
type Pending = { readyAt: string };

/** A shape written by hand, for what the generated document does not hold. */
type HandWrittenApi = {
  "/partial": { get: Shape<{ 200: { "application/json": Thing }; "2XX": { "application/json": Pending } }> };
  "/refusals": { get: Shape<{ 404: { "application/json": NotFound } }> };
  "/parameters": {
    get: Shape<{ 200: { "Application/JSON; charset=utf-8": Thing }; 404: { "text/csv; charset=utf-8": string } }>;
  };
  "/any": { get: Shape<{ 200: { "*/*": Thing }; 404: { "*/*": NotFound } }> };
  "/applications": { get: Shape<{ 200: { "Application/*; q=1": Thing }; 404: { "Application/*; q=1": NotFound } }> };
  "/images": { get: Shape<{ 200: { "image/*": Thing }; 404: { "image/*": NotFound } }> };
  "/text-refusal": { get: Shape<{ 200: { "*/*": Thing; "image/*": Thing }; 404: { "text/plain": string } }> };
  "/feeds": { get: Shape<{ 200: { "application/*+xml": string }; 404: { "application/atom+xml": string } }> };
  "/any-refusal": { get: Shape<{ 200: { "application/json": Thing; "text/csv": string }; 404: { "*/*": NotFound } }> };
  "/events": { get: Shape<{ 200: { "Text/Event-Stream; charset=utf-8": string; "text/csv": string } }> };
  "/streams": {
    get: Shape<{
      200: { "text/event-stream": string };
      201: { "text/*": string };
      202: { "*/*": Thing };
      404: { "Text/Event-Stream; charset=utf-8": string };
      409: { "text/event-stream": string; "text/plain": string };
    }>;
  };
  "/json-refusal": { get: Shape<{ 200: { "*/*": Thing }; 201: { "application/json": Thing }; 404: { "application/json": NotFound } }> };
  "/image-body": { post: Shape<Record<never, never>, { "Image/*; q=1": string; "image/png": string }> };
  "/patch-body": { post: Shape<Record<never, never>, { "application/*+json": Thing; "application/merge-patch+json": Conflict }> };
  "/application-body": { post: Shape<Record<never, never>, { "application/*": Thing }> };
  "/any-body": {
    post: Shape<
      Record<never, never>,
      { "*/*": Thing; "application/*": NotFound; "application/*+json": Pending; "application/json": Conflict }
    >;
  };
  "/plain-body": { post: Shape<Record<never, never>, { "application/json": Thing }> };
  "/other-body": { post: Shape<Record<never, never>, { "application/json": Thing; "text/csv": string }> };
};
type Shape<Answers extends OperationShape["answers"], Body extends OperationShape["body"] = Record<never, never>> = {
  path: Record<never, never>;
  query: Record<never, never>;
  header: Record<never, never>;
  body: Body;
  bodyRequired: false;
  answers: Answers;
};

declare const api: OpenApiClient<Api>;
declare const changedApi: OpenApiClient<ChangedApi>;
declare const handWrittenApi: OpenApiClient<HandWrittenApi>;

const ctx = ExecutionContext.root();
const thingId = "a";
const signal = new AbortController().signal;

/**
 * Holds calls for the type checker, which `pnpm type-check` runs, and never makes them: `api` exists
 * only as a type. Each `@ts-expect-error` fails that command when the line beneath it compiles.
 */
function checked(calls: () => unknown): void {
  expect(calls).toBeTypeOf("function");
}

describe("the client", () => {
  test("a method accepts only the paths that declare it", () => {
    checked(() => {
      api.get("/things");
      api.put("/things/{thingId}");
      api.post("/things");
      api.patch("/things/{thingId}");
      api.delete("/things/{thingId}");
      api.head("/things/{thingId}");
      api.options("/things");

      // @ts-expect-error no such path
      api.get("/nothing");
      // @ts-expect-error a filled path is not a template
      api.get("/things/a");
      // @ts-expect-error the path declares no PUT
      api.put("/things");
      // @ts-expect-error the path declares no POST
      api.post("/things/{thingId}");
      // @ts-expect-error the path declares no PATCH
      api.patch("/things");
      // @ts-expect-error the path declares no DELETE
      api.delete("/things");
      // @ts-expect-error the path declares no HEAD
      api.head("/things");
      // @ts-expect-error the path declares no OPTIONS
      api.options("/things/{thingId}");
      // @ts-expect-error TRACE is not supported
      api.trace;
    });
  });

  test("a path chosen at run time takes only the steps that suit every choice", () => {
    checked(() => {
      const either = api.get(thingId === "a" ? "/things/{thingId}" : "/report");
      // @ts-expect-error one of the two is not sent without its path parameter
      either.send(ctx);
    });
  });
});

describe("parameters", () => {
  test("path takes every declared parameter and nothing else", () => {
    checked(() => {
      api.get("/things/{thingId}").path({ thingId });

      // @ts-expect-error the parameter is missing
      api.get("/things/{thingId}").path({});
      // @ts-expect-error the parameter is a string
      api.get("/things/{thingId}").path({ thingId: 1 });
      // @ts-expect-error no such parameter
      api.get("/things/{thingId}").path({ thingId, other: "a" });
      // @ts-expect-error the Operation has no path parameter
      api.get("/things").path({});
    });
  });

  test("query takes the required parameters and any optional one", () => {
    checked(() => {
      api.get("/things").query({ owner: "a" });
      api.get("/things").query({ owner: "a", limit: 1, tag: ["a", "b"], sort: "age" });

      // @ts-expect-error the required parameter is missing
      api.get("/things").query({ limit: 1 });
      // @ts-expect-error a list, not one value
      api.get("/things").query({ owner: "a", tag: "a" });
      // @ts-expect-error not in the enumeration
      api.get("/things").query({ owner: "a", sort: "size" });
      // @ts-expect-error no such parameter
      api.get("/things").query({ owner: "a", other: "a" });
      // @ts-expect-error the Operation has no query parameter
      api.get("/report").query({ limit: 1 });
    });
  });

  test("header takes the required parameters and any optional one", () => {
    checked(() => {
      api.get("/things").header({ "X-Tenant": "a" });
      api.get("/things").header({ "X-Tenant": "a", "X-Trace": "b" });

      // @ts-expect-error the required parameter is missing
      api.get("/things").header({ "X-Trace": "b" });
      // @ts-expect-error the parameter is a string
      api.get("/things").header({ "X-Tenant": 1 });
      // @ts-expect-error the Operation has no header parameter
      api.get("/report").header({ "X-Tenant": "a" });
    });
  });

  test("the headers OpenAPI ignores are not parameters, in any case", () => {
    checked(() => {
      expectTypeOf<keyof Api["/things"]["get"]["header"]>().toEqualTypeOf<"X-Tenant" | "X-Trace">();

      // @ts-expect-error Accept is written by the client
      api.get("/things").header({ "X-Tenant": "a", ACCEPT: "a" });
      // @ts-expect-error Content-Type is written by the client
      api.get("/things").header({ "X-Tenant": "a", "content-type": "a" });
      // @ts-expect-error Authorization belongs to the HTTP client's OAuth2 filter
      api.get("/things").header({ "X-Tenant": "a", Authorization: "a" });
    });
  });
});

describe("body", () => {
  test("a value alone is the declared application/json body", () => {
    checked(() => {
      api.put("/things/{thingId}").body({ name: "a" });

      // @ts-expect-error a property is missing
      api.put("/things/{thingId}").body({});
      // @ts-expect-error no such property
      api.put("/things/{thingId}").body({ name: "a", other: "a" });
      // @ts-expect-error a value is needed
      api.put("/things/{thingId}").body();
      // @ts-expect-error the Operation takes no body
      api.get("/things").body({ name: "a" });
      // @ts-expect-error the Operation takes no body, not even an absent one
      api.get("/things").body(undefined);
      // @ts-expect-error the Operation declares no application/json body
      api.patch("/things/{thingId}").body({ rename: "a" });
    });
  });

  test("undefined is a body only where the body is optional", () => {
    checked(() => {
      api.post("/things").body(undefined);

      // @ts-expect-error the body is required
      api.put("/things/{thingId}").body(undefined);
    });
  });

  test("a +json media type takes its declared value", () => {
    checked(() => {
      api.post("/things").body({ vendor: "a" }, "application/vnd.thing+json");
      api.patch("/things/{thingId}").body({ rename: "a" }, "application/merge-patch+json");

      // @ts-expect-error the value of another media type
      api.post("/things").body({ name: "a" }, "application/vnd.thing+json");
      // @ts-expect-error a Blob is not the declared value
      api.patch("/things/{thingId}").body(new Blob(), "application/merge-patch+json");
      // @ts-expect-error already serialized
      api.patch("/things/{thingId}").body('{"rename":"a"}', "application/merge-patch+json");
    });
  });

  test("any other media type takes what the HTTP client sends", () => {
    checked(() => {
      api.post("/things").body(new FormData(), "multipart/form-data");
      api.patch("/things/{thingId}").body(new Blob(), "application/octet-stream");

      // @ts-expect-error an object is not something fetch sends
      api.post("/things").body({ file: "a" }, "multipart/form-data");
      // @ts-expect-error not a declared media type
      api.post("/things").body("a", "text/plain");
      // @ts-expect-error application/json is given by the value alone
      api.post("/things").body({ name: "a" }, "application/json");
      // @ts-expect-error a value belongs to its own media type
      api.post("/things").body(new FormData(), thingId === "a" ? "multipart/form-data" : "application/vnd.thing+json");
    });
  });

  test("a range takes a concrete media type in it", () => {
    checked(() => {
      const image = handWrittenApi.post("/image-body");
      image.body(new Blob(), "image/jpeg");
      image.body(new Blob(), "image/svg+xml; charset=utf-8");
      image.body(new Blob(), "image/png");
      image.body(new Blob(), new Blob().type as `image/${string}`);
      image.body(new Blob(), thingId === "a" ? "image/gif" : "image/jpeg");

      // @ts-expect-error outside the range
      image.body(new Blob(), "text/plain");
      // @ts-expect-error the range is not a concrete media type
      image.body(new Blob(), "image/*");
      // @ts-expect-error a media type known only as a string
      image.body(new Blob(), new Blob().type);
      // @ts-expect-error an object is not something fetch sends
      image.body({ file: "a" }, "image/jpeg");
      // @ts-expect-error the media type is missing
      image.body(new Blob());
    });
  });

  test("a JSON media type in a range takes the declared value", () => {
    checked(() => {
      const patch = handWrittenApi.post("/patch-body");
      patch.body({ id: "a", name: "b" }, "application/vnd.thing+json");
      patch.body({ id: "a", name: "b" }, "application/ld+json; profile=a");
      // @ts-expect-error the range is not a concrete media type
      patch.body({ id: "a", name: "b" }, "application/*+json");
      // @ts-expect-error outside the range
      patch.body({ id: "a", name: "b" }, "application/json");
      // @ts-expect-error already serialized
      patch.body("{}", "application/vnd.thing+json");

      const application = handWrittenApi.post("/application-body");
      application.body({ id: "a", name: "b" }, "application/json");
      application.body("a", "application/pdf");
      // @ts-expect-error already serialized
      application.body("{}", "application/json");
      // @ts-expect-error a value the client does not serialize
      application.body({ id: "a", name: "b" }, "application/pdf");
      // @ts-expect-error a value belongs to its own media type
      application.body("a", thingId === "a" ? "application/pdf" : "application/json");
    });
  });

  test("the narrowest declared media type gives the value", () => {
    checked(() => {
      const patch = handWrittenApi.post("/patch-body");
      patch.body({ code: "name_taken" }, "application/merge-patch+json");
      // @ts-expect-error the value of the range
      patch.body({ id: "a", name: "b" }, "application/merge-patch+json");
      // @ts-expect-error the value of the range, for the exact type with a parameter
      patch.body({ id: "a", name: "b" }, "application/merge-patch+json; charset=utf-8");

      const any = handWrittenApi.post("/any-body");
      any.body({ code: "name_taken" });
      any.body({ readyAt: "a" }, "application/vnd.thing+json");
      any.body({ id: "a", name: "b" }, "text/vnd.thing+json");
      any.body("a", "text/plain");
      // @ts-expect-error the value of a wider range
      any.body({ id: "a", name: "b" }, "application/vnd.thing+json");
      // @ts-expect-error application/json is given by the value alone
      any.body({ id: "a", name: "b" }, "application/json");
    });
  });

  test("a media type in a range known only at run time takes a Blob alone", () => {
    checked(() => {
      const image = handWrittenApi.post("/image-body");
      const imageType = new Blob().type as `image/${string}`;
      image.body(new File([], "a"), imageType);
      // @ts-expect-error a string would be serialized again under a JSON type
      image.body("a", imageType);
      // @ts-expect-error a buffer would be serialized under a JSON type
      image.body(new ArrayBuffer(1), imageType);

      const patch = handWrittenApi.post("/patch-body");
      const patchType = new Blob().type as `application/${string}+json`;
      patch.body(new Blob(), patchType);
      // @ts-expect-error the text can be the media type declared exactly
      patch.body({ id: "a", name: "b" }, patchType);
      // @ts-expect-error the text can be another in the range
      patch.body({ code: "name_taken" }, patchType);

      const application = handWrittenApi.post("/application-body");
      application.body(new Blob(), new Blob().type as `application/${string}`);
      // @ts-expect-error the text can be JSON or not
      application.body("a", new Blob().type as `application/${string}`);

      const any = handWrittenApi.post("/any-body");
      const anyJsonType = new Blob().type as `${string}/${string}+json`;
      any.body(new Blob(), anyJsonType);
      // @ts-expect-error the text can be in a narrower range
      any.body({ id: "a", name: "b" }, anyJsonType);
      any.body(new Blob(), new Blob().type as `${string}/${string}`);
      // @ts-expect-error the text can be JSON or not
      any.body("a", new Blob().type as `${string}/${string}`);
    });
  });

  test("a media type in a range with only its parameters known at run time takes the value of its type", () => {
    checked(() => {
      const any = handWrittenApi.post("/any-body");
      any.body("a", new Blob().type as `image/png;${string}`);
      any.body({ readyAt: "a" }, new Blob().type as `application/vnd.thing+json;${string}`);
      // @ts-expect-error the value of a wider range
      any.body({ id: "a", name: "b" }, new Blob().type as `application/vnd.thing+json;${string}`);
    });
  });

  test("a union of paths takes the body that suits them all", () => {
    checked(() => {
      handWrittenApi.post(thingId === "a" ? "/plain-body" : "/other-body").body({ id: "a", name: "b" });
    });
  });
});

describe("handle", () => {
  test("takes the exact statuses the document declares", () => {
    checked(() => {
      api.get("/things/{thingId}").handle(304, 404);

      // @ts-expect-error not a declared status
      api.get("/things/{thingId}").handle(404, 409);
      // @ts-expect-error a status known only as a number
      api.get("/things/{thingId}").handle(Number("404"));
      // @ts-expect-error the Operation declares no refusal
      api.get("/things").handle(404);
    });
  });

  test("takes any status a range or default covers", () => {
    checked(() => {
      api.get("/report").handle(302);
      api.patch("/things/{thingId}").handle(400, 503);
      api.put("/things/{thingId}").handle(304, 409, 418, 503);

      // @ts-expect-error 3XX does not cover it
      api.get("/report").handle(404);
      // @ts-expect-error 5XX does not cover it
      api.patch("/things/{thingId}").handle(404);
      // @ts-expect-error not a status
      api.put("/things/{thingId}").handle(600);
    });
  });

  test("never takes a 2xx", () => {
    checked(() => {
      // @ts-expect-error a declared 2xx is returned without being named
      api.get("/things/{thingId}").handle(200);
      // @ts-expect-error nor one a range covers
      api.get("/report").handle(200);
      // @ts-expect-error nor one default covers
      api.put("/things/{thingId}").handle(201);
    });
  });
});

describe("accept", () => {
  test("takes a declared media type that is not JSON, a range as it is written", () => {
    checked(() => {
      api.get("/things/{thingId}/logo").accept("image/svg+xml");
      api.get("/export").accept("text/csv");
      api.get("/export").accept("image/*");

      // @ts-expect-error not a declared media type
      api.get("/export").accept("text/html");
      // @ts-expect-error a range is named as it is written
      api.get("/export").accept("image/png");
      // @ts-expect-error JSON is expected without being named
      api.get("/export").accept("application/json");
      // @ts-expect-error a +json type is JSON
      api.get("/export").accept("application/problem+json");
      // @ts-expect-error the Operation declares only JSON
      api.get("/things").accept("text/csv");
    });
  });
});

describe("accept of an event stream", () => {
  test("does not compile, however the document writes it", () => {
    checked(() => {
      handWrittenApi.get("/events").accept("text/csv");

      // @ts-expect-error an event stream has no end to read it to
      handWrittenApi.get("/events").accept("Text/Event-Stream; charset=utf-8");
      // @ts-expect-error nor under its bare name
      handWrittenApi.get("/events").accept("text/event-stream");
    });
  });

  test("leaves a status declared only as one out of the answers", () => {
    checked(async () => {
      const text = await handWrittenApi.get("/streams").accept("text/*").handle(404, 409).send(ctx);
      expectTypeOf(text.status).toEqualTypeOf<201 | 202 | 409>();
      expectTypeOf(text.body).toEqualTypeOf<string>();

      const any = await handWrittenApi.get("/streams").accept("*/*").handle(404).send(ctx);
      expectTypeOf(any.status).toEqualTypeOf<201 | 202>();
    });
  });
});

describe("signal and attribute", () => {
  test("take what the HTTP client takes, and lose nothing already given", () => {
    checked(() => {
      const request = api.get("/things/{thingId}").path({ thingId }).handle(404);
      expectTypeOf(request.signal(signal).attribute("a", 1).attribute(Symbol("b"), 2)).toEqualTypeOf(request);

      // @ts-expect-error not a signal
      api.get("/things").signal("a");
      // @ts-expect-error not an attribute key
      api.get("/things").attribute(1, "a");
    });
  });
});

describe("send", () => {
  test("is callable once every required part is given, in any order", () => {
    checked(() => {
      api.get("/report").send(ctx);
      api.post("/things").send(ctx);
      api.get("/things/{thingId}").path({ thingId }).send(ctx);
      api.get("/things").query({ owner: "a" }).header({ "X-Tenant": "a" }).send(ctx);
      api.get("/things").header({ "X-Tenant": "a" }).query({ owner: "a" }).send(ctx);
      api.put("/things/{thingId}").body({ name: "a" }).path({ thingId }).send(ctx);
      api.get("/things/{thingId}/logo").path({ thingId }).accept("image/svg+xml").send(ctx);
      api.get("/export").send(ctx);

      // @ts-expect-error a context is needed
      api.get("/report").send();
      // @ts-expect-error the path parameters are missing
      api.get("/things/{thingId}").send(ctx);
      // @ts-expect-error the query parameters are missing
      api.get("/things").header({ "X-Tenant": "a" }).send(ctx);
      // @ts-expect-error the header parameters are missing
      api.get("/things").query({ owner: "a" }).send(ctx);
      // @ts-expect-error the body is missing
      api.put("/things/{thingId}").path({ thingId }).send(ctx);
      // @ts-expect-error the media type is missing, as no successful answer is JSON
      api.get("/things/{thingId}/logo").path({ thingId }).send(ctx);
    });
  });

  test("names every missing part until then", () => {
    checked(() => {
      expectTypeOf(api.get("/things").send).toEqualTypeOf<{ readonly missing: "query" | "header" }>();
      expectTypeOf(api.put("/things/{thingId}").send).toEqualTypeOf<{ readonly missing: "path" | "body" }>();
      expectTypeOf(api.get("/things/{thingId}/logo").send).toEqualTypeOf<{ readonly missing: "path" | "accept" }>();
    });
  });
});

describe("an answer", () => {
  test("has the body its exact status declares", () => {
    checked(async () => {
      const answer = await api.get("/things/{thingId}").path({ thingId }).handle(304, 404).send(ctx);
      expectTypeOf(answer).not.toBeAny();
      expectTypeOf(answer.status).toEqualTypeOf<200 | 304 | 404>();
      expectTypeOf(answer.headers).toEqualTypeOf<Headers>();
      if (answer.status === 200) {
        expectTypeOf(answer.body).not.toBeAny();
        expectTypeOf(answer.body).toEqualTypeOf<Thing>();
      } else if (answer.status === 404) {
        expectTypeOf(answer.body).not.toBeAny();
        expectTypeOf(answer.body).toEqualTypeOf<NotFound>();
      } else {
        expectTypeOf(answer.body).not.toBeAny();
        expectTypeOf(answer.body).toEqualTypeOf<undefined>();
      }
    });
  });

  test("is only a 2xx unless a status is named", () => {
    checked(async () => {
      const unnamed = await api.get("/things/{thingId}").path({ thingId }).send(ctx);
      expectTypeOf(unnamed.status).toEqualTypeOf<200>();
      // @ts-expect-error 404 is not returned
      unnamed.status === 404;

      const renamed = await api.get("/things/{thingId}").path({ thingId }).handle(404).handle(304).send(ctx);
      expectTypeOf(renamed.status).toEqualTypeOf<200 | 304>();

      const none = await api.get("/things/{thingId}").path({ thingId }).handle().send(ctx);
      expectTypeOf(none.status).toEqualTypeOf<200>();
    });
  });

  test("is looked up by exact status, then range, then default", () => {
    checked(async () => {
      const answer = await api.put("/things/{thingId}").path({ thingId }).body({ name: "a" }).handle(304, 409, 418, 503).send(ctx);
      switch (answer.status) {
        case 409:
          expectTypeOf(answer.body).not.toBeAny();
          expectTypeOf(answer.body).toEqualTypeOf<Conflict>();
          // @ts-expect-error not a code the document lists
          answer.body.code === "other";
          break;
        case 418:
          expectTypeOf(answer.body).not.toBeAny();
          expectTypeOf(answer.body).toEqualTypeOf<{ refusal: string }>();
          break;
        case 503:
          expectTypeOf(answer.body).not.toBeAny();
          expectTypeOf(answer.body).toEqualTypeOf<{ title: string }>();
          break;
        case 304:
          expectTypeOf(answer.body).toEqualTypeOf<undefined>();
          break;
        default:
          expectTypeOf(answer.status).toEqualTypeOf<200>();
          expectTypeOf(answer.body).toEqualTypeOf<Thing>();
      }
    });
  });

  test("has the statuses 200 to 206 when no exact 2xx is declared", () => {
    checked(async () => {
      const report = await api.get("/report").handle(302).send(ctx);
      expectTypeOf(report.status).toEqualTypeOf<200 | 201 | 202 | 203 | 204 | 205 | 206 | 302>();
      if (report.status === 302) {
        expectTypeOf(report.body).not.toBeAny();
        expectTypeOf(report.body).toEqualTypeOf<{ location: string }>();
      } else if (report.status === 204 || report.status === 205) {
        expectTypeOf(report.body).toEqualTypeOf<undefined>();
      } else {
        expectTypeOf(report.body).not.toBeAny();
        expectTypeOf(report.body).toEqualTypeOf<{ total: number }>();
      }

      const health = await api.get("/health").send(ctx);
      expectTypeOf(health.status).toEqualTypeOf<200 | 201 | 202 | 203 | 204 | 205 | 206>();
      expectTypeOf(health.body).not.toBeAny();
      expectTypeOf(health.body).toEqualTypeOf<{ state: "up" | "down" } | undefined>();
      if (health.status === 204 || health.status === 205) {
        expectTypeOf(health.body).toEqualTypeOf<undefined>();
      } else {
        expectTypeOf(health.body).toEqualTypeOf<{ state: "up" | "down" }>();
      }
    });
  });

  test("without content has no body", () => {
    checked(async () => {
      const deleted = await api.delete("/things/{thingId}").path({ thingId }).send(ctx);
      expectTypeOf(deleted.status).toEqualTypeOf<204>();
      expectTypeOf(deleted.body).not.toBeAny();
      expectTypeOf(deleted.body).toEqualTypeOf<undefined>();

      const created = await api.post("/things").send(ctx);
      if (created.status === 202) {
        expectTypeOf(created.body).toEqualTypeOf<undefined>();
      } else {
        expectTypeOf(created.status).toEqualTypeOf<201>();
        expectTypeOf(created.body).toEqualTypeOf<Thing>();
      }
    });
  });

  test("to HEAD has no body, and expects no media type", () => {
    checked(async () => {
      const answer = await api.head("/things/{thingId}").path({ thingId }).handle(404).send(ctx);
      expectTypeOf(answer.status).toEqualTypeOf<200 | 404>();
      expectTypeOf(answer.body).not.toBeAny();
      expectTypeOf(answer.body).toEqualTypeOf<undefined>();

      // @ts-expect-error there is no body to expect a media type of
      api.head("/things/{thingId}").accept("image/svg+xml");
    });
  });

  test("has a string for text and XML, and a Blob for any other accepted type", () => {
    checked(async () => {
      const csv = await api.get("/export").accept("text/csv").send(ctx);
      expectTypeOf(csv.body).not.toBeAny();
      expectTypeOf(csv.body).toEqualTypeOf<string>();

      const xml = await api.get("/export").accept("application/xml").send(ctx);
      expectTypeOf(xml.body).not.toBeAny();
      expectTypeOf(xml.body).toEqualTypeOf<string>();

      const pdf = await api.get("/export").accept("application/pdf").send(ctx);
      expectTypeOf(pdf.body).not.toBeAny();
      expectTypeOf(pdf.body).toEqualTypeOf<Blob>();

      const image = await api.get("/export").accept("image/*").send(ctx);
      expectTypeOf(image.body).not.toBeAny();
      expectTypeOf(image.body).toEqualTypeOf<Blob>();

      const logo = await api.get("/things/{thingId}/logo").path({ thingId }).accept("image/svg+xml").handle(404).send(ctx);
      if (logo.status === 200) {
        expectTypeOf(logo.body).not.toBeAny();
        expectTypeOf(logo.body).toEqualTypeOf<string>();
      } else {
        expectTypeOf(logo.status).toEqualTypeOf<404>();
        expectTypeOf(logo.body).not.toBeAny();
        expectTypeOf(logo.body).toEqualTypeOf<NotFound>();
      }
    });
  });

  test("is JSON without accept, and with it the named type alone, or JSON too for a refusal", () => {
    checked(async () => {
      const json = await api.get("/export").handle(406).send(ctx);
      if (json.status === 200) {
        expectTypeOf(json.body).not.toBeAny();
        expectTypeOf(json.body).toEqualTypeOf<{ total: number }>();
      } else if (json.status === 202) {
        expectTypeOf(json.body).toEqualTypeOf<{ readyAt: string }>();
      } else {
        expectTypeOf(json.body).not.toBeAny();
        expectTypeOf(json.body).toEqualTypeOf<{ refusal: string }>();
      }

      const csv = await api.get("/export").accept("text/csv").handle(406).send(ctx);
      if (csv.status === 200) {
        expectTypeOf(csv.body).toEqualTypeOf<string>();
      } else {
        expectTypeOf(csv.status).toEqualTypeOf<406>();
        expectTypeOf(csv.body).not.toBeAny();
        expectTypeOf(csv.body).toEqualTypeOf<string | { refusal: string }>();
      }
    });
  });

  test("of a refusal in a range that covers JSON may be its declared value", async () => {
    checked(async () => {
      const any = await handWrittenApi.get("/any").accept("*/*").handle(404).send(ctx);
      if (any.status === 404) {
        expectTypeOf(any.body).not.toBeAny();
        expectTypeOf(any.body).toEqualTypeOf<Blob | NotFound>();
      } else {
        expectTypeOf(any.body).not.toBeAny();
        expectTypeOf(any.body).toEqualTypeOf<Blob>();
      }

      const applications = await handWrittenApi.get("/applications").accept("Application/*; q=1").handle(404).send(ctx);
      if (applications.status === 404) {
        expectTypeOf(applications.body).toEqualTypeOf<Blob | NotFound>();
      }

      const images = await handWrittenApi.get("/images").accept("image/*").handle(404).send(ctx);
      expectTypeOf(images.body).not.toBeAny();
      expectTypeOf(images.body).toEqualTypeOf<Blob>();
    });
  });

  test("of a refusal inside the accepted range is read as that range", () => {
    checked(async () => {
      const answer = await handWrittenApi.get("/text-refusal").accept("*/*").handle(404).send(ctx);
      expectTypeOf(answer.status).toEqualTypeOf<200 | 404>();
      if (answer.status === 404) {
        expectTypeOf(answer.body).not.toBeAny();
        expectTypeOf(answer.body).toEqualTypeOf<Blob>();
      }
    });
  });

  test("of a refusal declared inside an accepted +xml range is a string", () => {
    checked(async () => {
      const answer = await handWrittenApi.get("/feeds").accept("application/*+xml").handle(404).send(ctx);
      expectTypeOf(answer.status).toEqualTypeOf<200 | 404>();
      expectTypeOf(answer.body).not.toBeAny();
      expectTypeOf(answer.body).toEqualTypeOf<string>();
    });
  });

  test("of a refusal under a range that covers JSON is its declared value, with or without accept", () => {
    checked(async () => {
      const json = await handWrittenApi.get("/any-refusal").handle(404).send(ctx);
      expectTypeOf(json.status).toEqualTypeOf<200 | 404>();
      if (json.status === 404) {
        expectTypeOf(json.body).not.toBeAny();
        expectTypeOf(json.body).toEqualTypeOf<NotFound>();
      }

      const csv = await handWrittenApi.get("/any-refusal").accept("text/csv").handle(404).send(ctx);
      expectTypeOf(csv.status).toEqualTypeOf<200 | 404>();
      if (csv.status === 404) {
        expectTypeOf(csv.body).not.toBeAny();
        expectTypeOf(csv.body).toEqualTypeOf<string | NotFound>();
      }
    });
  });

  test("declared as JSON inside the accepted range is a Blob for a 2xx, and its declared value for a refusal", () => {
    checked(async () => {
      const answer = await handWrittenApi.get("/json-refusal").accept("*/*").handle(404).send(ctx);
      expectTypeOf(answer.status).toEqualTypeOf<200 | 201 | 404>();
      if (answer.status === 201) {
        expectTypeOf(answer.body).not.toBeAny();
        expectTypeOf(answer.body).toEqualTypeOf<Blob>();
      } else if (answer.status === 404) {
        expectTypeOf(answer.body).not.toBeAny();
        expectTypeOf(answer.body).toEqualTypeOf<NotFound>();
      }
    });
  });

  test("of a refusal outside the accepted range is not among those the call returns", () => {
    checked(async () => {
      const answer = await handWrittenApi.get("/text-refusal").accept("image/*").handle(404).send(ctx);
      expectTypeOf(answer.status).toEqualTypeOf<200>();
      expectTypeOf(answer.body).not.toBeAny();
      expectTypeOf(answer.body).toEqualTypeOf<Blob>();
    });
  });

  test("the call cannot read is not among those it returns", () => {
    checked(async () => {
      const csv = await api.get("/export").accept("text/csv").send(ctx);
      // @ts-expect-error 202 is JSON alone, which is unexpected once text/csv is named
      csv.status === 202;

      const patch = api.patch("/things/{thingId}").path({ thingId }).body({ rename: "a" }, "application/merge-patch+json");
      const unread = await patch.handle(400, 500).send(ctx);
      // @ts-expect-error 400 is text alone, which is unexpected unless named
      unread.status === 400;

      const read = await patch.handle(400).accept("text/plain").send(ctx);
      if (read.status === 400) {
        expectTypeOf(read.body).toEqualTypeOf<string>();
      } else {
        expectTypeOf(read.status).toEqualTypeOf<204>();
        expectTypeOf(read.body).toEqualTypeOf<undefined>();
      }
    });
  });

  test("has the statuses of 2XX beside an exact 2xx", () => {
    checked(async () => {
      const answer = await handWrittenApi.get("/partial").send(ctx);
      expectTypeOf(answer.status).toEqualTypeOf<200 | 201 | 202 | 203 | 204 | 205 | 206>();
      if (answer.status === 200) {
        expectTypeOf(answer.body).not.toBeAny();
        expectTypeOf(answer.body).toEqualTypeOf<Thing>();
      } else if (answer.status === 204 || answer.status === 205) {
        expectTypeOf(answer.body).toEqualTypeOf<undefined>();
      } else {
        expectTypeOf(answer.body).not.toBeAny();
        expectTypeOf(answer.body).toEqualTypeOf<Pending>();
      }
    });
  });

  test("of a 2xx nothing declares has an unknown body", () => {
    checked(async () => {
      const answer = await handWrittenApi.get("/refusals").send(ctx);
      expectTypeOf(answer.status).toEqualTypeOf<200 | 201 | 202 | 203 | 204 | 205 | 206>();
      if (answer.status === 204 || answer.status === 205) {
        expectTypeOf(answer.body).toEqualTypeOf<undefined>();
      } else {
        expectTypeOf(answer.body).not.toBeAny();
        expectTypeOf(answer.body).toBeUnknown();
      }
    });
  });

  test("is read by its media type whatever the case and the parameters", () => {
    checked(async () => {
      const json = await handWrittenApi.get("/parameters").send(ctx);
      expectTypeOf(json.body).not.toBeAny();
      expectTypeOf(json.body).toEqualTypeOf<Thing>();

      const refusal = await handWrittenApi.get("/parameters").accept("text/csv; charset=utf-8").handle(404).send(ctx);
      expectTypeOf(refusal.status).toEqualTypeOf<404>();
      expectTypeOf(refusal.body).toEqualTypeOf<string>();

      // @ts-expect-error JSON with a parameter is JSON
      handWrittenApi.get("/parameters").accept("Application/JSON; charset=utf-8");
    });
  });

  test("can be named apart from a call", () => {
    checked(async () => {
      const answer = await api.get("/things/{thingId}").path({ thingId }).handle(404).send(ctx);
      expectTypeOf(answer).toEqualTypeOf<OpenApiAnswer<Api["/things/{thingId}"]["get"], 404>>();
    });
  });
});

describe("styles", () => {
  test("are keyed by Operation, location and parameter, all of them declared", () => {
    checked(() => {
      const accepted: OpenApiClientOptions<Api>["styles"] = {
        "GET /things": { query: { tag: { style: "pipeDelimited", explode: false } }, header: { "X-Tenant": { explode: true } } },
        "PUT /things/{thingId}": { path: { thingId: { explode: true } } },
      };

      const refused: OpenApiClientOptions<Api>["styles"][] = [
        // @ts-expect-error no such path
        { "GET /nothing": {} },
        // @ts-expect-error the path declares no such method
        { "PUT /things": {} },
        // @ts-expect-error the method is in upper case
        { "get /things": {} },
        // @ts-expect-error not a location a style is stated for
        { "GET /things": { cookie: {} } },
        // @ts-expect-error no such parameter
        { "GET /things": { query: { other: { style: "form", explode: false } } } },
        // @ts-expect-error the Operation has no parameter there
        { "GET /things": { path: { thingId: { explode: true } } } },
        // @ts-expect-error the Operation has no parameter at all
        { "GET /report": { query: { limit: { style: "form", explode: false } } } },
        // @ts-expect-error not a supported style
        { "GET /things/{thingId}": { path: { thingId: { style: "label", explode: true } } } },
        // @ts-expect-error not a style of a query
        { "GET /things": { query: { tag: { style: "simple", explode: false } } } },
        // @ts-expect-error a header takes no style
        { "GET /things": { header: { "X-Tenant": { style: "form", explode: true } } } },
      ];
      return [accepted, refused];
    });
  });
});

describe("a document that changes", () => {
  test("breaks the calls written for what it had", () => {
    checked(async () => {
      api.get("/report");
      // @ts-expect-error the path is removed
      changedApi.get("/report");

      api.get("/things").query({ owner: "a" });
      changedApi.get("/things").query({ ownerId: "a" });
      // @ts-expect-error the parameter is renamed
      changedApi.get("/things").query({ owner: "a" });

      const answer = await api.put("/things/{thingId}").path({ thingId }).body({ name: "a" }).handle(409).send(ctx);
      if (answer.status === 409) {
        answer.body.code === "name_taken";
      }
      const changed = await changedApi.put("/things/{thingId}").path({ thingId }).body({ name: "a" }).handle(409).send(ctx);
      if (changed.status === 409) {
        // @ts-expect-error the code is changed
        changed.body.code === "name_taken";
      }
    });
  });
});
