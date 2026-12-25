// Read-only post-deployment check. Run from an up-to-date checkout of main.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";

const base = (process.argv[2] || "https://alltidgodmatpasateriet.lars-258.workers.dev").replace(/\/$/, "");
const version = "1.6.0";
const recipes = readdirSync(new URL("../recipes/", import.meta.url)).filter(name => name.endsWith(".md")).sort();
const targets = ["sous-vide-julskinka.md", "lemon-posset-med-hallon.md"];

function request(path, payload) {
  const args = ["--silent", "--show-error", "--fail-with-body", "--max-time", "30"];
  if (payload) args.push("-H", "content-type: application/json", "-H", "accept: application/json, text/event-stream", "--data", JSON.stringify(payload));
  const body = execFileSync("curl", [...args, base + path], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  const event = body.split("\n").find(line => line.startsWith("data: "));
  return JSON.parse(event ? event.slice(6) : body);
}
function rpc(route, method, params = {}) {
  const message = request(route, { jsonrpc: "2.0", id: 1, method, params });
  assert.equal(message.id, 1);
  assert.ok(message.result, JSON.stringify(message));
  return message.result;
}
const call = (route, name, args = {}) => rpc(route, "tools/call", { name, arguments: args });
function checked(result) {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.ok(result.structuredContent, "Missing structuredContent");
  assert.ok(result.content[0].text, "Missing legacy text");
  return result.structuredContent;
}

const health = request("/");
assert.equal(health.version, version, "Production is not on the expected Worker version");
for (const route of ["/mcp", "/mcp-v2"]) {
  const { tools } = rpc(route, "tools/list");
  assert.equal(tools.length, 8);
  assert.ok(tools.every(tool => tool.outputSchema?.type === "object"));
  const listed = call(route, "list_recipes");
  assert.deepEqual(checked(listed).recipes.sort(), recipes);
  assert.deepEqual(JSON.parse(listed.content[0].text).sort(), recipes);
  console.log(route + ": " + recipes.length + " recipes, all eight tool schemas");
  for (const filename of targets) {
    const expected = readFileSync(new URL("../recipes/" + filename, import.meta.url), "utf8");
    const result = call(route, "get_recipe", { filename });
    assert.equal(checked(result).markdown, expected);
    assert.equal(JSON.parse(result.content[0].text).content, expected);
    console.log(route + ": " + filename + " verified (" + Buffer.byteLength(expected) + " bytes; both response formats)");
  }
  const missing = call(route, "get_recipe", { filename: "mcp-regression-nonexistent-98370.md" });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /Recipe not found/);
  console.log(route + ": explicit error verified");
}
console.log("Production Worker " + version + " passed.");
