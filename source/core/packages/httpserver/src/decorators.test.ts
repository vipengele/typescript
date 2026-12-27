import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { describe, expect, it } from "vitest";
import { decoratedOperations } from "./decorators";
import {
  DELETE,
  GET,
  HEAD,
  type HttpRequest,
  type HttpResponse,
  isHttpServerConfigError,
  OPTIONS,
  type OperationDecorator,
  PATCH,
  POST,
  PUT,
} from "./index";

// The test transform leaves `@decorator` syntax untouched and neither runtime parses it natively,
// so each dialect's decorator is applied here the way its own runtime applies it: the standard one
// with the method and a method context, its return value replacing the method; the legacy one
// (`experimentalDecorators`) with the prototype, the key and the property descriptor, its return
// value redefining the property.

type Apply = (cls: { prototype: object }, key: string | symbol, decorator: OperationDecorator) => void;

type Placement = { static?: boolean; private?: boolean };

// biome-ignore lint/suspicious/noExplicitAny: the tests apply a decorator to methods of any request type.
type AnyDecorator = (...args: any[]) => any;

function context(name: string | symbol, placement: Placement): ClassMethodDecoratorContext {
  return {
    kind: "method",
    name,
    static: placement.static ?? false,
    private: placement.private ?? false,
    access: { has: (object: object) => name in object, get: () => () => undefined },
    addInitializer: () => undefined,
    metadata: {},
  } as ClassMethodDecoratorContext;
}

const applyStandard: Apply = (cls, key, decorator) => {
  const method = Reflect.get(cls.prototype, key);
  Object.defineProperty(cls.prototype, key, { value: (decorator as AnyDecorator)(method, context(key, {})) });
};

const applyLegacy: Apply = (cls, key, decorator) => {
  const descriptor = Object.getOwnPropertyDescriptor(cls.prototype, key);
  Object.defineProperty(cls.prototype, key, (decorator as AnyDecorator)(cls.prototype, key, descriptor));
};

const request = {} as HttpRequest;
const ctx = {} as ExecutionContext;
const hidden = Symbol("hidden");

/** A fresh class per call, since a decorator marks the method itself. */
function ordersClass() {
  return class Orders {
    readonly service: string = "orders";

    async list(): Promise<HttpResponse<string>> {
      return { body: this.service };
    }

    async [hidden](): Promise<HttpResponse<string>> {
      return { body: "hidden" };
    }

    get broken(): never {
      throw new Error("a getter ran");
    }
  };
}

const registered = (controller: object) => decoratedOperations(controller).map(({ method, path }) => `${method} ${path}`);

describe.for([
  ["standard", applyStandard],
  ["legacy", applyLegacy],
] as const)("under %s decorators", ([, apply]) => {
  it.each([
    ["GET", GET],
    ["POST", POST],
    ["PUT", PUT],
    ["PATCH", PATCH],
    ["DELETE", DELETE],
    ["HEAD", HEAD],
    ["OPTIONS", OPTIONS],
  ])("registers %s", (method, decorator) => {
    const Orders = ordersClass();
    apply(Orders, "list", decorator("/orders"));

    expect(registered(new Orders())).toEqual([`${method} /orders`]);
  });

  it("calls the method with its instance as this", async () => {
    const Orders = ordersClass();
    apply(Orders, "list", GET("/orders"));

    const [operation] = decoratedOperations(new Orders());

    await expect(operation?.handler(ctx, request)).resolves.toEqual({ body: "orders" });
  });

  it("keeps every operation of a method with several decorators", () => {
    const Orders = ordersClass();
    apply(Orders, "list", GET("/orders"));
    apply(Orders, "list", POST("/orders/search"));

    expect(registered(new Orders())).toEqual(["GET /orders", "POST /orders/search"]);
  });

  it("registers a method under a symbol", () => {
    const Orders = ordersClass();
    apply(Orders, hidden, GET("/hidden"));

    expect(registered(new Orders())).toEqual(["GET /hidden"]);
  });

  it("registers an inherited method, called on the subclass instance", async () => {
    const Orders = ordersClass();
    apply(Orders, "list", GET("/orders"));
    class Archive extends Orders {
      override readonly service = "archive";
    }

    const [operation] = decoratedOperations(new Archive());

    await expect(operation?.handler(ctx, request)).resolves.toEqual({ body: "archive" });
  });

  it("registers of an overridden method only what the override names", () => {
    const Orders = ordersClass();
    apply(Orders, "list", GET("/orders"));
    class Silent extends Orders {
      override async list(): Promise<HttpResponse<string>> {
        return {};
      }
    }
    class Moved extends Orders {
      override async list(): Promise<HttpResponse<string>> {
        return {};
      }
    }
    apply(Moved, "list", GET("/archive"));

    expect(registered(new Silent())).toEqual([]);
    expect(registered(new Moved())).toEqual(["GET /archive"]);
    expect(registered(new Orders())).toEqual(["GET /orders"]);
  });
});

it("refuses a static method and a private one, which no instance serves", () => {
  const Orders = ordersClass();
  const method = Orders.prototype.list;
  const descriptor = { value: method };

  for (const decorate of [
    () => (GET("/a") as AnyDecorator)(method, context("list", { static: true })),
    () => (GET("/a") as AnyDecorator)(method, context("#list", { private: true })),
    () => (GET("/a") as AnyDecorator)(Orders, "list", descriptor),
  ]) {
    expect(decorate).toThrow(expect.toSatisfy(isHttpServerConfigError));
  }
});

it("accepts a method that names the type of its request", () => {
  type GetOrder = { path: { id: string }; query?: never };
  class Orders {
    async get(_ctx: ExecutionContext, { path }: HttpRequest<GetOrder>): Promise<HttpResponse<{ id: string }>> {
      return { body: { id: path.id } };
    }
  }
  const decorator = GET("/orders/{id}");

  decorator(Orders.prototype.get, context("get", {}) as ClassMethodDecoratorContext<Orders, Orders["get"]>);
  decorator(Orders.prototype, "get", { value: Orders.prototype.get });

  expect(registered(new Orders())).toEqual(["GET /orders/{id}", "GET /orders/{id}"]);
});
