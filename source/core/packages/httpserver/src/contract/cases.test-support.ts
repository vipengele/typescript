// The format of the case files, which README.md describes. A member it does not name is an error.

export type Behaviour = {
  readonly respond?: { readonly status: number; readonly contentType?: string; readonly body?: string };
  readonly refuse?: { readonly status: number; readonly code: string };
};

export type CaseRequest = {
  readonly method: string;
  readonly target: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
};

export type ErrorPlace = { readonly in: string; readonly path: string };

export type Question = { readonly caller: string; readonly operation: string; readonly security: unknown };

export type Expectation = {
  readonly status?: number;
  readonly operation?: string;
  readonly catchAll?: boolean;
  readonly code?: string;
  readonly errors?: readonly ErrorPlace[];
  readonly allow?: readonly string[];
  readonly body?: string;
  readonly asked?: Question;
  readonly preflightGranted?: boolean;
};

export type ContractCase = {
  readonly name: string;
  readonly documents: readonly string[];
  readonly server?: Readonly<Record<string, unknown>>;
  readonly handlers?: readonly (Behaviour & { readonly operation: string })[];
  readonly catchAll?: Behaviour;
  readonly request?: CaseRequest;
  readonly expect?: Expectation;
  readonly startup?: { readonly problems: readonly string[] };
};

export type CaseFile = {
  readonly documents: Readonly<Record<string, unknown>>;
  readonly cases: readonly ContractCase[];
};

type Members = Record<string, unknown>;

function fail(message: string): never {
  throw new Error(message);
}

/** `value` as an object holding no member beside `known`. */
function members(value: unknown, what: string, known: readonly string[]): Members {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(`${what} must be an object`);
  }
  for (const name of Object.keys(value)) {
    if (!known.includes(name)) {
      fail(`${what} has the unknown member ${JSON.stringify(name)}`);
    }
  }
  return value as Members;
}

function list(value: unknown, what: string): readonly unknown[] {
  return Array.isArray(value) ? value : fail(`${what} must be a list`);
}

function checkBehaviour({ respond, refuse }: Members, what: string): void {
  if ((respond === undefined) === (refuse === undefined)) {
    fail(`${what} must have either respond or refuse`);
  }
  if (respond !== undefined) {
    members(respond, `${what}: respond`, ["status", "contentType", "body"]);
  } else {
    members(refuse, `${what}: refuse`, ["status", "code"]);
  }
}

function checkExpectation(value: unknown, what: string): void {
  const expected = members(value, `${what}: expect`, [
    "status",
    "operation",
    "catchAll",
    "code",
    "errors",
    "allow",
    "body",
    "asked",
    "preflightGranted",
  ]);
  if (expected.status === undefined && expected.preflightGranted !== true) {
    fail(`${what}: expect needs a status`);
  }
  if ((expected.body !== undefined || expected.preflightGranted === true) && (expected.code ?? expected.errors) !== undefined) {
    fail(`${what}: code and errors are not given beside body or preflightGranted`);
  }
  if (expected.errors !== undefined) {
    for (const error of list(expected.errors, `${what}: errors`)) {
      members(error, `${what}: an error`, ["in", "path"]);
    }
  }
  if (expected.asked !== undefined) {
    members(expected.asked, `${what}: asked`, ["caller", "operation", "security"]);
  }
}

function checkCase(value: unknown, documents: Members, what: string): void {
  const testCase = members(value, what, ["name", "documents", "server", "handlers", "catchAll", "request", "expect", "startup"]);
  for (const name of list(testCase.documents, `${what}: documents`)) {
    if (!Object.hasOwn(documents, name as string)) {
      fail(`${what} names no document of its file: ${JSON.stringify(name)}`);
    }
  }
  if (testCase.server !== undefined) {
    const server = members(testCase.server, `${what}: server`, [
      "authenticator",
      "authorizer",
      "allowedHosts",
      "allowedOrigins",
      "cors",
      "maxBodyBytes",
    ]);
    if (server.cors !== undefined) {
      members(server.cors, `${what}: cors`, ["methods", "headers"]);
    }
  }
  for (const entry of testCase.handlers === undefined ? [] : list(testCase.handlers, `${what}: handlers`)) {
    checkBehaviour(members(entry, `${what}: a handler`, ["operation", "respond", "refuse"]), `${what}: a handler`);
  }
  if (testCase.catchAll !== undefined) {
    checkBehaviour(members(testCase.catchAll, `${what}: catchAll`, ["respond", "refuse"]), `${what}: catchAll`);
  }
  const { request, expect, startup } = testCase;
  if (startup !== undefined ? request !== undefined || expect !== undefined : request === undefined || expect === undefined) {
    fail(`${what} must have either request and expect, or startup`);
  }
  if (startup !== undefined) {
    members(startup, `${what}: startup`, ["problems"]);
  } else {
    members(request, `${what}: request`, ["method", "target", "headers", "body"]);
    checkExpectation(expect, what);
  }
}

/** Reads the parsed content of one case file, and throws when it is not of the format. */
export function readCaseFile(content: unknown): CaseFile {
  const file = members(content, "the file", ["documents", "cases"]);
  const documents = members(file.documents, "documents", Object.keys((file.documents ?? {}) as Members));
  const cases = list(file.cases, "cases");
  if (cases.length === 0) {
    fail("cases must not be empty");
  }
  const names = new Set<unknown>();
  for (const testCase of cases) {
    const name = (testCase as Members | null)?.name;
    if (typeof name !== "string" || names.has(name)) {
      fail(`every case needs a name of its own, unlike ${JSON.stringify(name)}`);
    }
    names.add(name);
    checkCase(testCase, documents, JSON.stringify(name));
  }
  return content as CaseFile;
}
