# Availability: adding and changing listings

For Sales. This page is in the repo only. It is not linked from the site.

## What the site shows

A tool's "Available on" badges, its product page and the Where to buy page come from one file: `data/availability.json`.

A listing shows when either:

- its `status` is `live` and the checker has set `verified` to `true`, or
- its `status` is `manual_verified` and `manualVerifiedAt` has a date. Use this only in the case below.

Direct (Stripe) shows from each product's own page. It needs no setting.

## Add a listing

1. Open `data/availability.json`.
2. Find the product under `products` by its `slug`, for example `"peppol"`. The `code` field (P103 and so on) helps you find it.
3. Under that product's `listings`, add the channel id as a key, with the URL and status:

   ```json
   "claude": {
     "url": "https://claude.ai/directory/policyworks-nexus-line",
     "status": "live"
   }
   ```

4. Leave out `verified`, `checkedAt`, `httpStatus`, `method` and `reason`. The checker writes them.
5. Commit to `main`. The `availability-check` workflow runs on that push, checks the URL and writes the result back. The listing appears once the check passes and the site has redeployed.

If the listing does not appear after the workflow run has finished, open the run in GitHub Actions and read the `reason` for that listing in `data/availability.json`.

## Listing fields

| Field | Needed | What it does |
| --- | --- | --- |
| `url` | Yes | The public listing page. Must start with https. |
| `status` | Yes | `live`: shown once the check passes. `pending`: hidden, still checked. `unverified`: hidden, used until the listing is confirmed public. `manual_verified`: shown from `manualVerifiedAt`, even if the check cannot pass. |
| `checkUrl` | No | A different URL for the check only, for example an API address. |
| `mustContain` | No | Text the page must contain. Not case sensitive. |
| `mustNotContain` | No | Text the page must not contain, for example `Pending approval` or `Page not found`. |
| `titleMustContain` | No | Text the page title must contain, usually the listing name. |
| `titleMustNotEqual` | No | A title the page must not have, for example `Claude`. A missing Claude listing has that title. |
| `autoPromote` | No | `true` sets a `pending` listing to `live` once it passes. |
| `manualVerifiedAt` | For `manual_verified` | The date (YYYY-MM-DD) Sales confirmed the listing is published. |
| `manualSource` | No | How it was confirmed, for example `Sales confirmed published`. |
| `verify` | No | `npm-registry` for npm packages only. Leave out otherwise. |

Do not edit `verified`, `checkedAt`, `httpStatus`, `method` or `reason`. The checker overwrites them.

## Checks

- The checker first requests the page the way a browser would. If the site blocks that request (403, 429 or a bot challenge page), or the page comes back without the listing content, the page is opened in headless Chrome. It waits up to about 25 seconds for a challenge to clear.
- A listing passes only when every check passes. A page that is still a challenge, or is a not-found page, never passes.
- A listing that fails stays hidden, and the `reason` says why.
- The checker writes the files only when something other than the timestamps changed.

## manual_verified (last resort)

Use this only when Sales has confirmed a listing is published and the automated check cannot verify it, for example because the site blocks the check, or because it is an invite-only page. Zapier invite pages redirect to a Zapier login page, so the check cannot confirm them. Do not use it for anything else.

```json
"cursor-directory": {
  "url": "https://cursor.directory/plugins/example",
  "status": "manual_verified",
  "manualVerifiedAt": "2027-01-15",
  "manualSource": "Sales confirmed published"
}
```

- The listing shows at once. The checker still runs and records its result in `verified`, `httpStatus`, `method` and `reason`.
- If a later check passes, the listing keeps showing.
- If the listing comes down, change `status` to `unverified`.
- Without `manualVerifiedAt`, the listing stays hidden.

## Channel ids

Use these ids as keys under `listings`:

| Id | Channel |
| --- | --- |
| `rapidapi` | RapidAPI |
| `apify` | Apify Store |
| `n8n` | n8n |
| `postman` | Postman |
| `mcp-registry` | Official MCP Registry |
| `glama` | Glama |
| `claude` | Claude |
| `cursor-directory` | Cursor Directory |
| `mcp-so` | mcp.so |
| `mcpservers-org` | MCP Servers |
| `mcp-market` | MCP Market |
| `g2` | G2 |
| `capterra` | Capterra |
| `saashub` | SaaSHub |
| `alternativeto` | AlternativeTo |
| `zapier` | Use in Zapier (invite-only for now) |
| `odoo` | Odoo Apps |
| `chrome-web-store` | Chrome Web Store |
| `aws-marketplace` | AWS Marketplace |
| `atlassian` | Atlassian Marketplace |

`direct` is the site's own channel. Products sold direct use `"direct": true` on the product. Do not add a `direct` listing.

The channel-level `status` (for example `pending` on Zapier) is not read by the site or the checker. Listing statuses decide what shows.

## Add a new channel

1. Add an object to `channels` in `data/availability.json`:

   ```json
   {
     "id": "example-directory",
     "name": "Example Directory",
     "kind": "Developer directory",
     "homepage": "https://example.com/",
     "mark": "ED",
     "color": "#2B5A8A",
     "description": "One line about the directory for buyers.",
     "checks": {
       "mustContain": ["PolicyWorks"]
     }
   }
   ```

   - `id`: lower case, hyphens only. It is the key used under `listings`.
   - `mark`: two or three letters shown in the badge.
   - `color`: a six-digit hex colour, for example `#2B5A8A`.
   - `homepage`: the directory's own site, or `null` if there is no evidenced URL.
   - `checks` (optional): the checks that apply to every listing in the channel. A listing can set its own value to override one.
2. Add listings under the relevant products, as above.
3. Commit to `main` and check the workflow run.

## Checker reference

Run it by hand on a machine with Node 20 and Chrome:

- `node scripts/check-availability.mjs` checks every listing and writes the files if the results changed.
- `node scripts/check-availability.mjs --dry-run` checks and prints results without writing.
- `node scripts/check-availability.mjs --probe URL --channel ID` checks one URL with one channel's rules and prints the result.

The browser step uses the Chrome found on the PATH or at `CHROME_PATH`. It needs `playwright-core` to be installed where Node can find it, for example with `NODE_PATH`. Without it, the browser step is skipped and the listing is recorded as "browser check unavailable".
