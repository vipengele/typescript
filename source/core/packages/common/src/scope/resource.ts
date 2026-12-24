/**
 * The environment the realm is emitting from: which service, release, environment, runtime,
 * operating system, browser and device. The keys follow OpenTelemetry's semantic conventions except
 * `service.dist`, `browser.name`, `browser.version` and `device.type`, which are vipengele
 * extensions.
 */
export interface Resource {
  readonly "service.name": string | undefined;
  readonly "service.version": string | undefined;
  readonly "service.dist": string | undefined;
  readonly "deployment.environment.name": string | undefined;
  readonly "process.runtime.name": string | undefined;
  readonly "process.runtime.version": string | undefined;
  readonly "os.type": string | undefined;
  readonly "os.version": string | undefined;
  readonly "browser.name": string | undefined;
  readonly "browser.version": string | undefined;
  readonly "device.type": string | undefined;
}

/** The keys a Resource holds, and the only ones {@link setResource} reads from its argument. */
export const RESOURCE_KEYS = [
  "service.name",
  "service.version",
  "service.dist",
  "deployment.environment.name",
  "process.runtime.name",
  "process.runtime.version",
  "os.type",
  "os.version",
  "browser.name",
  "browser.version",
  "device.type",
] as const satisfies readonly (keyof Resource)[];

/** The Resource read while nothing has supplied a value: every key present and `undefined`. */
const UNKNOWN_RESOURCE: Resource = Object.freeze({
  "service.name": undefined,
  "service.version": undefined,
  "service.dist": undefined,
  "deployment.environment.name": undefined,
  "process.runtime.name": undefined,
  "process.runtime.version": undefined,
  "os.type": undefined,
  "os.version": undefined,
  "browser.name": undefined,
  "browser.version": undefined,
  "device.type": undefined,
});

// A `globalThis` slot keyed by `Symbol.for`, so every copy of the package in the realm reads and
// writes one Resource.
const RESOURCE = Symbol.for("vipengele:scope:resource");

const registry = globalThis as unknown as Record<symbol, unknown>;

/**
 * The realm's Resource. It is frozen: the logger hands one Resource to every sink for a record, so a
 * sink writing to it would otherwise change what the sinks after it see.
 */
function resource(): Resource {
  return Object.freeze({ ...((registry[RESOURCE] ?? UNKNOWN_RESOURCE) as Resource) });
}

/**
 * Merges `values` into the realm's Resource, from whichever copy of the package calls it. A key
 * whose value is a string replaces the one held; a key that is absent, `undefined` or not a string
 * is skipped — never cleared, never coerced — and a key outside the Resource is ignored. Every
 * Logger and Reporter already built reads the merged values from then on; a Resource
 * {@link resource} returned earlier keeps the values it was read with. It never throws: an argument
 * that fails to read, or a slot that refuses the write, leaves the Resource as it was.
 */
function setResource(values: Partial<Resource>): void {
  try {
    const next: Record<keyof Resource, string | undefined> = { ...resource() };
    for (const key of RESOURCE_KEYS) {
      const value: unknown = values[key];
      if (typeof value === "string") {
        next[key] = value;
      }
    }
    registry[RESOURCE] = Object.freeze(next);
  } catch {
    // `next` is only installed whole.
  }
}

/** The realm's Resource, as an application reads and supplies it. */
export const Scope = { resource, setResource } as const;
