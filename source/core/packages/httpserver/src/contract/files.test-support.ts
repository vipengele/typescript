import bodies from "./bodies.json";
import boundary from "./boundary.json";
import { type CaseFile, readCaseFile } from "./cases.test-support";
import formats from "./formats.json";
import parameters from "./parameters.json";
import responses from "./responses.json";
import routing from "./routing.json";
import security from "./security.json";
import startup from "./startup.json";

const contents = { bodies, boundary, formats, parameters, responses, routing, security, startup };

/** Every case file by name. */
export const FILES: Readonly<Record<string, CaseFile>> = Object.fromEntries(
  Object.entries(contents).map(([name, content]) => [name, readCaseFile(content)]),
);
