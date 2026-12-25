import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import worker from "../worker/index.js";

const env = { GITHUB_TOKEN: "mock-token" };
const ctx = { waitUntil() {}, passThroughOnException() {} };
const source = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const sha = value => createHash("sha1").update("blob " + Buffer.byteLength(value) + "\0" + value).digest("hex");
const commit = "a".repeat(40);
const recipes = readdirSync(new URL("../recipes/", import.meta.url)).filter(name => name.endsWith(".md"));
const targets = ["sous-vide-julskinka.md", "lemon-posset-med-hallon.md"];

function githubMock(t) {
  const files = new Map(recipes.map(name => ["recipes/" + name, source("recipes/" + name)]));
  files.set("RECIPE_SKILL.md", source("RECIPE_SKILL.md"));
  const overrides = new Map();
  const writes = [];
  let workflow = "pending";
  const respond = (data, status = 200) => Response.json(data, { status });
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(init.headers.authorization, "Bearer mock-token");
    const path = decodeURIComponent(url.pathname.replace("/repos/valfrid/alltidgodmatpasateriet/", ""));
    if (path.startsWith("actions/")) {
      assert.equal(url.searchParams.get("head_sha"), commit);
      return respond({ workflow_runs: workflow === "pending" ? [] : [{
        id: 123, head_sha: commit, event: "push", head_branch: "main", status: "completed", conclusion: workflow
      }] });
    }
    assert.ok(path.startsWith("contents/"), path);
    const file = path.slice("contents/".length);
    if (init.method === "GET") {
      if (overrides.has(file)) {
        const override = overrides.get(file);
        return respond(override.data, override.status);
      }
      if (file === "recipes") return respond([...files.keys()].filter(k => k.startsWith("recipes/")).map(k => ({ type: "file", name: k.split("/")[1] })).concat({type:"dir",name:"ignore.md"}));
      if (!files.has(file)) return respond({ message: "Not Found" }, 404);
      const markdown = files.get(file);
      return respond({ type: "file", encoding: "base64", sha: sha(markdown), content: Buffer.from(markdown).toString("base64").match(/.{1,60}/g).join("\n") });
    }
    const body = JSON.parse(init.body);
    assert.equal(body.branch, "main");
    if (files.has(file)) assert.equal(body.sha, sha(files.get(file)), "writes use current blob SHA");
    if (init.method === "PUT") files.set(file, Buffer.from(body.content, "base64").toString("utf8"));
    else if (init.method === "DELETE") files.delete(file);
    else assert.fail("Unexpected method " + init.method);
    writes.push({ method: init.method, file });
    return respond({ commit: { sha: commit } });
  });
  return { files, overrides, writes, setWorkflow: value => { workflow = value; } };
}

