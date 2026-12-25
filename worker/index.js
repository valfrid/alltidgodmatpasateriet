import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const OWNER = "valfrid";
const REPO = "alltidgodmatpasateriet";
const BRANCH = "main";
const RECIPE_DIR = "recipes";
const VERSION = "1.6.0";

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "content-type, authorization",
      "access-control-allow-methods": "GET, POST, OPTIONS",
    },
  });
}

function safeFilename(name) {
  if (typeof name !== "string") return null;
  const base = name.trim().replace(/\.md$/i, "");
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(base)) return null;
  return base + ".md";
}

async function github(path, init, token) {
  return fetch("https://api.github.com/repos/" + OWNER + "/" + REPO + path, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: "Bearer " + token,
      "x-github-api-version": "2022-11-28",
      "user-agent": "alltidgodmatpasateriet-api",
      ...(init?.headers || {}),
    },
  });
}

function decodeGitHubFile(data, path) {
  if (!data || data.type !== "file" || data.encoding !== "base64" ||
      typeof data.content !== "string" || !data.content.trim() ||
      typeof data.sha !== "string" || !/^[a-f0-9]{40}$/i.test(data.sha)) {
    throw new Error("GitHub returned missing or unsupported file content: " + path);
  }
  try {
    const bytes = Uint8Array.from(atob(data.content.replace(/\s/g, "")), c => c.charCodeAt(0));
    const markdown = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!markdown.trim()) throw new Error("Empty Markdown");
    return markdown;
  } catch {
    throw new Error("GitHub returned invalid Base64/UTF-8 Markdown: " + path);
  }
}

function encodeBase64Utf8(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

// Every successful tool has a declared object-shaped output and an equivalent
// text fallback for older MCP clients. Keep the existing text shapes stable.
function toolResult(structuredContent, textValue = structuredContent) {
  return {
    content: [{ type: "text", text: typeof textValue === "string" ? textValue : JSON.stringify(textValue, null, 2) }],
    structuredContent,
  };
}

function registerTool(server, name, config, handler) {
  server.registerTool(name, config, async args => {
    try {
      return await handler(args);
    } catch (error) {
      // Errors must remain readable even for clients that ignore structured results.
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
    }
  });
}

const publicationSchema = z.object({
  commit: z.string().optional(),
  published: z.boolean(),
  workflow_url: z.string().optional(),
  status: z.string(),
  workflow_status: z.string().optional(),
  conclusion: z.string().nullable().optional(),
  run_id: z.number().optional(),
  run_url: z.string().optional(),
  reason: z.string().optional(),
  error: z.string().optional(),
});

const savedSchema = z.object({
  ok: z.boolean(), saved: z.boolean(), path: z.string(), commit: z.string().nullable(),
  publication: publicationSchema, message: z.string(),
});

// A commit is saved before Pages deploys it. Never conflate the two.
async function getPublicationStatus(env, commit) {
  if (typeof commit !== "string" || !/^[a-f0-9]{40}$/i.test(commit)) {
    throw new Error("Expected a full GitHub commit SHA");
  }
  const base = { commit, published: false, workflow_url: "https://github.com/" + OWNER + "/" + REPO + "/actions/workflows/pages.yml" };
  try {
    const query = "/actions/workflows/pages.yml/runs?branch=" + BRANCH + "&event=push&head_sha=" + encodeURIComponent(commit) + "&per_page=20";
    const response = await github(query, { method: "GET", signal: AbortSignal.timeout(5000) }, env.GITHUB_TOKEN);
    if (!response.ok) return { ...base, status: "unverified", error: "GitHub Actions read failed: " + response.status };
    const data = await response.json();
    if (!Array.isArray(data.workflow_runs)) return { ...base, status: "unverified", error: "Unexpected workflow response" };
    const run = data.workflow_runs.filter(r => r.head_sha?.toLowerCase() === commit.toLowerCase() && r.event === "push" && r.head_branch === BRANCH).sort((a,b) => b.id - a.id)[0];
    if (!run) return { ...base, status: "pending", reason: "No matching workflow run yet" };
    const published = run.status === "completed" && run.conclusion === "success";
    return { ...base, published, status: published ? "published" : run.status === "completed" ? (run.conclusion || "unverified") : "pending",
      workflow_status: run.status, conclusion: run.conclusion || null,
      run_id: run.id, run_url: "https://github.com/" + OWNER + "/" + REPO + "/actions/runs/" + run.id };
  } catch (error) {
    return { ...base, status: "unverified", error: error instanceof Error ? error.message : String(error) };
  }
}

async function savedRecipeResult(env, path, commit) {
  // Do not fail a successful write if the separate deployment check fails.
  const publication = commit && /^[a-f0-9]{40}$/i.test(commit)
    ? await getPublicationStatus(env, commit)
    : { status: "unverified", published: false, error: "GitHub did not return a commit SHA" };
  return { ok: true, saved: true, path, commit: commit ?? null, publication,
    message: publication.published
      ? "Change saved and Pages deployment succeeded."
      : "Change saved; website publication is not confirmed. Check get_publication_status with this commit before reporting publication. Do not repeat the write." };
}

async function listRecipes(env) {
  const response = await github("/contents/" + RECIPE_DIR + "?ref=" + BRANCH, { method: "GET" }, env.GITHUB_TOKEN);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("GitHub list failed: " + response.status);
  if (!Array.isArray(data)) throw new Error("GitHub returned an invalid recipe listing");
  return data.filter(item => item?.type === "file" && typeof item.name === "string" && item.name.endsWith(".md")).map(item => item.name);
}

async function getRecipe(env, requestedName) {
  const filename = safeFilename(requestedName);
  if (!filename) throw new Error("Invalid recipe name");
  const path = RECIPE_DIR + "/" + filename;
  const response = await github("/contents/" + encodeURIComponent(path) + "?ref=" + BRANCH, { method: "GET" }, env.GITHUB_TOKEN);
  if (response.status === 404) throw new Error("Recipe not found: " + filename);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("GitHub read failed: " + response.status);
  return { filename, path, content: decodeGitHubFile(data, path), sha: data.sha };
}

async function createRecipe(env, requestedName, content) {
  const filename = safeFilename(requestedName);
  if (!filename || typeof content !== "string" || !content.trim()) throw new Error("Invalid filename or empty content");
  const path = RECIPE_DIR + "/" + filename;
  const existing = await github("/contents/" + encodeURIComponent(path) + "?ref=" + BRANCH, { method: "GET" }, env.GITHUB_TOKEN);
  if (existing.ok) throw new Error("Recipe already exists: " + filename);
  if (existing.status !== 404) throw new Error("Could not check existing recipe: " + existing.status);

  const created = await github("/contents/" + encodeURIComponent(path), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: "Add recipe " + filename + " via MCP",
      content: encodeBase64Utf8(content),
      branch: BRANCH,
    }),
  }, env.GITHUB_TOKEN);
  const result = await created.json().catch(() => ({}));
  if (!created.ok) throw new Error("GitHub write failed: " + (result.message || created.status));
  return savedRecipeResult(env, path, result.commit?.sha);
}

