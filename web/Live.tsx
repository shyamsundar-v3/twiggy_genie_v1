import React, { useState, useEffect } from "react";
import { Users, Copy, Plus, Clock3 } from "lucide-react";

export type Order = {
  id: string;
  status: string;
  placedAt: string;
  total: number;
  etaMinutes: number;
};
type Cart = {
  items: { dishId: string; name: string; quantity: number; price: number }[];
  total: number;
};
type Api = (
  path: string,
  data?: object,
  method?: string,
  options?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<Response>;
const stages = [
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
];
const labels = [
  "Placed",
  "Accepted",
  "Preparing",
  "Out for delivery",
  "Delivered",
];
export const active = (o: Order) =>
  !["CANCELLED", "DELIVERED"].includes(o.status);

// Native EventSource cannot send a bearer header. Preserve the event cursor
// across fetch streams without exposing credentials in URLs.
export function Watch({
  id,
  api,
  onChange,
}: {
  id: string;
  api: Api;
  onChange: (o: Order) => void;
}) {
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    let cursor = "",
      retry = 1500,
      timer: number;
    async function connect() {
      try {
        const response = await api(
          "orders/" + id + "/events",
          undefined,
          "GET",
          { signal, headers: cursor ? { "Last-Event-ID": cursor } : {} },
        );
        const reader = response
          .body!.pipeThrough(new TextDecoderStream())
          .getReader();
        let buffer = "";
        while (!signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += value;
          const events = buffer.split("\n\n");
          buffer = events.pop()!;
          for (const event of events) {
            const wait = event.match(/^retry: (\d+)/m);
            if (wait) retry = Number(wait[1]);
            const data = event.match(/^data: (.+)/m);
            if (!data) continue;
            const order: Order = JSON.parse(data[1]);
            cursor = event.match(/^id: (.+)/m)?.[1] ?? cursor;
            onChange(order);
            if (!active(order)) return;
          }
        }
      } catch {
        retry = Math.min(15000, retry * 2);
      }
      if (!signal.aborted) timer = window.setTimeout(connect, retry);
    }
    void connect();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [id]);
  return null;
}

