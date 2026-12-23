/** A token split into its parts and decoded, with nothing about it checked. */
export type DecodedToken = {
  readonly header: Record<string, unknown>;
  readonly payload: Record<string, unknown>;
  readonly signature: Uint8Array<ArrayBuffer>;
  /** The bytes the signature covers. */
  readonly signedContent: Uint8Array<ArrayBuffer>;
};

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeBase64Url(part: string): Uint8Array<ArrayBuffer> {
  // `atob` alone accepts padding, whitespace and the standard alphabet.
  if (!/^[\w-]*$/.test(part)) {
    throw new SyntaxError("not base64url");
  }
  return Uint8Array.from(atob(part.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
}

function decodeJsonObject(part: string): Record<string, unknown> {
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64Url(part)));
  if (!isJsonObject(value)) {
    throw new SyntaxError("not a JSON object");
  }
  return value;
}

/** Decodes a compact JWS whose first two parts hold JSON objects; `undefined` for anything else. */
export function decodeToken(token: unknown): DecodedToken | undefined {
  const [header, payload, signature, ...rest] = typeof token === "string" ? token.split(".") : [];
  if (header === undefined || payload === undefined || signature === undefined || rest.length > 0) {
    return undefined;
  }
  try {
    return {
      header: decodeJsonObject(header),
      payload: decodeJsonObject(payload),
      signature: decodeBase64Url(signature),
      signedContent: new TextEncoder().encode(`${header}.${payload}`),
    };
  } catch {
    return undefined;
  }
}
