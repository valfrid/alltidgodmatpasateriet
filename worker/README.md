# Recipe write API

Cloudflare Worker endpoint for adding Markdown recipes to this repository.

## Cloudflare setup

The Worker needs one secret named `GITHUB_TOKEN`. Create a fine-grained GitHub token restricted to this repository with **Contents: Read and write** and **Actions: Read**, then add it in the Cloudflare Worker settings under Variables and Secrets.

Deploy command: `npx wrangler deploy`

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
