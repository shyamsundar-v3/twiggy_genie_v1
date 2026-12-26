const indiaHour = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  hour: "2-digit",
  hourCycle: "h23",
});

export function mealPeriod(now = new Date()) {
  const hour = Number(indiaHour.format(now));
  if (hour < 5 || hour >= 23) return "Late night";
  if (hour < 11) return "Breakfast";
  if (hour < 16) return "Lunch";
  if (hour < 19) return "Evening snacks";
  return "Dinner";
}

export type Period = ReturnType<typeof mealPeriod>;
