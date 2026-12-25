# Recipe write API

Cloudflare Worker endpoint for adding Markdown recipes to this repository.

## Cloudflare setup

The Worker needs one secret named `GITHUB_TOKEN`. Create a fine-grained GitHub token restricted to this repository with **Contents: Read and write** and **Actions: Read**, then add it in the Cloudflare Worker settings under Variables and Secrets.

Deploy command for the live MCP service: `npx wrangler deploy --name alltidgodmatpasateriet`

## API

`GET /` is a health check.

`POST /recipe` accepts:

```json
{
  "filename": "my-recipe.md",
  "content": "# My recipe\n\n..."
}
```

For safety, this first version only creates new files in `recipes/`; it will not overwrite an existing recipe.


## Publication verification (MCP 1.5.0)

Create, update and delete return a saved commit and a separate `publication` object. Only `publication.published: true` confirms a completed successful Publish cookbook workflow for the exact commit. Use the read-only MCP tool `get_publication_status` with that commit while the workflow is pending. Never repeat a successful write to retry deployment. Failed checks or missing Actions permission are reported as unverified, without losing the saved commit.

Deploy the updated Worker to activate the new tool; the GitHub Pages workflow does not deploy Worker code.

## MCP 1.6.0: response contract and deployment

All eight MCP tools now advertise an object-shaped `outputSchema` and return
`structuredContent` as well as the original text response, for older clients.
For `get_recipe`, the structured `markdown` field contains the full original
file (including metadata), while the original text JSON retains its `content`
field. Errors are explicit MCP tool errors, not empty successful responses.
Neither `/mcp` nor `/mcp-v2` changes URL or input parameters.

Regression tests exercise the actual Worker MCP HTTP handler with mocked GitHub
responses, including all checked-in recipes and all read/write tools. They
never write to production.

Run from the latest main checkout:

```sh
npm ci
npm test
npm run deploy -- --name alltidgodmatpasateriet
node scripts/verify-mcp.mjs
```

The GitHub workflow **MCP regression tests** runs the tests and validates the
Worker bundle without deploying. Cloudflare Worker production deployment is
separate from GitHub Pages; use the existing Cloudflare account and target
already serving the MCP addresses. The published endpoint is named
`alltidgodmatpasateriet`; the checked-in Wrangler config historically uses
`alltidgodmatpasateriet-api`, so explicitly pass the production name as shown
above rather than deploy to the wrong service. After deployment, the read-only verification
script checks the health version, schemas, recipe list, byte-for-byte contents
of both reported recipes, and errors on both MCP routes. If a custom ChatGPT
plugin still sees the old tool definitions, refresh/reconnect it after deployment
and test the two recipes again.