async function deleteRecipe(env, requestedName) {
  const current = await getRecipe(env, requestedName);
  const deleted = await github("/contents/" + encodeURIComponent(current.path), {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: "Delete recipe " + current.filename + " via MCP",
      sha: current.sha,
      branch: BRANCH,
    }),
  }, env.GITHUB_TOKEN);
  const result = await deleted.json().catch(() => ({}));
  if (!deleted.ok) throw new Error("GitHub delete failed: " + (result.message || deleted.status));
  return savedRecipeResult(env, current.path, result.commit?.sha);
}

async function getRecipeSkill(env) {
  const response = await github("/contents/RECIPE_SKILL.md?ref=" + BRANCH, { method: "GET" }, env.GITHUB_TOKEN);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("GitHub skill read failed: " + response.status);
  return decodeGitHubFile(data, "RECIPE_SKILL.md");
}

async function updateRecipe(env, requestedName, content) {
  const current = await getRecipe(env, requestedName);
  if (typeof content !== "string" || !content.trim()) throw new Error("Content must not be empty");
  const updated = await github("/contents/" + encodeURIComponent(current.path), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: "Update recipe " + current.filename + " via MCP",
      content: encodeBase64Utf8(content),
      sha: current.sha,
      branch: BRANCH,
    }),
  }, env.GITHUB_TOKEN);
  const result = await updated.json().catch(() => ({}));
  if (!updated.ok) throw new Error("GitHub update failed: " + (result.message || updated.status));
  return savedRecipeResult(env, current.path, result.commit?.sha);
}

