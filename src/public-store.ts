import type { ServerResponse } from "node:http";
import { routeKey } from "./http.ts";
import type { Routes } from "./http.ts";
import type { StoreProfileSource } from "./store-profile.ts";

export interface PublicStoreDatabase {
  queryRows(text: string, values?: readonly unknown[]): Promise<unknown[]>;
}

type OrderingState = "enabled" | "disabled" | "unknown";

function sendJson(res: ServerResponse, body: unknown): void {
  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

async function orderingState(database: PublicStoreDatabase): Promise<OrderingState> {
  try {
    const rows = await database.queryRows("SELECT ordering_enabled FROM ordering_status");
    if (rows.length !== 1 || typeof rows[0] !== "object" || rows[0] === null || Array.isArray(rows[0])) return "unknown";
    const enabled = (rows[0] as Record<string, unknown>)["ordering_enabled"];
    if (typeof enabled !== "boolean") return "unknown";
    return enabled ? "enabled" : "disabled";
  } catch {
    return "unknown";
  }
}

function copyProfile(profile: ReturnType<StoreProfileSource["current"]>) {
  return {
    configured: profile.configured,
    business: {
      name: profile.business.name,
      phone: profile.business.phone,
      email: profile.business.email,
    },
    collection: {
      offered: profile.collection.offered,
      address: profile.collection.address === null ? null : {
        lines: profile.collection.address.lines.map(line => line),
        townCity: profile.collection.address.townCity,
        postcode: profile.collection.address.postcode,
      },
      instructions: profile.collection.instructions,
    },
    delivery: {
      offered: profile.delivery.offered,
      areaDescription: profile.delivery.areaDescription,
    },
    openingHours: {
      timezone: profile.openingHours.timezone,
      weekly: profile.openingHours.weekly.map(day => ({
        day: day.day,
        periods: day.periods.map(period => ({ opens: period.opens, closes: period.closes })),
      })),
      closures: profile.openingHours.closures.map(closure => ({ date: closure.date, note: closure.note })),
    },
  };
}

export function createPublicStoreRoutes(database: PublicStoreDatabase, source: StoreProfileSource): Routes {
  const routes: Routes = new Map();
  routes.set(routeKey("GET", "/api/store"), async (_req, res) => {
    const profile = copyProfile(source.current());
    const state = await orderingState(database);
    sendJson(res, { ...profile, ordering: { state, enabled: state === "enabled" } });
  });
  return routes;
}
