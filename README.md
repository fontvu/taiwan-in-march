# Taiwan in March

A map-led guide to Taiwan in March. Explore ten destinations and plan a five, six or seven day itinerary.

Live site: https://fontvu.github.io/taiwan-in-march/

## Responses backend

Cloudflare Workers Static Assets serve the atlas from `public/index.html` and the admin page at `/admin`. GitHub Pages serves the byte-identical root `index.html`; its form posts to the Worker with CORS. Guest responses are stored in the `taiwan-responses` D1 database (`DB`), never in the static assets.

Admin: https://taiwan-in-march.phoenix-flame93.workers.dev/admin

Admin key files (mode `0600`, outside the repo):

- `/opt/data/.hermes/cache/scratch/taiwan-admin-build/admin-key.txt`
- `/opt/data/.hermes/state/taiwan-admin-key.txt`

Keep both copies until Phong confirms receipt via a private channel. The Worker contains only the key hash.

### Deployment

Run with authorized Workers Scripts and D1 write access:

```sh
npx wrangler d1 create taiwan-responses
# Replace the placeholder database_id in wrangler.toml with the real UUID.
npx wrangler d1 execute taiwan-responses --remote --file=schema.sql
npx wrangler deploy --dry-run
npx wrangler deploy
```

Verify `/health`, `/admin`, and a test response (submit, read, delete) before publishing the matching root `index.html` to GitHub Pages. Then repeat the submit/read/delete check from Pages in a real browser.

On HTTPS, a failed send exposes the local copy panel in the current session. `restoreIdeas()` intentionally restores votes but skips restoring the idea fields on hosted reloads. On `file://`, draft saving and restoration stay local.

Rollback: redeploy the previous Worker version and revert the GitHub Pages commit. Code rollback does not delete the D1 data.
