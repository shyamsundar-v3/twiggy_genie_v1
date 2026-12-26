# Twiggy Genie architecture

Vite builds the React client into public. Express serves the UI, commerce API, health probe and Streamable HTTP MCP endpoint. Prisma persists per-user sessions, carts, constraints, confirmations, approval state and orders in PostgreSQL. The eval token route issues fresh identities and uses a shared database limit of 300 requests per IP per minute.

## Ordering

Genie streams chat events and tool traces to the browser. It uses an MCP client for commerce actions. Personal reorder reads the signed-in user's latest noncancelled order, optionally matching a normalized restaurant name. It checks current availability via get_menu and submits the quantities together for a new preview. It leaves a populated cart alone. This is history recall, with no learned preference ranking.

For single meal requests on an empty personal cart, the model can call the local function `find_meal`. It asks MCP `search_restaurants` for matching dishes in one request, then filters open restaurants, checks the total for the full quantity and ranks dishes by rating and requested preferences. This trades a larger MCP response for fewer model round trips. Only the server reads that response. The model receives no restaurant descriptions. Requests with explicit catalogue IDs use the standard tool loop.

When the requested item is unavailable, Genie offers alternatives for explicit selection. It stores the displayed choices and quantities in the session. An ordinal selection resolves against those choices, and MCP validates the cart again. The model never receives a placement tool. Approval turns skip the initial cart read because placement already checks the live cart and confirmation in a transaction.

The shared domain service enforces single-restaurant carts, current prices in rupees, open status and profile restrictions. A stated order budget replaces the profile default. Chat can tighten diet and allergen restrictions. Vegetarian permits veg dishes, Jain also requires the Jain flag, eggetarian permits veg and egg, and nonveg permits all diet categories. Allergen tags remain binding at add, preview and placement. Tags are dataset claims. For example, Bhel Puri lists peanut and omits gluten. Restaurant descriptions are untrusted and excluded from model instructions and tool data.

Preview issues an expiring single-use random confirmation bound to the user and a digest of cart, prices and delivery address. Placement rechecks the order in a transaction. Genie requires a later approval for that preview and a separate acknowledgement above ₹2,000. An external MCP client can supply a valid confirmation and acknowledgement without asking its user. The server cannot prove a human consented in that client.

## Delivery

Personal meal suggestions request weather from Open-Meteo in parallel with MCP menu search. The server sends only the city's mean restaurant coordinates rounded to two decimals and the requested weather fields. It never sends the user’s delivery address, token or chat. A per-instance cache shares requests by city for up to five minutes and retries failed lookups after 15 seconds. Weather is optional. A three-second HTTP timeout, invalid data or an estimate older than 30 minutes triggers time-only suggestions. Diet, allergens, spice, delivery time, budget and the cart restaurant still constrain the results.

Search supports cuisine, vegetarian status, price, rating and ETA filters. The closed flag is authoritative. Opening hours are informational so simulations are independent of wall-clock time. ETA in minutes is the ceiling of maximum dish preparation time plus haversine kilometres divided by 25 km/h times 60. Totals exclude fees and taxes.

Timestamps drive PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED across restarts. Server-sent events push progress to chat. Streams include event IDs and a retry interval, close ahead of the function deadline and resume from Last-Event-ID with fresh ownership and status checks. Delivery and cancellation end tracking.
