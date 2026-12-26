import { z } from "zod";
import type { PrismaClient } from "@prisma/client";
import { centre } from "./catalog.js";

const current = z.object({
  time: z.int().positive(),
  temperature_2m: z.number().min(-60).max(65),
  apparent_temperature: z.number().min(-80).max(90),
  precipitation: z.number().nonnegative(),
  weather_code: z.int().min(0).max(99),
});

export function weatherPreference(value: unknown, now = Date.now()) {
  const c = current.parse(value);
  const age = now - c.time * 1000;
  if (age < -60000 || age > 30 * 60000)
    throw Error("Weather outside freshness window");
  const code = c.weather_code;
  const wet = c.precipitation > 0 || code >= 51;
  const condition =
    code >= 95
      ? "Thunderstorms"
      : wet
        ? "Precipitation"
        : code >= 45
          ? "Fog"
          : code === 3
            ? "Overcast"
            : code > 0
              ? "Partly cloudy"
              : "Clear";
  const preference = wet
    ? {
        reason: "Rainy weather · warm, savoury picks",
        match: /vada|bhaji|sambar|paratha|noodles|khichdi|curry/i,
      }
    : c.apparent_temperature >= 30
      ? {
          reason: "Warm weather · lighter picks",
          match: /salad|fruit|sprouts|lemon rice|chaat|rasmalai/i,
        }
      : c.apparent_temperature <= 18
        ? {
            reason: "Cool weather · hearty picks",
            match: /dal |curry|biryani|khichdi|paratha|sambar|masala/i,
          }
        : {
            reason: "Mild weather · everyday favourites",
            match: /dosa|thali|bowl|roll|rice|paneer/i,
          };
  return {
    ...preference,
    condition,
    temperature: c.temperature_2m,
    feelsLike: c.apparent_temperature,
    time: c.time,
  };
}
type Weather = ReturnType<typeof weatherPreference>;
const cache = new Map<
  string,
  { expires: number; request: Promise<Weather | null> }
>();

// Only public city coordinates go upstream. The cache is an optional per-instance
// optimization and never stores account data, chat history or delivery addresses.
export function cityWeather(db: PrismaClient, city: string) {
  const cached = cache.get(city);
  if (cached && cached.expires > Date.now()) return cached.request;
  const request = (async () => {
    const { lat, lng } = await centre(db, city);
    const url = new URL("https://api.open-meteo.com/v1/forecast");
    url.search = new URLSearchParams({
      latitude: lat.toFixed(2),
      longitude: lng.toFixed(2),
      current: "temperature_2m,apparent_temperature,weather_code,precipitation",
      timeformat: "unixtime",
    }).toString();
    const response = await fetch(url, {
      signal: AbortSignal.timeout(3000),
      redirect: "error",
    });
    if (!response.ok) throw Error("Weather unavailable");
    return weatherPreference((await response.json()).current);
  })().catch(() => null);
  const entry = { request, expires: Date.now() + 300000 };
  cache.set(city, entry);
  void request.then((w) => {
    entry.expires = w
      ? Math.min(entry.expires, w.time * 1000 + 1800000)
      : Date.now() + 15000;
  });
  return request;
}

export function weatherSummary(city: string, w: Weather | null) {
  if (!w)
    return "Current weather unavailable in " + city + ". Using meal time only.";
  const time = new Date(w.time * 1000).toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
  });
  return (
    city +
    " · " +
    w.condition +
    " · " +
    Math.round(w.temperature) +
    "°C (feels like " +
    Math.round(w.feelsLike) +
    "°C)\n" +
    time +
    " IST · Open-Meteo"
  );
}
