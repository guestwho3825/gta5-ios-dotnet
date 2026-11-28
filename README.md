# Strata Relay (by hihellohejo)

Links Claude (custom connector) with Strata+ on the phone. Cloudflare Workers free plan, one Durable Object.

- Claude connector URL: `https://strata-relay.<your-subdomain>.workers.dev/mcp/<key>` (Strata+ shows it, with a Copy button)
- Strata+ uses `/pair`, `/d/<key>/report`, `/d/<key>/poll`, `/d/<key>/result`
- Deploy: push to the `relay` branch with repo secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
