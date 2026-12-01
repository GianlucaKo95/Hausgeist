type HaState = { entity_id: string; state: string; attributes: Record<string, unknown> };

/**
 * Wetter von Open-Meteo (Deutscher Wetterdienst u. a., kostenlos, ohne Schlüssel).
 * Standard-Ort ist zone.home aus Home Assistant.
 */

const CODES: Record<number, string> = {
  0: "klar", 1: "überwiegend klar", 2: "teils bewölkt", 3: "bedeckt", 45: "Nebel", 48: "Reifnebel",
  51: "leichter Nieselregen", 53: "Nieselregen", 55: "starker Nieselregen", 56: "gefrierender Nieselregen", 57: "gefrierender Nieselregen",
  61: "leichter Regen", 63: "Regen", 65: "starker Regen", 66: "gefrierender Regen", 67: "gefrierender Regen",
  71: "leichter Schneefall", 73: "Schneefall", 75: "starker Schneefall", 77: "Schneegriesel",
  80: "Regenschauer", 81: "Regenschauer", 82: "heftige Regenschauer", 85: "Schneeschauer", 86: "Schneeschauer",
  95: "Gewitter", 96: "Gewitter mit Hagel", 99: "Gewitter mit Hagel",
};

export const describeCode = (c: number): string => CODES[c] ?? "unbekannt";

export function homeCoords(states: HaState[]): { lat: number; lon: number } | null {
  const home = states.find((s) => s.entity_id === "zone.home");
  const lat = Number(home?.attributes.latitude), lon = Number(home?.attributes.longitude);
  return Number.isFinite(lat) && Number.isFinite(lon) && (lat !== 0 || lon !== 0) ? { lat, lon } : null;
}

interface OpenMeteo {
  current: { time: string; temperature_2m: number; apparent_temperature: number; precipitation: number; weather_code: number; wind_speed_10m: number; wind_gusts_10m: number };
  hourly: { time: string[]; temperature_2m: number[]; precipitation_probability: number[]; precipitation: number[]; weather_code: number[] };
  daily: { time: string[]; temperature_2m_max: number[]; temperature_2m_min: number[]; precipitation_probability_max: number[]; precipitation_sum: number[]; weather_code: number[]; sunrise: string[]; sunset: string[] };
}

export interface Weather {
  jetzt: { temperatur: number; gefuehlt: number; wetter: string; niederschlag_mm: number; wind_kmh: number; boeen_kmh: number };
  naechste_stunden: { zeit: string; temperatur: number; regenwahrscheinlichkeit: number; wetter: string }[];
  tage: { datum: string; min: number; max: number; regenwahrscheinlichkeit: number; niederschlag_mm: number; wetter: string; sonnenaufgang: string; sonnenuntergang: string }[];
  frost_naechste_nacht: boolean;
  quelle: string;
}

export async function fetchWeather(pos: { lat: number; lon: number }, days = 3): Promise<Weather> {
  const url = "https://api.open-meteo.com/v1/forecast?" + new URLSearchParams({
    latitude: pos.lat.toFixed(4), longitude: pos.lon.toFixed(4), timezone: "Europe/Berlin",
    current: "temperature_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,wind_gusts_10m",
    hourly: "temperature_2m,precipitation_probability,precipitation,weather_code",
    daily: "temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,weather_code,sunrise,sunset",
    forecast_days: String(Math.min(Math.max(days, 1), 7)),
  });
  const res = await fetch(url, { headers: { "User-Agent": "Hausgeist/1.0" }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Wetterdienst nicht erreichbar (${res.status})`);
  const w = (await res.json()) as OpenMeteo;
  const nowHour = w.current.time.slice(0, 13);
  const start = Math.max(0, w.hourly.time.findIndex((t) => t.slice(0, 13) >= nowHour));
  const hours = w.hourly.time.slice(start, start + 12).map((t, i) => ({
    zeit: t.slice(11, 16),
    temperatur: Math.round(w.hourly.temperature_2m[start + i]),
    regenwahrscheinlichkeit: w.hourly.precipitation_probability[start + i] ?? 0,
    wetter: describeCode(w.hourly.weather_code[start + i]),
  }));
  // Frost in der kommenden Nacht (18 Uhr bis 9 Uhr morgens)
  const nightIdx = w.hourly.time.map((t, i) => ({ t, i })).filter(({ t }) => {
    const h = Number(t.slice(11, 13));
    return t > w.current.time && (h >= 18 || h <= 9);
  }).slice(0, 16);
  const frost = nightIdx.some(({ i }) => w.hourly.temperature_2m[i] <= 0.5);
  return {
    jetzt: {
      temperatur: Math.round(w.current.temperature_2m * 10) / 10,
      gefuehlt: Math.round(w.current.apparent_temperature),
      wetter: describeCode(w.current.weather_code),
      niederschlag_mm: w.current.precipitation,
      wind_kmh: Math.round(w.current.wind_speed_10m),
      boeen_kmh: Math.round(w.current.wind_gusts_10m),
    },
    naechste_stunden: hours,
    tage: w.daily.time.map((d, i) => ({
      datum: d,
      min: Math.round(w.daily.temperature_2m_min[i]),
      max: Math.round(w.daily.temperature_2m_max[i]),
      regenwahrscheinlichkeit: w.daily.precipitation_probability_max[i] ?? 0,
      niederschlag_mm: w.daily.precipitation_sum[i],
      wetter: describeCode(w.daily.weather_code[i]),
      sonnenaufgang: w.daily.sunrise[i].slice(11, 16),
      sonnenuntergang: w.daily.sunset[i].slice(11, 16),
    })),
    frost_naechste_nacht: frost,
    quelle: "Open-Meteo (u. a. Deutscher Wetterdienst)",
  };
}

/** Eine Zeile fürs Tagesbriefing, z. B. „Heute 3–8 °C, Regenschauer (Regen 80 %), jetzt 4 °C“. */
export function briefLine(w: Weather): string {
  const t = w.tage[0];
  const rain = t.regenwahrscheinlichkeit >= 30 ? `, Regen ${t.regenwahrscheinlichkeit} %` : "";
  const wet = w.naechste_stunden.find((h) => h.regenwahrscheinlichkeit >= 60);
  const when = wet ? ` ab ${wet.zeit} Uhr` : "";
  return `Wetter: ${t.min}–${t.max} °C, ${t.wetter}${rain}${rain ? when : ""}, jetzt ${Math.round(w.jetzt.temperatur)} °C${w.frost_naechste_nacht ? " · Frost in der Nacht" : ""}`;
}
