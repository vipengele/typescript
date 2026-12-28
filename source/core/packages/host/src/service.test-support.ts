import type { Service, ShutdownSignal, SignalSource } from "./index";

export interface TestSignals extends SignalSource {
  send(signal: ShutdownSignal): void;
  /** The signals listened for, one entry per listener. */
  readonly listening: readonly ShutdownSignal[];
}

export function testSignals(): TestSignals {
  const listeners: { signal: ShutdownSignal; listener: () => void }[] = [];
  return {
    on: (signal, listener) => void listeners.push({ signal, listener }),
    off(signal, listener) {
      const index = listeners.findIndex((entry) => entry.signal === signal && entry.listener === listener);
      if (index !== -1) {
        listeners.splice(index, 1);
      }
    },
    send(signal) {
      for (const entry of listeners.filter((candidate) => candidate.signal === signal)) {
        entry.listener();
      }
    },
    get listening() {
      return listeners.map(({ signal }) => signal);
    },
  };
}

export interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
}

export function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

export interface TestService extends Service {
  readonly starting: Deferred;
  readonly finishing: Deferred;
  readonly stopping: Deferred;
  /** The signal `stop` was called with. */
  forced: AbortSignal | undefined;
  /** Becomes ready. */
  ready(): void;
  /** Ends its `stop` and its `done` without an error. */
  drain(): void;
}

/** A service that settles nothing by itself, and notes its calls in `calls` as `start name` and `stop name`. */
export function testService(name: string, calls: string[] = []): TestService {
  const starting = deferred();
  const finishing = deferred();
  const stopping = deferred();
  return {
    name,
    starting,
    finishing,
    stopping,
    forced: undefined,
    done: finishing.promise,
    start() {
      calls.push(`start ${name}`);
      return starting.promise;
    },
    stop(forced) {
      calls.push(`stop ${name}`);
      this.forced = forced;
      return stopping.promise;
    },
    ready: starting.resolve,
    drain() {
      stopping.resolve();
      finishing.resolve();
    },
  };
}

/** A service that is ready at once and drains as soon as it is stopped. */
export function obedientService(name: string, calls: string[] = []): TestService {
  const service = testService(name, calls);
  service.starting.resolve();
  service.stopping.resolve();
  const stop = service.stop.bind(service);
  service.stop = (forced) => {
    service.finishing.resolve();
    return stop(forced);
  };
  return service;
}

/** Lets every microtask that is due run. */
export function settle(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}