export function Progress({ order: o }: { order: Order }) {
  const step = stages.indexOf(o.status);
  const eta = new Date(Date.parse(o.placedAt) + o.etaMinutes * 60000);
  return (
    <div className="progress" role="status">
      <div>
        <strong>{step < 0 ? "Cancelled" : labels[step]}</strong>
        {active(o) && (
          <span>
            <Clock3 size={14} />
            By{" "}
            {eta.toLocaleTimeString("en-IN", {
              hour: "numeric",
              minute: "2-digit",
            })}
          </span>
        )}
      </div>
      {step >= 0 && (
        <ol>
          {labels.map((label, i) => (
            <li
              key={label}
              className={i <= step ? "reached" : ""}
              aria-current={i === step ? "step" : undefined}
            >
              {label}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
type Dish = {
  id: string;
  name: string;
  price: number;
  allergens: string[];
  veg_type: string;
  spice_level: number;
};
type Shared = {
  cart: Cart;
  owner: boolean;
  restaurant: string;
  restaurantId: string | null;
  restaurants: { id: string; name: string; cuisine: string }[];
  dishes: Dish[];
  expiresAt: string;
};
const group = (
  api: Api,
  key: string,
  addition?: object,
  brief = false,
  restaurantId?: string,
) =>
  api("group/cart", addition, addition ? "POST" : "GET", {
    headers: {
      "X-Group-Key": key,
      ...(restaurantId ? { "X-Group-Restaurant": restaurantId } : {}),
      ...(brief ? { "X-Cart-Only": "1" } : {}),
    },
  }).then((r) => r.json() as Promise<Shared>);

function sameCart(a: Cart, b: Cart) {
  return (
    a.items.length === b.items.length &&
    a.items.every((item) =>
      b.items.some(
        (other) =>
          item.dishId === other.dishId &&
          item.quantity === other.quantity &&
          item.price === other.price,
      ),
    )
  );
}

export function Share({
  api,
  busy,
  cart,
  update,
}: {
  api: Api;
  busy: boolean;
  cart: Cart;
  update: (cart: Cart) => void;
}) {
  const [key, setKey] = useState(sessionStorage.getItem("host-invite") ?? "");
  const [message, say] = useState(""),
    [saving, save] = useState(false);
  const url = location.origin + "/#group=" + key;
  function remember(k: string) {
    if (k) sessionStorage.setItem("host-invite", k);
    else sessionStorage.removeItem("host-invite");
    setKey(k);
  }
  useEffect(() => {
    if (!key || busy) return;
    let stopped = false;
    async function sync() {
      try {
        const result = await group(api, key, undefined, true);
        if (stopped) return;
        if (!result.owner) {
          remember("");
          return;
        }
        if (!sameCart(cart, result.cart)) {
          update(result.cart);
          say("The cart changed. Review it again before ordering.");
        }
      } catch (e) {
        if (stopped) return;
        if ((e as Error).message.includes("expired")) {
          remember("");
          say("Sharing ended.");
        } else say("Reconnecting to the group…");
      }
    }
    void sync();
    const timer = setInterval(sync, 5000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [key, busy, cart]);
  async function toggle() {
    save(true);
    try {
      if (key) {
        await api("group", undefined, "DELETE");
        remember("");
        say("Sharing ended.");
      } else {
        const result = await (await api("group", {})).json();
        remember(result.key);
        say(
          "Anyone signed in with this link can view the cart and add dishes for 30 minutes. Only you can check out.",
        );
      }
    } catch (e) {
      say((e as Error).message);
    } finally {
      save(false);
    }
  }
  return (
    <div className="sharing">
      {key ? (
        <>
          <a className="groupAction" href={url}>
            <Users size={18} />
            Open group order
          </a>
          <button
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(url);
                say("Link copied. Only you can check out.");
              } catch {
                say("Select and copy the link below.");
              }
            }}
          >
            <Copy size={15} />
            Copy group link
          </button>
          <button disabled={saving || busy} onClick={toggle}>
            Stop sharing
          </button>
          <input
            readOnly
            aria-label="Group order link"
            value={url}
            onFocus={(e) => e.target.select()}
          />
        </>
      ) : (
        <button
          className="groupAction"
          disabled={saving || busy}
          onClick={toggle}
        >
          <Users size={16} />
          {saving ? "Creating link…" : "Start group order"}
        </button>
      )}
      {message && <small role="status">{message}</small>}
    </div>
  );
}

export function Join({
  api,
  invite,
  leave,
}: {
  api: Api;
  invite: string;
  leave: () => void;
}) {
  const [data, set] = useState<Shared>(),
    [notice, say] = useState(""),
    [busy, save] = useState(false);
  const [turns, setTurns] = useState<{ question: string; answer: string }[]>(
    [],
  );
  const [prompt, setPrompt] = useState("");
  async function ask() {
    const question = prompt.trim();
    if (!question || busy) return;
    save(true);
    say("");
    setPrompt("");
    const base = turns.slice(-10);
    let answer = "";
    const draw = () => setTurns([...base, { question, answer }]);
    draw();
    try {
      const response = await api("chat", { message: question }, "POST", {
        headers: { "X-Group-Key": invite },
      });
      const reader = response
        .body!.pipeThrough(new TextDecoderStream())
        .getReader();
      let buffer = "",
        done = false;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const rows = (buffer + chunk.value).split("\n");
        buffer = rows.pop()!;
        for (const row of rows) {
          const event = JSON.parse(row);
          if (event.event === "text") {
            answer += event.data;
            draw();
          }
          if (event.event === "done") done = true;
        }
      }
      if (!done)
        throw Error("Connection lost. Check the shared cart before retrying.");
      set(await group(api, invite, undefined, false, selected));
    } catch (e) {
      answer += " " + (e as Error).message;
      draw();
    } finally {
      save(false);
    }
  }
  const [selected, select] = useState("");
  const [closed, close] = useState(false);
  useEffect(() => {
    if (busy || closed) return;
    let stopped = false;
    async function load() {
      try {
        const result = await group(
          api,
          invite,
          undefined,
          !!data?.cart.items.length,
          selected,
        );
        if (stopped) return;
        set((old) => ({ ...old, ...result }));
      } catch (e) {
        if (stopped) return;
        const message = (e as Error).message;
        say(message);
        if (message.includes("expired")) close(true);
      }
    }
    void load();
    const timer = setInterval(load, 5000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [busy, closed, !!data?.cart.items.length, selected]);
  async function add(d: Dish) {
    save(true);
    try {
      const result = await group(
        api,
        invite,
        { dishId: d.id, quantity: 1 },
        false,
        data?.restaurantId ?? undefined,
      );
      set(result);
      say("Added " + d.name + " to the shared cart.");
    } catch (e) {
      say((e as Error).message);
    } finally {
      save(false);
    }
  }
  return (
    <div className="overlay">
      <section role="dialog" aria-label="Group order" className="join">
        <button className="close" onClick={leave}>
          Leave
        </button>
        <h2>Group order</h2>
        {notice && <p role="status">{notice}</p>}
        {!closed && !data && !notice && <p>Loading shared cart…</p>}
        {!closed && data && (
          <>
            <h3>
              {data.restaurant} · ₹{data.cart.total}
            </h3>
            {data.cart.items.map((i) => (
              <p key={i.dishId}>
                {i.quantity} × {i.name} · ₹{i.price * i.quantity}
              </p>
            ))}
            <small>
              {data.owner
                ? "You host this order. Leave this view to manage your cart."
                : "Your host will review and place this order."}{" "}
              Link expires at {new Date(data.expiresAt).toLocaleTimeString()}.
            </small>
            {!data.owner && (
              <>
                <div className="groupChat">
                  <b>Ask Genie</b>
                  <p>
                    I can find dishes and add them to this group order. What
                    would you like?
                  </p>
                  <div
                    role="log"
                    ref={(el) => {
                      if (el) el.scrollTop = el.scrollHeight;
                    }}
                  >
                    {turns.map((t, i) => (
                      <div key={i}>
                        <b>{t.question}</b>
                        <p>{t.answer || "Checking the menu…"}</p>
                      </div>
                    ))}
                  </div>
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void ask();
                    }}
                  >
                    <input
                      aria-label="Ask Genie about the group order"
                      placeholder="Find me a masala dosa"
                      value={prompt}
                      onChange={(e) => setPrompt(e.target.value)}
                      maxLength={1500}
                    />
                    <button disabled={busy || !prompt.trim()}>Send</button>
                  </form>
                </div>
                <details>
                  <summary>Browse the menu manually</summary>
                  {!!data.restaurants.length && (
                    <label className="groupSelect">
                      Choose a restaurant
                      <select
                        value={data.restaurantId ?? ""}
                        disabled={busy}
                        onChange={(e) => {
                          select(e.target.value);
                          set(undefined);
                          say("");
                        }}
                      >
                        {data.restaurants.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name} · {r.cuisine}
                          </option>
                        ))}
                      </select>
                      <small>
                        The first dish sets the restaurant for everyone.
                      </small>
                    </label>
                  )}
                  <h3>Add your dishes</h3>
                  {!data.dishes.length && (
                    <p>No dishes match your preferences.</p>
                  )}
                  {data.dishes.map((d) => (
                    <div className="dish" key={d.id}>
                      <div>
                        <b>
                          {d.name} · ₹{d.price}
                        </b>
                        <small>
                          {d.veg_type} · Spice {d.spice_level}/5 · Allergens
                          listed: {d.allergens.join(", ") || "none"}
                        </small>
                      </div>
                      <button
                        aria-label={"Add " + d.name}
                        disabled={busy}
                        onClick={() => add(d)}
                      >
                        <Plus size={16} />
                        Add
                      </button>
                    </div>
                  ))}
                </details>
              </>
            )}
          </>
        )}
      </section>
    </div>
  );
}
