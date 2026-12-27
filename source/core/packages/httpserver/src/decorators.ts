import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { HttpServerConfigError } from "./errors";
import type { Handler, HttpRequest } from "./handler";

// `Symbol.for` gives every copy of the package the same key, so a builder of one copy reads what a
// decorator of another stored.
const OPERATIONS: unique symbol = Symbol.for("vipengele:httpserver:operations");

type Operation = { readonly method: string; readonly path: string };

// A handler whatever request shape it names: `any` admits a parameter typed with any `HttpRequest`.
// biome-ignore lint/suspicious/noExplicitAny: `RequestShape` admits no parameter that names a narrower shape.
type Method<This> = (this: This, ctx: ExecutionContext, request: HttpRequest<any>) => ReturnType<Handler>;

type Decorated = { [OPERATIONS]?: readonly Operation[] };

/**
 * A method decorator usable under either decorator dialect: the standard one, and TypeScript's
 * `experimentalDecorators`.
 *
 * It marks the function it receives, so it goes outermost, above any decorator that replaces the method:
 * a wrapper made outside it hides the mark, and the operation silently goes to `catchAll`, or is a
 * `missing_handler` problem without one.
 */
export interface OperationDecorator {
  // `M` is the method's own type, which the decorator returns.
  <This, M extends Method<This>>(method: M, context: ClassMethodDecoratorContext<This, M>): M;
  <This, M extends Method<This>>(
    target: object,
    propertyKey: string | symbol,
    descriptor: TypedPropertyDescriptor<M>,
  ): TypedPropertyDescriptor<M>;
}

function decoratorOf(method: string): (path: string) => OperationDecorator {
  return (path) => {
    // The dialect is read off the second argument: only a standard decorator receives an object there.
    function decorate(
      methodOrTarget: object,
      contextOrKey: ClassMethodDecoratorContext | string | symbol,
      descriptor?: TypedPropertyDescriptor<object>,
    ): object {
      const standard = typeof contextOrKey === "object";
      // A controller is an instance, so a static or a private method would never be served. The
      // target of a legacy decorator on a static method is the class itself.
      if (standard ? contextOrKey.static || contextOrKey.private : typeof methodOrTarget === "function") {
        throw new HttpServerConfigError(`${method} ${path} decorates a static or a private method`);
      }
      const decorated = (standard ? methodOrTarget : descriptor?.value) as Decorated;
      Object.defineProperty(decorated, OPERATIONS, {
        value: [...(decorated[OPERATIONS] ?? []), { method, path }],
        configurable: true,
      });
      return standard ? methodOrTarget : (descriptor as object);
    }
    return decorate as OperationDecorator;
  };
}

/**
 * Has the method serve `GET` on `path`, which is written as the document writes it. The method serves
 * the instances given to the builder's `controllers`, inherited ones included; a method that
 * overrides it serves only what its own decorators name.
 *
 * Put it outermost, above any decorator that replaces the method. Under a wrapper the operation is not
 * the method's: it silently goes to `catchAll`, or is a `missing_handler` problem without one.
 */
export const GET = decoratorOf("GET");
/** Has the method serve `POST` on `path`, as {@link GET} does. */
export const POST = decoratorOf("POST");
/** Has the method serve `PUT` on `path`, as {@link GET} does. */
export const PUT = decoratorOf("PUT");
/** Has the method serve `PATCH` on `path`, as {@link GET} does. */
export const PATCH = decoratorOf("PATCH");
/** Has the method serve `DELETE` on `path`, as {@link GET} does. */
export const DELETE = decoratorOf("DELETE");
/** Has the method serve `HEAD` on `path`, as {@link GET} does. */
export const HEAD = decoratorOf("HEAD");
/** Has the method serve `OPTIONS` on `path`, as {@link GET} does. */
export const OPTIONS = decoratorOf("OPTIONS");

/** Lists the operations of the decorated methods of `controller`, each method bound to it. */
export function decoratedOperations(controller: object): (Operation & { readonly handler: Handler })[] {
  const found: (Operation & { readonly handler: Handler })[] = [];
  // Only the most derived method of a name is the controller's.
  const seen = new Set<string | symbol>();
  for (let owner = Object.getPrototypeOf(controller); owner !== null; owner = Object.getPrototypeOf(owner)) {
    for (const key of Reflect.ownKeys(owner)) {
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      // Read through the descriptor, so that no getter runs.
      const value: unknown = Object.getOwnPropertyDescriptor(owner, key)?.value;
      for (const operation of (value as Decorated | undefined)?.[OPERATIONS] ?? []) {
        found.push({ ...operation, handler: (value as Handler).bind(controller) });
      }
    }
  }
  return found;
}
