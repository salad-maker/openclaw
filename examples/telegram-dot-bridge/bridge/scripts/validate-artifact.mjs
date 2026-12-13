import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";

const dist = new URL("../dist/", import.meta.url);
const [source, contents, migrations] = await Promise.all([
  readFile(new URL("server/index.js", dist), "utf8"),
  readFile(new URL(".openai/hosting.json", dist), "utf8"),
  readdir(new URL("drizzle/", dist)),
]);
const manifest = JSON.parse(contents);

assert.equal(manifest.d1, "DOORBELL_DB");
assert.ok(manifest.capabilities.includes("mcp"));
assert.ok(typeof manifest.project_id === "string" && manifest.project_id.trim());
assert.ok(migrations.some((filename) => filename.endsWith(".sql")), "Missing D1 migrations");

// Worker output is ESM even though the Sites archive has no package.json.
const moduleUrl = "data:text/javascript;base64," + Buffer.from(source).toString("base64");
const workerModule = await import(moduleUrl);
assert.equal(typeof workerModule.default?.fetch, "function");

console.log("Built Worker exports default.fetch and includes the Sites manifest and D1 migrations.");
