export type StoreProfile = {
  readonly configured: boolean;
  readonly business: {
    readonly name: string | null;
    readonly phone: string | null;
    readonly email: string | null;
  };
  readonly collection: {
    readonly offered: boolean;
    readonly address: {
      readonly lines: readonly string[];
      readonly townCity: string;
      readonly postcode: string;
    } | null;
    readonly instructions: string | null;
  };
  readonly delivery: {
    readonly offered: boolean;
    readonly areaDescription: string | null;
  };
  readonly openingHours: {
    readonly timezone: string | null;
    readonly weekly: readonly {
      readonly day: string;
      readonly periods: readonly { readonly opens: string; readonly closes: string }[];
    }[];
    readonly closures: readonly { readonly date: string; readonly note: string | null }[];
  };
};

export interface StoreProfileSource {
  current(): StoreProfile;
}

function freezeUnconfigured(): StoreProfile {
  return Object.freeze({
    configured: false,
    business: Object.freeze({ name: null, phone: null, email: null }),
    collection: Object.freeze({ offered: false, address: null, instructions: null }),
    delivery: Object.freeze({ offered: false, areaDescription: null }),
    openingHours: Object.freeze({ timezone: null, weekly: Object.freeze([]), closures: Object.freeze([]) }),
  });
}

export const UNCONFIGURED_STORE_PROFILE: StoreProfile = freezeUnconfigured();

function invalid(): never {
  throw new Error("Invalid store profile");
}

function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return invalid();
  const candidate = value as Record<string, unknown>;
  const actual = Object.keys(candidate);
  if (actual.length !== keys.length || actual.some((key) => !keys.includes(key)
    || key === "__proto__" || key === "constructor" || key === "prototype")) return invalid();
  return candidate;
}

function string(value: unknown, min: number, max: number): string {
  if (typeof value !== "string" || value.length < min || value.length > max || value.trim() !== value
    || /[\u0000-\u001f\u007f-\u009f<>]/.test(value)) return invalid();
  return value;
}

function nullableString(value: unknown, min: number, max: number): string | null {
  return value === null ? null : string(value, min, max);
}

function boolean(value: unknown): boolean {
  if (typeof value !== "boolean") return invalid();
  return value;
}

function parseConfigured(value: unknown): StoreProfile {
  const root = object(value, ["business", "collection", "delivery", "openingHours"]);

  const businessRaw = object(root["business"], ["name", "phone", "email"]);
  const name = string(businessRaw["name"], 1, 100);
  const phone = string(businessRaw["phone"], 7, 20);
  if (!/^\+?[0-9 ()-]{7,20}$/.test(phone) || (phone.match(/[0-9]/g)?.length ?? 0) < 7) return invalid();
  const email = nullableString(businessRaw["email"], 3, 254);
  if (email !== null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return invalid();

  const collectionRaw = object(root["collection"], ["offered", "address", "instructions"]);
  const collectionOffered = boolean(collectionRaw["offered"]);
  let address: StoreProfile["collection"]["address"];
  if (collectionRaw["address"] === null) {
    if (collectionOffered) return invalid();
    address = null;
  } else {
    const addressRaw = object(collectionRaw["address"], ["lines", "townCity", "postcode"]);
    const linesRaw = addressRaw["lines"];
    if (!Array.isArray(linesRaw) || linesRaw.length < 1 || linesRaw.length > 3) return invalid();
    const lines = linesRaw.map((line) => string(line, 1, 100));
    const townCity = string(addressRaw["townCity"], 1, 60);
    const postcode = string(addressRaw["postcode"], 2, 10);
    if (!/^[A-Za-z0-9 ]{2,10}$/.test(postcode)) return invalid();
    address = Object.freeze({ lines: Object.freeze(lines), townCity, postcode });
  }
  const instructions = nullableString(collectionRaw["instructions"], 1, 200);

  const deliveryRaw = object(root["delivery"], ["offered", "areaDescription"]);
  const deliveryOffered = boolean(deliveryRaw["offered"]);
  const areaDescription = nullableString(deliveryRaw["areaDescription"], 1, 200);

  const hoursRaw = object(root["openingHours"], ["timezone", "weekly", "closures"]);
  const timezone = nullableString(hoursRaw["timezone"], 1, 100);
  if (timezone !== null) {
    try {
      new Intl.DateTimeFormat("en", { timeZone: timezone });
    } catch {
      return invalid();
    }
  }
  const weekRaw = hoursRaw["weekly"];
  if (!Array.isArray(weekRaw) || weekRaw.length > 7) return invalid();
  const days = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
  let lastDay = -1;
  const weekly = weekRaw.map((entry) => {
    const weeklyRaw = object(entry, ["day", "periods"]);
    const day = string(weeklyRaw["day"], 1, 9);
    const dayIndex = days.indexOf(day);
    if (dayIndex <= lastDay) return invalid();
    lastDay = dayIndex;
    const periodsRaw = weeklyRaw["periods"];
    if (!Array.isArray(periodsRaw) || periodsRaw.length < 1 || periodsRaw.length > 3) return invalid();
    let previousClose = -1;
    const periods = periodsRaw.map((period) => {
      const periodRaw = object(period, ["opens", "closes"]);
      const opens = string(periodRaw["opens"], 5, 5);
      const closes = string(periodRaw["closes"], 5, 5);
      const timeValue = (time: string): number => {
        if (!/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(time)) return invalid();
        return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
      };
      const opening = timeValue(opens);
      const closing = timeValue(closes);
      if (closing <= opening || opening < previousClose) return invalid();
      previousClose = closing;
      return Object.freeze({ opens, closes });
    });
    return Object.freeze({ day, periods: Object.freeze(periods) });
  });

  const closuresRaw = hoursRaw["closures"];
  if (!Array.isArray(closuresRaw) || closuresRaw.length > 60) return invalid();
  let previousDate = "";
  const closures = closuresRaw.map((entry) => {
    const closureRaw = object(entry, ["date", "note"]);
    const date = string(closureRaw["date"], 10, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return invalid();
    const year = Number(date.slice(0, 4));
    const month = Number(date.slice(5, 7));
    const day = Number(date.slice(8, 10));
    const parsedDate = new Date(Date.UTC(year, month - 1, day));
    if (parsedDate.getUTCFullYear() !== year || parsedDate.getUTCMonth() !== month - 1
      || parsedDate.getUTCDate() !== day || date <= previousDate) return invalid();
    previousDate = date;
    const note = nullableString(closureRaw["note"], 1, 100);
    return Object.freeze({ date, note });
  });

  return Object.freeze({
    configured: true,
    business: Object.freeze({ name, phone, email }),
    collection: Object.freeze({ offered: collectionOffered, address, instructions }),
    delivery: Object.freeze({ offered: deliveryOffered, areaDescription }),
    openingHours: Object.freeze({ timezone, weekly: Object.freeze(weekly), closures: Object.freeze(closures) }),
  });
}

export function parseStoreProfile(raw: string | undefined): StoreProfile {
  if (raw === undefined) return UNCONFIGURED_STORE_PROFILE;
  if (new TextEncoder().encode(raw).byteLength > 4096) return invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return invalid();
  }
  return parseConfigured(parsed);
}

export function environmentStoreProfileSource(profile: StoreProfile): StoreProfileSource {
  return { current: () => profile };
}
