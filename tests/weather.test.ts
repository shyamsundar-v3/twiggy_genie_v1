import { expect, test, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { cityWeather, weatherPreference } from "../src/weather.js";
import { findMeal, suggestionPeriod } from "../src/meal.js";

const now = Date.now();
const current = {
  time: Math.floor(now / 1000),
  temperature_2m: 26,
  apparent_temperature: 33,
  precipitation: 0,
  weather_code: 0,
};
test("weather rejects stale, future and incomplete estimates", () => {
  for (const reading of [
    {},
    { ...current, time: current.time - 1900 },
    { ...current, time: current.time + 120 },
  ]) {
    expect(() => weatherPreference(reading, now)).toThrow();
  }
});
test("city requests share only rounded public coordinates and coalesce", async () => {
  const db = {
    restaurant: {
      aggregate: async () => ({ _avg: { lat: 12.97123, lng: 77.58945 } }),
    },
  } as unknown as PrismaClient;
  const fetcher = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(Response.json({ current }));
  try {
    const [one, two] = await Promise.all([
      cityWeather(db, "City A"),
      cityWeather(db, "City A"),
    ]);
    expect(one?.temperature).toBe(26);
    expect(one).toEqual(two);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const url = new URL(String(fetcher.mock.calls[0][0]));
    expect(Object.fromEntries(url.searchParams)).toEqual({
      latitude: "12.97",
      longitude: "77.59",
      current: "temperature_2m,apparent_temperature,weather_code,precipitation",
      timeformat: "unixtime",
    });
    fetcher.mockRejectedValueOnce(Error("offline"));
    expect(await cityWeather(db, "City B")).toBeNull();
  } finally {
    fetcher.mockRestore();
  }
});
test.each([
  [33, 0, "Quinoa Salad"],
  [33, 61, "Medu Vada"],
  [16, 0, "Dal Makhani"],
  [24, 0, "Masala Dosa"],
] as const)(
  "weather changes dinner ranking at %i°C with code %i",
  async (feels, code, name) => {
    const weather = Promise.resolve(
      weatherPreference(
        { ...current, apparent_temperature: feels, weather_code: code },
        now,
      ),
    );
    const dishes = [
      "Quinoa Salad",
      "Medu Vada",
      "Dal Makhani",
      "Masala Dosa",
    ].map((name, i) => ({
      id: String(i),
      name,
      price: 150,
      rating: 4,
      spice_level: 1,
      etaMinutes: 20,
    }));
    const offer = await findMeal(
      { quantity: 1, preview: false },
      200,
      async () => ({
        restaurants: [
          { id: "R", name: "Cafe", is_open: true, cuisine: "Indian", dishes },
        ],
      }),
      () => {},
      true,
      { period: "Dinner", city: "Delhi", weather },
    );
    expect(offer?.choices[0].name).toBe(name);
  },
);
test("weather prompts retain explicit meal times and leave named dishes alone", () => {
  expect(
    suggestionPeriod("Suggest dinner based on today's weather under ₹400"),
  ).toBe("Dinner");
  expect(suggestionPeriod("Weather-based suggestions")).toBeTruthy();
  expect(suggestionPeriod("Suggest noodles for this weather")).toBeUndefined();
});

test("P2 · refresh weather after five minutes and retry outages after 15 seconds", async () => {
  const db = {
    restaurant: { aggregate: async () => ({ _avg: { lat: 19, lng: 73 } }) },
  } as unknown as PrismaClient;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const fetcher = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ current }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(
      Response.json({ current: { ...current, weather_code: 61 } }),
    );
  try {
    const read = () => cityWeather(db, "Cache test");
    expect((await read())?.condition).toBe("Clear");
    clock.mockReturnValue(now + 299999);
    expect((await read())?.condition).toBe("Clear");
    expect(fetcher).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(now + 300000);
    expect(await read()).toBeNull();
    clock.mockReturnValue(now + 314999);
    expect(await read()).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
    clock.mockReturnValue(now + 315000);
    expect((await read())?.condition).toBe("Precipitation");
    expect(fetcher).toHaveBeenCalledTimes(3);
  } finally {
    clock.mockRestore();
    fetcher.mockRestore();
  }
});
