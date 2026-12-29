import { VipengeleError } from "@vipengele/ts-core-common";
import { type Failure, type JsonContainer, type JsonNode, judge, pointerTokens } from "@vipengele/ts-core-jsonschema";
import { type ContentPlan, isJsonType, matchMedia, planContent, readJsonBytes } from "./content";
import type { CompiledSchemas, DeclaredOperation } from "./document";
import { child } from "./document/json";
import { mediaTypeOf } from "./document/walk";
import { forbidsBody } from "./problem";
import type { ServerDefinition } from "./server";

const MAX_DEPTH = 1000;

const RESPONSE_REFUSED_CODE = "httpserver.response";

/**
 * A response that its operation does not declare. `keyword` is the schema keyword that refuses its JSON
 * body, or what else is wrong with it:
 *
 * - `status`: the status is not declared.
 * - `content`: a body where the response declares no content.
 * - `content-type`: a media type the response does not declare.
 * - `utf-8`, `json`, `repeated-name`, `depth`: a JSON body that is not UTF-8, not JSON, repeats a name,
 *   or nests more than 1000 levels. No response is decoded, so a JSON body the handler compressed is `utf-8`.
 *
 * `location` is the JSON Pointer in the body of what is refused, and empty for the whole of it. A member
 * name the schemas of the document do not declare is `*` in it, since a name of the response can be data, as
 * in a map keyed by e-mail address. Neither the message nor a member holds a value or such a name, so all of
 * them may reach a log.
 */
export class ResponseRefusedError extends VipengeleError {
  readonly code = RESPONSE_REFUSED_CODE;

  constructor(
    readonly keyword: string,
    readonly location = "",
  ) {
    super(`the response does not match its operation: ${keyword}`);
  }
}

export function isResponseRefusedError(value: unknown): value is ResponseRefusedError {
  return value instanceof Error && (value as Partial<VipengeleError>).code === RESPONSE_REFUSED_CODE;
}

/** The content of each response of an operation, by status, range or `default`. */
type ResponsePlan = ReadonlyMap<string, ReadonlyMap<string, ContentPlan>>;

/**
 * Returns what checks a response against its operation. The check resolves to what is to be sent: the
 * response itself, or one of the same status, headers and bytes where its body had to be read. Only a
 * JSON body is held whole; one of another media type streams through unread. An undeclared 4xx or 5xx,
 * and a body of one that declares no content, pass in `application/problem+json`.
 *
 * It rejects with a `ResponseRefusedError`, the body of the response then released, or with what reading
 * that body fails with.
 */
export function createResponseCheck({
  operations,
  schemas,
}: Pick<ServerDefinition, "operations" | "schemas">): (operation: DeclaredOperation, response: Response) => Promise<Response> {
  const plans = new Map<DeclaredOperation, ResponsePlan>(
    operations.map((operation) => [
      operation,
      new Map(operation.responses.map(({ status, content }) => [status, planContent(schemas, operation.document, content)])),
    ]),
  );
  const declared = schemas.map(declaredNames);

  return async (operation, response) => {
    const { status, headers } = response;
    const refuse = (keyword: string, location?: string): never => {
      // Not awaited, and a failure to cancel changes nothing of the answer.
      response.body?.cancel().catch(() => undefined);
      throw new ResponseRefusedError(keyword, location);
    };
    const plan = plans.get(operation) as ResponsePlan;
    const content = plan.get(String(status)) ?? plan.get(`${String(status).charAt(0)}XX`) ?? plan.get("default");
    const type = mediaTypeOf(headers.get("content-type") ?? "");
    const isProblem = status >= 400 && type === "application/problem+json";

    if (content === undefined) {
      return isProblem ? response : refuse("status");
    }
    if (content.size === 0) {
      if (isProblem || response.body === null) {
        return response;
      }
      return (await isEmpty(response)) ? new Response(null, response) : refuse("content");
    }
    if (forbidsBody(status)) {
      return response;
    }
    // An answer to HEAD carries no body, so one without it may leave out the Content-Type too.
    if (operation.method === "HEAD" && response.body === null) {
      return headers.has("content-type") && matchMedia(content, type) === undefined ? refuse("content-type") : response;
    }
    const media = matchMedia(content, type) ?? refuse("content-type");
    if (!isJsonType(type)) {
      return response;
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    const read = readJsonBytes(bytes, MAX_DEPTH);
    if (!read.ok) {
      const keywords = { "not-utf8": "utf-8", malformed: "json", "repeated-name": "repeated-name", "too-deep": "depth" };
      return refuse(keywords[read.reason]);
    }
    const judgement = media.schema === undefined ? undefined : judge(media.schema, read.root);
    if (judgement?.valid === false) {
      const [first] = judgement.failures as [Failure];
      return refuse(first.keyword, maskedPointer(read.root, first.pointer, declared[operation.document] as ReadonlySet<string>));
    }
    return new Response(bytes, response);
  };
}

/** The member names that `properties`, `required` and `dependentRequired` of the schemas of a document hold. */
function declaredNames(schemas: CompiledSchemas): ReadonlySet<string> {
  const names = new Set<string>();
  for (const { properties, required = [], dependentRequired } of schemas.values()) {
    for (const list of [properties?.keys() ?? [], required, dependentRequired?.keys() ?? [], ...(dependentRequired?.values() ?? [])]) {
      for (const name of list) {
        names.add(name);
      }
    }
  }
  return names;
}

/**
 * `pointer`, which names a value under `root`, with `*` for each member name that is not in `declared`. The
 * value a token is of tells an index from a name, which can be all digits.
 */
function maskedPointer(root: JsonNode, pointer: string, declared: ReadonlySet<string>): string {
  let node = root;
  let masked = "";
  for (const token of pointerTokens(pointer)) {
    const container = node as JsonContainer;
    const isIndex = container.kind === "array";
    masked = child(masked, isIndex || declared.has(token) ? token : "*");
    node = (isIndex ? container.items[Number(token)] : container.members.get(token)) as JsonNode;
  }
  return masked;
}

/**
 * Whether the body of `response` ends without a byte. It is read no further than its first one, so that a
 * stream that never ends is refused too.
 */
async function isEmpty(response: Response): Promise<boolean> {
  // A body read before reads as an empty one.
  if (response.bodyUsed) {
    throw new TypeError("the body of the response is already read");
  }
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    if (read.value.length > 0) {
      reader.cancel().catch(() => undefined);
      return false;
    }
  }
  return true;
}
