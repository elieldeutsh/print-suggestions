# Print suggestions

A small website where people suggest a 3D print or upload their own model.
Every submission turns into a GitHub issue. Attached files are committed to the
submissions repo and linked from the issue, and photos show inline.

Runs on Cloudflare Workers (free plan) with one KV namespace. No database, no framework.

## How spam is kept out
- **Email confirmation:** the submitter gets a link, and nothing reaches GitHub until they click it (it expires after 48 hours). The link opens a page with a button, so email scanners that open links can't confirm by themselves. A confirmed email skips confirmation for 90 days (`rememberConfirmedDays`, 0 turns this off).
- **Allowlist:** emails you add on `/admin` go straight through.
- **Manual review:** `/admin` lists unconfirmed submissions. Approve, approve and allowlist, or delete.
- **Cloudflare Turnstile** on the form, checked again by the Worker.
- Also: a hidden honeypot field and a per-hour limit per email and per IP.
- Social follower checks aren't possible: Instagram's API only says whether someone follows a business after they have messaged it. The Instagram field is for your information only.

## Configure
All business details live in **`site.config.json`**. It is created from `site.config.example.json` the first time you run `npm run dev` or `npm run deploy`, and it is git-ignored, so your details stay out of the repo.

| Key | What it does |
| --- | --- |
| `businessName` | Shown in page titles, the header and emails |
| `handle`, `socialUrl` | Footer link, e.g. your Instagram |
| `heading`, `intro`, `footerNote` | Page text |
| `accentColor` | Button and link colour (hex) |
| `turnstileSiteKey` | Cloudflare Turnstile site key; leave empty to turn the check off |
| `githubRepo`, `githubBranch` | Where issues and files go (`owner/repo`) |
| `issueLabels` | Labels added to every issue, plus `suggestion` or `upload` |
| `emailFrom`, `emailReplyTo` | Sender of the confirmation email; the domain must be verified with your email provider |
| `showEmailInIssue` | Put the submitter's email in the issue. Set `false` if the submissions repo is public |
| `rememberConfirmedDays`, `maxFiles`, `maxTotalMB`, `rateLimitPerHour` | Limits |

A Worker var overrides the file at deploy time: `BUSINESS_NAME`, `GITHUB_REPO`, `GITHUB_BRANCH`, `EMAIL_FROM`, `ISSUE_LABELS`, `MAX_FILES`, `MAX_TOTAL_MB`, `RATE_LIMIT_PER_HOUR`, `REMEMBER_CONFIRMED_DAYS`, `HIDE_EMAIL_IN_ISSUE`.

## Deploy
1. `npm install`
2. Edit `site.config.json`.
3. `npx wrangler kv namespace create SUBMISSIONS`, and put the id in `wrangler.jsonc`.
4. Make a GitHub repo for submissions with at least one commit on its branch. **Keep it private**: issues hold submitters' details and files. Create a fine-grained token for that repo only with **Issues: read and write** and **Contents: read and write**.
5. Secrets:
   - `npx wrangler secret put GITHUB_TOKEN`
   - `npx wrangler secret put ADMIN_TOKEN` (a long random string; you type it on `/admin`)
   - Email, one of:
     - [Resend](https://resend.com): verify your domain, then `npx wrangler secret put RESEND_API_KEY`
     - Cloudflare Email Service: add `"send_email": [{ "name": "EMAIL" }]` to `wrangler.jsonc`, with the sender domain onboarded
6. Bot check (recommended): in the Cloudflare dashboard open **Turnstile → Add widget**, add your site's hostname, and choose **Managed**. Put the site key in `turnstileSiteKey` in `site.config.json`, then `npx wrangler secret put TURNSTILE_SECRET` with the secret key. Once a site key is set, every submission must pass the check; if the secret is missing, submissions are refused rather than let through.
7. `npm run deploy`

## Files accepted
Photos have their own picker (phones offer the camera or gallery). They are resized in the browser to 2000 px on the longest side before upload, so phone pictures stay small.

STL, 3MF, OBJ, STEP/STP, F3D, SCAD, G-code, PNG, JPG, GIF, WEBP, HEIC, PDF, TXT, ZIP. Bigger models are better shared as a link.

## Local testing
`npx wrangler dev -c wrangler.test.jsonc` runs with `EMAIL_MODE=log`, so confirmation links are printed in the console instead of emailed, and GitHub calls go to `GITHUB_API_BASE` (point it at a fake server).

## License
MIT
