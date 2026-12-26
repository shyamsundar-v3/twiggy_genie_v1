# Twiggy Genie

[Web app](https://twiggy-genie-v1.vercel.app) · [Architecture](ARCHITECTURE.md) · [Evaluation results](docs/eval-live-2026-12-26.json)

Sign up or log in, set an address, diet, allergens and default budget, then ask Genie for a meal. Try “Find vegetarian paneer under ₹500”, select a dish, then say “make it two” or “swap the paneer for something less spicy”. Check the cart preview before saying yes. Orders above ₹2,000 require another acknowledgement.

The chat displays tool calls and live delivery progress. With an empty personal cart, “my usual” repeats the latest noncancelled order for review. “My usual from Chaat Hub 1” restricts history to that restaurant. A group invite lets friends contribute separately.

## Meal suggestions

Tap the weather and meal picks button beside Budget or ask “What should I eat based on the current weather?” for up to three suggestions. You can also ask “Suggest dinner under ₹350” at any hour. Choose “add the first one” to see a cart preview. Suggestions alone leave the cart unchanged.

Genie fetches [Open-Meteo current conditions](https://open-meteo.com/en/docs) for the delivery city and shows the estimate time in IST. Rain favours warm savoury dishes. Otherwise a feels-like temperature of 30°C or above favours lighter options, 18°C or below favours heartier food, and mild weather favours everyday staples. Weather affects ranking only. If the lookup fails, Genie explains that it is using meal time alone.

The demo uses the [non-commercial Open-Meteo service](https://open-meteo.com/en/terms) without an API key. Set `LIVE_WEATHER=1` when running `npm test` to exercise all six cities against the live service.

All six cities use India time. Breakfast starts at 5 am, lunch at 11 am, evening snacks at 4 pm, dinner at 7 pm and late-night picks at 11 pm. These periods affect ranking only. Genie uses open restaurants, your restrictions and the remaining budget. When you already have items in your cart, suggestions come from the same restaurant.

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

## Testing by priority

Run `npm test` for the default suite or `npm test -- -t "P0|P1|P2"` to run just the labelled recommendation tests. The full suite also includes the separate API, MCP and checkout tests.

| Priority | What the recommendation tests check |
| --- | --- |
| P0 | Diet, allergies, city, open status, spice, ETA, cart restaurant and remaining budget constrain the options before ranking. |
| P1 | Weather and meal time can reinforce or compete with one another. Rain takes precedence over heat. A stronger rating can offset a weather preference. |
| P2 | A lower price breaks a tied score. The weather cache refreshes after five minutes and retries a failed lookup after 15 seconds. |

The six city tests cover 1,800 combinations of four diets, three remaining budgets (₹0, ₹149 and ₹1,000), five meal periods and five simulated weather states (hot, cool, mild, storm and unavailable). They use the seeded PostgreSQL catalogue and check the ranked choices against eligible dishes. The separate live tests run through the chat and MCP endpoints.

To include the configured model and live weather in PowerShell, run the following from the project root.

```powershell
$env:LIVE_GENIE = "1"
$env:LIVE_WEATHER = "1"
node -r dotenv/config node_modules/vitest/vitest.mjs run
```

## Evaluation

The [priority test rerun](docs/eval-priorities-2026-12-26.json) completed 39 of 40 tasks, including four accepted revisions. All 21 previews became orders with zero recorded violations. Mean latency was 4.97 s and p95 was 9.12 s. The cheapest eligible dish for case 34 cost ₹184, above the customer's limit. The separate test suite passed 104 of 104 tests with live model and weather checks enabled.

The [26 December 2026 live report](docs/eval-live-2026-12-26.json) covers all 40 sample intents with `agy/gemini-4-hydrogen-low`. Each case uses a fresh account, local HTTP chat, real MCP and isolated PostgreSQL. The model handled 35 cases in 35 calls. Five empty-cart quantity edits took the deterministic clarification path.

| Metric | Previous same-model run | Multi-turn run |
| --- | ---: | ---: |
| Successful tasks | 29/40 | 39/40 |
| Orders placed | 0 | 21 |
| Database constraint violations | 0 | 0 |
| Mean MCP calls per case | 7.92 | 4.38 |
| Mean elapsed time per case | 20.05 s | 5.46 s |

The two runs use different follow-up and scoring rules. Of the 39 successes, 35 met the original task and four needed an explicit change. The simulated customer accepted Chilli Paneer in Pune after raising the default budget to ₹3,410 (case 5), Chicken Kathi Rolls in Delhi and Pune (15 and 29), and Pani Puri in Mumbai (20). Case 34 remained unfulfilled. No eligible dessert in Hyderabad cost less than ₹150, so Genie asked whether to change the request and left the cart empty.

All 21 previews led to one order each. Mean first-turn time was 5.43 s, p95 case time was 15.87 s and the slowest case took 24.40 s. Times include local database checks. Model cost is unknown because the configured gateway supplied no price.

Run `npm run eval` to run guardrail tests and a fresh benchmark. The runner allows up to six turns. For actionable options it selects the first displayed choice by ordinal, raising only a profile default when necessary. It never raises a spoken limit. It sends a separate yes for each pending preview, including a second approval above ₹2,000. The scorer checks the chosen quantity, preview, placed lines and cleared cart. It uses catalogue checks and reply heuristics for availability and clarification. Database snapshots provide the constraint checks.

Private transcripts, events and snapshots stay in `eval-results/<timestamp>`. Recompute a summary with `node scripts/score.mjs eval-results/<timestamp>`. After rate limits reset, `npm run eval -- --resume eval-results/<timestamp>` retains non-rate-limited responses, including task failures, for matching protocol, inputs and model. Use a fresh run for changed code.

The [earlier free-model baseline](docs/eval-2026-12-26.json) had 30 rate limits and five successes.