async function rpc(route, method, params = {}) {
  const request = new Request("https://worker.example" + route, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const response = await worker.fetch(request, env, ctx);
  assert.equal(response.status, 200);
  const body = await response.text();
  const event = body.split("\n").find(line => line.startsWith("data: "));
  const message = JSON.parse(event ? event.slice(6) : body);
  assert.equal(message.id, 1);
  assert.ok(message.result, JSON.stringify(message));
  return message.result;
}
const call = (route, name, args = {}) => rpc(route, "tools/call", { name, arguments: args });
function text(result) {
  assert.equal(result.content[0].type, "text");
  assert.ok(result.content[0].text.trim());
  return result.content[0].text;
}
function success(result) {
  assert.notEqual(result.isError, true, text(result));
  assert.ok(result.structuredContent && Object.keys(result.structuredContent).length, JSON.stringify(result));
  return result.structuredContent;
}
function failure(result, pattern) {
  assert.equal(result.isError, true);
  assert.match(text(result), pattern);
  assert.equal(result.structuredContent, undefined);
}

for (const route of ["/mcp", "/mcp-v2"]) {
  test(route + " lists all tools and both recipe response formats match the original", async t => {
    githubMock(t);
    const { tools } = await rpc(route, "tools/list");
    assert.equal(tools.length, 8);
    for (const tool of tools) assert.equal(tool.outputSchema.type, "object", tool.name);
    const schema = tools.find(t => t.name === "get_recipe").outputSchema;
    assert.ok(schema.required.includes("markdown"));
    assert.equal(schema.properties.markdown.type, "string");
    const list = await call(route, "list_recipes");
    assert.deepEqual(success(list).recipes.sort(), recipes.sort());
    assert.deepEqual(JSON.parse(text(list)).sort(), recipes.sort());
    for (const filename of [...targets, ...recipes.filter(name => !targets.includes(name))]) {
      for (const name of [filename, filename.replace(/\.md$/, "")]) {
        const result = await call(route, "get_recipe", { filename: name });
        const original = source("recipes/" + filename);
        assert.deepEqual(success(result), { filename, path: "recipes/" + filename, markdown: original, sha: sha(original) });
        assert.deepEqual(JSON.parse(text(result)), { filename, path: "recipes/" + filename, content: original, sha: sha(original) });
      }
    }
    const info = await call(route, "info");
    assert.deepEqual(success(info), JSON.parse(text(info)));
    const skill = await call(route, "get_recipe_skill");
    assert.equal(success(skill).markdown, source("RECIPE_SKILL.md"));
    assert.equal(text(skill), source("RECIPE_SKILL.md"));
  });

  test(route + " reports missing, forbidden, empty or malformed GitHub content", async t => {
    const { overrides } = githubMock(t);
    failure(await call(route, "get_recipe", { filename: "does-not-exist" }), /Recipe not found/);
    failure(await call(route, "get_recipe", { filename: "../README.md" }), /Invalid recipe name/);
    const filename = targets[0], path = "recipes/" + filename;
    for (const [data, status, pattern] of [
      [{ message: "Forbidden" }, 403, /GitHub read failed: 403/],
      [{}, 200, /missing or unsupported file content/],
      [{ type: "file", encoding: "base64", sha: commit, content: "" }, 200, /missing or unsupported file content/],
      [{ type: "file", encoding: "base64", sha: commit, content: "####" }, 200, /invalid Base64/],
      [{ type: "file", encoding: "base64", sha: commit, content: "/w==" }, 200, /invalid Base64\/UTF-8/],
    ]) {
      overrides.set(path, { data, status });
      failure(await call(route, "get_recipe", { filename }), pattern);
    }
    overrides.set("recipes", { data: {}, status: 200 });
    failure(await call(route, "list_recipes"), /invalid recipe listing/);
    overrides.set("RECIPE_SKILL.md", { data: {}, status: 200 });
    failure(await call(route, "get_recipe_skill"), /missing or unsupported file content/);
  });

  test(route + " creates, updates and deletes in a mocked repository; publication stays separate", async t => {
    const { files, writes, setWorkflow } = githubMock(t);
    const filename = "mcp-test.md", path = "recipes/" + filename;
    const markdown = "# Äpple & crème brûlée\n\n½ dl – 71 °C\n";
    const created = await call(route, "create_recipe", { filename, content: markdown });
    const data = success(created);
    assert.deepEqual(JSON.parse(text(created)), data);
    assert.equal(data.saved, true);
    assert.equal(data.commit, commit);
    assert.equal(data.publication.published, false);
    assert.equal(data.publication.status, "pending");
    assert.equal(files.get(path), markdown);
    failure(await call(route, "create_recipe", { filename, content: markdown }), /already exists/);
    assert.equal(writes.length, 1);
    setWorkflow("success");
    const status = await call(route, "get_publication_status", { commit });
    assert.equal(success(status).published, true);
    assert.deepEqual(JSON.parse(text(status)), status.structuredContent);
    assert.equal(writes.length, 1);
    const updated = await call(route, "update_recipe", { filename, content: markdown + "Kommentar\n" });
    assert.equal(success(updated).publication.published, true);
    assert.equal(files.get(path), markdown + "Kommentar\n");
    failure(await call(route, "update_recipe", { filename, content: "" }), /Content must not be empty/);
    setWorkflow("failure");
    const deleted = await call(route, "delete_recipe", { filename });
    assert.equal(success(deleted).publication.status, "failure");
    assert.equal(deleted.structuredContent.publication.published, false);
    assert.equal(files.has(path), false);
    failure(await call(route, "delete_recipe", { filename }), /Recipe not found/);
    assert.deepEqual(writes.map(w => w.method), ["PUT", "PUT", "DELETE"]);
  });
}
