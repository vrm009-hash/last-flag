# Last Flag
## Deploy
1. Unzip and push the contents of this folder to a new GitHub repository.
2. Cloudflare dashboard > Workers & Pages > Create > Import a repository.
3. Worker name: last-flag. Build command: empty. Deploy command: npx wrangler deploy.
## Bot protection (do this before promoting)
1. Cloudflare > Turnstile > add a widget for your site's hostname.
2. In the Worker: Settings > Variables and Secrets, add TURNSTILE_SITEKEY and TURNSTILE_SECRET, both as type Secret.
