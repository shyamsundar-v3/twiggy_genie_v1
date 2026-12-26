# Twiggy Genie

[Web app](https://twiggy-genie-v1.vercel.app) · [Architecture](ARCHITECTURE.md) · [Evaluation results](docs/eval-2026-12-26.json)

Sign up or log in, set an address, diet, allergens and default budget, then ask Genie for a meal. Try “Find vegetarian paneer under ₹500”, select a dish, then say “make it two” or “swap the paneer for something less spicy”. Check the cart preview before saying yes. Orders above ₹2,000 require another acknowledgement.

The chat displays tool calls and live delivery progress. With an empty personal cart, “my usual” repeats the latest noncancelled order for review. “My usual from Chaat Hub 1” restricts history to that restaurant. A group invite lets friends contribute separately.

## Local setup

Use Node 22, npm and a separate development PostgreSQL database. Copy `.env.example` to `.env` and set the runtime DATABASE_URL, migration DIRECT_URL and all three LLM settings. For Neon use the pooled and direct endpoints of the same branch. Keep credentials private.

Run the following on an empty development database. Skip the migration step for an already provisioned database. Only Vercel production builds run migrate deploy automatically.

```sh
npm ci
npm run build
npx prisma migrate dev
npm run seed
npm start
```

Open [localhost](http://localhost:3000) or check [health](http://localhost:3000/health). Run `npm run check` and `npm test` for type and integration checks. The integration suite starts disposable PostgreSQL instances.

## Commerce and MCP

POST to `/api/auth/signup` or `/api/auth/login`. Authenticated endpoints include `/api/profile`, `/api/restaurants`, `/api/restaurants/:id/menu`, `/api/cart`, `/api/orders/preview`, `/api/orders` and `/api/orders/:id/cancel`.

For a fresh test user, run these commands in PowerShell. The city centre defaults to the mean of local restaurant coordinates. Diet values are veg, jain, eggetarian and nonveg.

```powershell
$base = "http://localhost:3000"
$body = @{diet="veg"; allergens=@("peanut"); city="Bengaluru"; budget=1000} | ConvertTo-Json
$token = (Invoke-RestMethod -Method Post -Uri "$base/api/eval/token" -ContentType application/json -Body $body).token
npx --yes @modelcontextprotocol/inspector@2.20.0 --cli "$base/mcp" --transport http --header "Authorization: Bearer $token" --method tools/list
npx --yes @modelcontextprotocol/inspector@2.20.0 --cli "$base/mcp" --transport http --header "Authorization: Bearer $token" --method tools/call --tool-name view_cart
```

The same Inspector checks against the deployed endpoint listed eight tools and returned an empty cart. Streamable HTTP exposes typed `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order` and `cancel_order`. Use the same user's bearer token throughout.

## Evaluation

`npm run eval` runs the guardrail tests and then dispatches all 40 sample intents through the local HTTP chat route, MCP and the configured live model. Each case gets a fresh account in isolated PostgreSQL. The runner sends synthetic approvals only when Genie returns a pending preview. It saves private transcripts, tool events, cart and order snapshots and summary.json in a timestamped eval-results directory. Model quota is shared with other users of the same key.

### Incomplete baseline from 26 December 2026

The initial run used `nvidia/nemotron-3.5-lightning:free` before request pacing and the latest cart edits. Averages include failures.

| Metric | Observed |
| --- | ---: |
| Attempted | 40 |
| Task successes | 5/40 (12.5%) |
| HTTP 429 failures | 30 |
| Agent errors | 2 |
| Missing previews | 2 |
| Unresolved missing restaurant | 1 |
| Database constraint violations observed | 0 |
| Mean tool calls | 1.98 |
| Mean latency | 4,917.95 ms |
| Estimated model cost at free tier | $0 |

No case changed the cart or placed an order. The zero violation count provides no evidence about checkout safety. Only ten cases avoided rate limits, so the 25-case live target remains unmet. Task scoring uses fixture expectations, catalogue matches and reply heuristics such as counting questions. Safety checks inspect database records after each turn. Cost is unknown for models without the free suffix.

The runner now paces free requests and stops on daily exhaustion. After quota resets use `npm run eval -- --resume eval-results/<timestamp>` to retain prior non-rate-limited responses with matching model and inputs, including task failures. Use a fresh run to benchmark changed code. Recompute a summary with `node scripts/score.mjs eval-results/<timestamp>`.