function createServer(env) {
  const server = new McpServer(
    { name: "Alltid God Mat pa Sateriet", version: VERSION },
    { instructions: "Use the recipe skill for recipe ingestion and editing guidance. Read it with get_recipe_skill when creating or substantially editing a recipe. Before destructive actions, identify the exact recipe first. After every recipe write or deletion, check publication.published. If not true, call get_publication_status with the returned commit. Only report website publication after a completed successful Publish cookbook workflow. Pending, failed or unreadable status is not publication. Never repeat a successful write merely to retry deployment." }
  );

  registerTool(server, "info", {
    description: "Explain what Alltid God Mat pa Sateriet is, how to use the recipe tools, and where to browse the published recipe website.",
    inputSchema: {},
    outputSchema: z.object({ name: z.string(), website: z.string(), description: z.string(), how_it_works: z.array(z.string()), examples: z.array(z.string()) }),
  }, async () => toolResult({
    name: "Alltid God Mat på Säteriet",
    website: "https://mat.valfrid.win",
    description: "Familjens receptsamling på Säteriet.",
    how_it_works: [
      "Du kan lista och läsa sparade recept i GitHub; listan bekräftar inte webbpublicering.",
      "Du kan arbeta fram ett nytt recept i chatten och publicera det när du uttryckligen ber om det.",
      "Du kan uppdatera ett befintligt recept.",
      "Du kan radera ett recept när du uttryckligen ber om det; radering är en destruktiv åtgärd.",
      "Vid skapande eller större redigering finns get_recipe_skill med de aktuella instruktionerna för hur recepten ska hanteras.",
      "Efter varje ändring måste publiceringen bekräftas via get_publication_status för ändringens commit. Bara grön Pages-körning innebär publicerat."
    ],
    examples: [
      "Vilka recept finns?",
      "Visa Gabriels pizza.",
      "Hjälp mig skriva ett nytt recept.",
      "Lägg upp receptet.",
      "Uppdatera receptet.",
      "Ta bort receptet."
    ]
  }));

  registerTool(server, "list_recipes", {
    description: "List saved recipe files in GitHub; does not verify website publication.",
    inputSchema: {},
    outputSchema: z.object({ recipes: z.array(z.string()) }),
  }, async () => {
    const recipes = await listRecipes(env);
    return toolResult({ recipes }, recipes);
  });

  registerTool(server, "get_recipe", {
    description: "Read one saved recipe as complete original Markdown from GitHub. Return the markdown field verbatim when asked to show a recipe; never infer missing content. The legacy text result contains the same Markdown in content.",
    inputSchema: { filename: z.string().describe("Recipe filename or slug, with or without .md") },
    outputSchema: z.object({
      filename: z.string(), path: z.string(),
      markdown: z.string().min(1).describe("Complete original recipe Markdown, including front matter, ingredients, instructions and comments"),
      sha: z.string(),
    }),
  }, async ({ filename }) => {
    const recipe = await getRecipe(env, filename);
    return toolResult({ filename: recipe.filename, path: recipe.path, markdown: recipe.content, sha: recipe.sha }, recipe);
  });

  registerTool(server, "create_recipe", {
    description: "Save a new recipe Markdown file and check deployment status. Fails if the recipe already exists. Follow up with get_publication_status if publication.published is not true.",
    inputSchema: {
      filename: z.string().describe("Lowercase recipe slug, for example kanelbullar.md"),
      content: z.string().describe("Complete recipe in Markdown"),
    },
    outputSchema: savedSchema,
  }, async ({ filename, content }) => toolResult(await createRecipe(env, filename, content)));

  registerTool(server, "get_publication_status", {
    description: "Check Publish cookbook GitHub Pages deployment for the exact commit returned by a recipe write. Only published=true confirms a completed successful deployment. This is read-only; repeat for pending status, never repeat the write.",
    inputSchema: { commit: z.string().regex(/^[a-f0-9]{40}$/i).describe("Full GitHub commit SHA returned by create_recipe, update_recipe or delete_recipe") },
    outputSchema: publicationSchema,
  }, async ({ commit }) => toolResult(await getPublicationStatus(env, commit)));

  registerTool(server, "get_recipe_skill", {
    description: "Read the current recipe-ingestion skill instructions maintained with the recipe repository.",
    inputSchema: {},
    outputSchema: z.object({ markdown: z.string().min(1) }),
  }, async () => {
    const markdown = await getRecipeSkill(env);
    return toolResult({ markdown }, markdown);
  });

  registerTool(server, "delete_recipe", {
    description: "Delete an existing recipe Markdown file. This is destructive; identify the exact recipe before calling it. Check publication status after deletion.",
    inputSchema: {
      filename: z.string().describe("Existing recipe filename or slug"),
    },
    outputSchema: savedSchema,
  }, async ({ filename }) => toolResult(await deleteRecipe(env, filename)));

  registerTool(server, "update_recipe", {
    description: "Replace the Markdown content of an existing recipe while keeping the same filename, and check deployment status.",
    inputSchema: {
      filename: z.string().describe("Existing recipe filename or slug"),
      content: z.string().describe("Complete replacement recipe in Markdown"),
    },
    outputSchema: savedSchema,
  }, async ({ filename, content }) => toolResult(await updateRecipe(env, filename, content)));

  return server;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: json({}).headers });

    if (url.pathname === "/mcp" || url.pathname === "/mcp-v2") {
      if (!env.GITHUB_TOKEN) return json({ error: "GITHUB_TOKEN is not configured" }, 500);
      const mcpRoute = url.pathname;
      return createMcpHandler(() => createServer(env), { route: mcpRoute })(request, env, ctx);
    }

    if (request.method === "GET" && url.pathname === "/") {
      return json({ ok: true, service: "Alltid God Mat pa Sateriet recipe API", mcp: "/mcp", version: VERSION });
    }

    if (request.method === "POST" && url.pathname === "/recipe") {
      if (!env.GITHUB_TOKEN) return json({ error: "GITHUB_TOKEN is not configured" }, 500);
      let body;
      try { body = await request.json(); }
      catch { return json({ error: "Body must be JSON" }, 400); }

      try {
        const result = await createRecipe(env, body.filename, body.content);
        return json(result, 201);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.startsWith("Recipe already exists")) return json({ error: "Recipe already exists" }, 409);
        if (message.startsWith("Invalid")) return json({ error: message }, 400);
        return json({ error: message }, 502);
      }
    }

    return json({ error: "Not found" }, 404);
  },
};