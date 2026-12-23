/** The random bytes behind one ID: 128 bits, written as 32 hexadecimal characters. */
const ID_BYTES = 16;

/** A fresh ID: 32 lowercase hexadecimal characters from `crypto.getRandomValues`, a global in every supported runtime. */
export function newId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(ID_BYTES)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
