/** A key and a self-signed certificate for 127.0.0.1, made by the `openssl` command. */
export function selfSigned(): { key: string; cert: string } {
  const { process } = globalThis;
  const { execFileSync } = process.getBuiltinModule("node:child_process");
  const { mkdtempSync, readFileSync, rmSync } = process.getBuiltinModule("node:fs");
  const { tmpdir } = process.getBuiltinModule("node:os");
  const directory = mkdtempSync(`${tmpdir()}/tls-`);
  try {
    const args =
      "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj /CN=localhost" +
      " -addext subjectAltName=IP:127.0.0.1 -keyout key.pem -out cert.pem";
    execFileSync("openssl", args.split(" "), { cwd: directory, stdio: "pipe" });
    return { key: readFileSync(`${directory}/key.pem`, "utf8"), cert: readFileSync(`${directory}/cert.pem`, "utf8") };
  } finally {
    rmSync(directory, { recursive: true });
  }
}
