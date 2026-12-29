import { type ReadDocuments, readDocuments } from "../document";
import { type ReadParameters, readParameters, type SentParameters } from "./index";

type Json = { readonly [name: string]: unknown };

/** What is read of a document whose one operation, `GET` of `path`, has the parameters. */
export function readOperation(parameters: readonly Json[], schemas: Json = {}, path = "/a"): ReadDocuments {
  const paths = { [path]: { get: { parameters } } };
  return readDocuments([{ openapi: "3.1.0", info: { title: "t", version: "1" }, components: { schemas }, paths }]);
}

/** Has the parameters of an operation read from what a request sends. */
export function readerOf(parameters: readonly Json[], schemas?: Json, path?: string): (sent: Partial<SentParameters>) => ReadParameters {
  const { operations, problems } = readOperation(parameters, schemas, path);
  const [operation] = operations;
  if (operation === undefined || problems.length > 0) {
    throw new Error(`the document of a test is refused: ${problems.map(({ message }) => message).join()}`);
  }
  return (sent) => readParameters(operation.plans, { path: {}, query: "", headers: new Headers(), ...sent });
}
