/** Offline smoke checks. Never uses real accounts or opens a connection. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCipheriv } from "node:crypto";
import assert from "node:assert/strict";

const home = await mkdtemp(join(tmpdir(), "weixin-verify-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
try {
  const tokens = await import("../src/context-tokens.ts");
  tokens.setContextToken("verify-account", "verify-user", "verify-token");
  assert.equal(tokens.restoreContextTokens("verify-account"), 1);
  assert.equal(tokens.getContextToken("verify-account", "verify-user"), "verify-token");
  tokens.clearContextTokens("verify-account");
  assert.equal(tokens.restoreContextTokens("verify-account"), 0);
  console.log("PASS: isolated context token persistence");

  const { decryptMediaBuffer } = await import("../src/weixin-media.ts");
  const key = Buffer.from("0123456789abcdef");
  const plain = Buffer.from("test media");
  const cipher = createCipheriv("aes-128-ecb", key, null);
  assert.deepEqual(decryptMediaBuffer(Buffer.concat([cipher.update(plain), cipher.final()]), key.toString("base64")), plain);
  console.log("PASS: media decryption round trip");

  const { default: extension } = await import("../src/weixin.ts");
  const tools = new Set();
  const commands = new Set();
  extension({ on() {}, registerTool: t => tools.add(t.name), registerCommand: n => commands.add(n) });
  for (const name of ["weixin_login", "weixin_logout", "weixin_send", "weixin_status", "weixin_force_unlock"]) assert(tools.has(name), `missing tool ${name}`);
  for (const name of ["weixin-login", "weixin-status", "weixin-new"]) assert(commands.has(name), `missing command ${name}`);
  console.log("PASS: extension registration (no session started)");
  console.log("SKIP: live authentication, messaging and pi host loading");
} finally {
  await rm(home, { recursive: true, force: true });
}
