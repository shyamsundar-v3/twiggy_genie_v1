import React, { useState, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronDown,
  MapPin,
  Minus,
  Plus,
  ShoppingBag,
  SlidersHorizontal,
  Utensils,
  X,
  LoaderCircle,
  ShieldCheck,
  Leaf,
  History,
  Trash2,
} from "lucide-react";
import { Genie, Meal } from "./Art";
import "./style.css";

type Profile = {
  city: string;
  diet: string;
  allergens: string[];
  budget: number;
  address?: string;
  email?: string;
};
type Cart = {
  items: { dishId: string; name: string; price: number; quantity: number }[];
  total: number;
};
type Pending = { key: string; total: number; second: boolean };
type Trace = { name: string; args: object; ms?: number; failed?: boolean };
type Message = { role: string; content: string; tools?: Trace[] };
type Order = { id: string; status: string; total: number; etaMinutes: number };
const defaults: Profile = {
  city: "Bengaluru",
  diet: "veg",
  budget: 500,
  allergens: [],
};
const diets: Record<string, string> = {
  veg: "Vegetarian",
  jain: "Jain",
  eggetarian: "Eggetarian",
  nonveg: "Non-veg",
};
const cities = ["Bengaluru", "Chennai", "Delhi", "Hyderabad", "Mumbai", "Pune"];
const prompts = [
  ["Dosa cravings", "Find me a crispy masala dosa"],
  ["Something spicy", "Suggest spicy noodles under ₹400"],
  ["Sweet treats", "Show me desserts under ₹250"],
];
const rupees = (n: number) => "₹" + n.toLocaleString("en-IN");
let token = sessionStorage.getItem("twiggy") ?? "";
async function api(
  path: string,
  data?: object,
  method = data ? "POST" : "GET",
) {
  const r = await fetch("/api/" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    body: data ? JSON.stringify(data) : undefined,
  });
  if (!r.ok) {
    if (r.status === 401 && token) {
      sessionStorage.removeItem("twiggy");
      token = "";
    }
    throw Error(
      r.status === 401
        ? "Sign in again or start a guest session."
        : r.status === 409
          ? "Please wait for the current request to finish."
          : "Could not complete that request. Check your details and try again.",
    );
  }
  return r;
}
const json = async (...args: Parameters<typeof api>) =>
  (await api(...args)).json();
function App() {
  const [profile, setProfile] = useState(defaults),
    [cart, setCart] = useState<Cart>({ items: [], total: 0 }),
    [messages, setMessages] = useState<Message[]>([]),
    [busy, setBusy] = useState(false),
    [input, setInput] = useState(""),
    [pending, setPending] = useState<Pending | null>(null),
    [modal, setModal] = useState(""),
    [error, setError] = useState(""),
    [orders, setOrders] = useState<Order[]>([]),
    [mobile, setMobile] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);
  const count = cart.items.reduce((s, i) => s + i.quantity, 0);
  async function refresh() {
    if (!token) return;
    const [p, c, h] = await Promise.all([
      json("profile"),
      json("cart"),
      json("chat"),
    ]);
    setProfile(p);
    setCart(c);
    setMessages(h.chat);
    setPending(h.pending);
  }
  useEffect(() => {
    refresh().catch((e) => setError(e.message));
  }, []);
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "nearest" });
  }, [messages, pending]);
  async function account(path: string, data: object) {
    const r = await json(path, data);
    token = r.token;
    sessionStorage.setItem("twiggy", token);
  }
  async function send(value: string) {
    const message = value.trim();
    if (busy || !message) return;
    setError("");
    setInput("");
    setBusy(true);
    setMobile(false);
    const approval =
      /^(yes|confirm|place order|yes,? place (?:the )?order)[.!]?$/i.test(
        message,
      )
        ? pending?.key
        : undefined;
    setPending(null);
    const base = [...messages, { role: "user", content: message }];
    let content = "";
    const tools: Trace[] = [];
    const draw = () =>
      setMessages([...base, { role: "assistant", content, tools: [...tools] }]);
    draw();
    try {
      if (!token) await account("guest", defaults);
      const r = await api("chat", { message, approval });
      const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "",
        done = false;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += chunk.value;
        const rows = buffer.split("\n");
        buffer = rows.pop()!;
        for (const row of rows) {
          const { event, data } = JSON.parse(row);
          if (event === "cart") setCart(data);
          if (event === "text") content += data;
          if (event === "tool") tools.push(data);
          if (event === "result") Object.assign(tools[tools.length - 1], data);
          if (event === "done") {
            setPending(data.pending);
            done = true;
          }
        }
        draw();
      }
      if (!done)
        throw Error("Connection interrupted. Refresh before retrying.");
    } catch (e) {
      setError((e as Error).message);
      if (!content) setMessages(base);
    } finally {
      setBusy(false);
    }
  }
  async function save(form: HTMLFormElement) {
    const data = new FormData(form);
    const credentials = {
      email: data.get("email"),
      password: data.get("password"),
    };
    const p = {
      diet: String(data.get("diet")),
      city: String(data.get("city")),
      budget: Number(data.get("budget")),
      allergens: data.getAll("allergens").map(String),
    };
    const address = String(data.get("address") ?? "").trim();
    try {
      if (modal === "Sign in") await account("auth/login", credentials);
      else if (modal === "Create account")
        await account("auth/signup", {
          ...p,
          ...credentials,
          ...(address ? { address } : {}),
        });
      else {
        if (!token) await account("guest", p);
        await api(
          "profile",
          { ...p, ...(address ? { address } : {}) },
          "PATCH",
        );
      }
      await refresh();
      setModal("");
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function showOrders() {
    try {
      setOrders(token ? await json("orders") : []);
      setModal("Orders");
    } catch (e) {
      setError((e as Error).message);
    }
  }
  const auth = modal === "Sign in" || modal === "Create account";
  return (
    <>
      <header>
        <div className="brand">
          <Genie />
          twiggy <em>genie</em>
        </div>
        <button className="city" onClick={() => setModal("Preferences")}>
          <MapPin size={17} />
          {profile.city}
          <ChevronDown size={15} />
        </button>
        <nav>
          <button onClick={showOrders}>
            <History size={18} />
            <span>Orders</span>
          </button>
          <button
            className="avatar"
            aria-label="Account and preferences"
            onClick={() => setModal("Preferences")}
          >
            {profile.email?.[0].toUpperCase() || (
              <SlidersHorizontal size={19} />
            )}
          </button>
          <button className="bag" onClick={() => setMobile(true)}>
            <ShoppingBag size={18} />
            {count}
          </button>
        </nav>
      </header>
      <main>
        <section className="chat">
          <div className="feed">
            {!messages.length ? (
              <article>
                <div className="eyebrow">
                  <Genie /> YOUR FOOD ASSISTANT
                </div>
                <h1>
                  What are you
                  <br /> <i>craving today?</i>
                </h1>
                <p>
                  Tell me a dish, a mood or a budget. I’ll look through nearby
                  menus.
                </p>
                <div className="choices">
                  {prompts.map(([title, prompt], i) => (
                    <button key={title} onClick={() => send(prompt)}>
                      <Meal kind={i} />
                      <b>
                        {title}
                        <ArrowUpRight size={16} />
                      </b>
                    </button>
                  ))}
                </div>
              </article>
            ) : (
              messages.map((m, i) => (
                <div key={i} className={m.role}>
                  {m.role === "assistant" && <Genie />}
                  <div>
                    {m.tools?.map((t, j) => (
                      <details key={j}>
                        <summary>
                          {t.ms === undefined ? (
                            <LoaderCircle className="spin" size={14} />
                          ) : t.failed ? (
                            <X size={14} />
                          ) : (
                            <Check size={14} />
                          )}
                          {t.name.replaceAll("_", " ")}{" "}
                          <small>
                            {t.ms !== undefined ? t.ms + " ms" : "Running"}
                          </small>
                        </summary>
                        <code>{JSON.stringify(t.args)}</code>
                      </details>
                    ))}
                    {m.content && <div className="bubble">{m.content}</div>}
                    {busy && i === messages.length - 1 && !m.content && (
                      <span className="thinking">Thinking…</span>
                    )}
                  </div>
                </div>
              ))
            )}
            {!profile.email && cart?.items.length > 0 && !busy && (
              <div className="approval">
                <button className="primary" onClick={() => setModal("Sign in")}>Sign in to order</button>
                <button onClick={() => setModal("Create account")}>Create account</button>
              </div>
            )}
            {profile.email && pending && !busy && (
              <div className="approval">
                <button className="primary" onClick={() => send("Yes")}>
                  {pending.second ? "Confirm again" : "Yes, place order"} ·{" "}
                  {rupees(pending.total)}
                </button>
                <button onClick={() => send("No")}>No thanks</button>
              </div>
            )}
            <div ref={bottom} />
          </div>
          <footer>
            {error && !modal && <p role="alert">{error}</p>}
            <div className="filters">
              <button disabled={busy} onClick={() => setModal("Preferences")}>
                <Leaf size={14} />
                {diets[profile.diet]}
                <ChevronDown size={14} />
              </button>
              <button disabled={busy} onClick={() => setModal("Preferences")}>
                Budget {rupees(profile.budget)}
                <ChevronDown size={14} />
              </button>
            </div>
            <form
              className="composer"
              onSubmit={(e) => {
                e.preventDefault();
                send(input);
              }}
            >
              <input
                aria-label="Message Genie"
                placeholder="Ask Genie for a dish…"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                maxLength={1500}
              />
              <button aria-label="Send" disabled={busy || !input.trim()}>
                {busy ? <LoaderCircle className="spin" /> : <ArrowUp />}
              </button>
            </form>
            <small>
              <ShieldCheck size={14} /> You’ll always review your cart before
              ordering.
            </small>
          </footer>
        </section>
        <aside className={mobile ? "visible" : ""}>
          <div className="cartHead">
            <ShoppingBag size={22} />
            <h2>Your cart</h2>
            <span>{count}</span>
            <button onClick={() => setMobile(false)}>
              <X />
            </button>
          </div>
          {!count ? (
            <div className="empty">
              <div>
                <Utensils size={35} />
              </div>
              <b>Your cart is empty</b>
              <p>
                Ask Genie to add a dish.
                <br />
                It’ll appear right here.
              </p>
            </div>
          ) : (
            <div className="lines">
              {cart.items.map((i) => (
                <div key={i.dishId}>
                  <b>{i.name}</b>
                  <span>{rupees(i.price * i.quantity)}</span>
                  <div className="step">
                    <button
                      aria-label="Decrease quantity"
                      disabled={busy}
                      onClick={() =>
                        send(
                          i.quantity === 1
                            ? "remove " + i.dishId
                            : "set " + i.dishId + " " + (i.quantity - 1),
                        )
                      }
                    >
                      {i.quantity === 1 ? <Trash2 /> : <Minus />}
                    </button>
                    {i.quantity}
                    <button
                      aria-label="Increase quantity"
                      disabled={busy}
                      onClick={() =>
                        send("set " + i.dishId + " " + (i.quantity + 1))
                      }
                    >
                      <Plus />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
          <div className="total">
            <b>Total</b>
            <b>{rupees(cart.total)}</b>
          </div>
          <button
            className="primary"
            disabled={busy || !count}
            onClick={() => send("review cart")}
          >
            Review cart <ArrowUpRight size={18} />
          </button>
        </aside>
      </main>
      {modal && (
        <div className="overlay">
          <section role="dialog" aria-label={modal}>
            <button
              className="close"
              onClick={() => {
                setModal("");
                setError("");
              }}
            >
              <X />
            </button>
            <h2>{modal}</h2>
            {error && <p role="alert">{error}</p>}
            {modal === "Orders" ? (
              orders.length ? (
                orders.map((o) => (
                  <div className="order" key={o.id}>
                    <b>
                      {o.status.replaceAll("_", " ")} · {rupees(o.total)}
                    </b>
                    <p>{o.id}</p>
                  </div>
                ))
              ) : (
                <p>No orders yet.</p>
              )
            ) : (
              <form
                key={modal}
                onSubmit={(e) => {
                  e.preventDefault();
                  save(e.currentTarget);
                }}
              >
                {auth && (
                  <>
                    <label>
                      Email
                      <input type="email" name="email" required />
                    </label>
                    <label>
                      Password
                      <input
                        type="password"
                        name="password"
                        required
                        minLength={10}
                        placeholder="At least 10 characters"
                      />
                    </label>
                  </>
                )}
                {modal !== "Sign in" && (
                  <>
                    <label>
                      City
                      <select name="city" defaultValue={profile.city}>
                        {cities.map((c) => (
                          <option key={c}>{c}</option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Delivery address
                      <input
                        name="address"
                        defaultValue={
                          profile.address?.endsWith("city centre")
                            ? ""
                            : profile.address
                        }
                        placeholder="City centre by default"
                      />
                    </label>
                    <label>
                      Diet
                      <select name="diet" defaultValue={profile.diet}>
                        {Object.entries(diets).map(([k, v]) => (
                          <option key={k} value={k}>
                            {v}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Budget in rupees
                      <input
                        type="number"
                        name="budget"
                        required
                        min="1"
                        defaultValue={profile.budget}
                      />
                    </label>
                    <fieldset>
                      <legend>Allergies</legend>
                      {[
                        "dairy",
                        "peanut",
                        "tree_nut",
                        "egg",
                        "gluten",
                        "soy",
                        "shellfish",
                      ].map((a) => (
                        <label key={a}>
                          <input
                            type="checkbox"
                            name="allergens"
                            value={a}
                            defaultChecked={profile.allergens.includes(a)}
                          />
                          {a.replace("_", " ")}
                        </label>
                      ))}
                    </fieldset>
                  </>
                )}
                <button className="primary" disabled={busy}>
                  {auth ? modal : "Save preferences"}
                </button>
                {!profile.email && (
                  <div className="switch">
                    {["Sign in", "Create account", "Preferences"]
                      .filter((x) => x !== modal)
                      .map((x) => (
                        <button
                          type="button"
                          key={x}
                          onClick={() => setModal(x)}
                        >
                          {x}
                        </button>
                      ))}
                  </div>
                )}
                {token && (
                  <button
                    type="button"
                    onClick={async () => {
                      await api("auth/logout", {});
                      sessionStorage.removeItem("twiggy");
                      location.reload();
                    }}
                  >
                    {profile.email ? "Sign out" : "End guest session"}
                  </button>
                )}
              </form>
            )}
          </section>
        </div>
      )}
    </>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
