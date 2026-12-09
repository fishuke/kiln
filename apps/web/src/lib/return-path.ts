import { z } from "zod";

/** Where the integrations page sends people back to after they connect something (kept across OAuth round trips). */
export const RETURN_KEY = "kiln:integrations-return";

/** How long a saved return path is offered: long enough for an OAuth round trip, not for later visits. */
export const RETURN_TTL_MS = 60 * 60 * 1000;

const ORIGIN = "http://kiln.invalid";

/**
 * The path when it is the factory wizard (`/create`, optionally with a query), else null. Only the
 * wizard sends people here with a return path, so nothing else (such as `/logout`) is offered. The value is parsed against
 * a fixed origin and must come back unchanged: so `//host`, `/\host`, `/\t/host`, dot segments such as
 * `/.//host` or `/%2e//host`, and any encoding a browser would normalise are all refused. Control
 * characters, backslashes and their percent-encodings are refused outright as well.
 */
export function safeReturnPath(value: string | null | undefined): string | null {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(value) || /%(?:[01][0-9a-f]|7f|5c|2e)/i.test(value)) return null;
  if (value.split(/[?#]/, 1)[0]!.split("/").some((seg) => seg === "." || seg === "..")) return null;
  let url: URL;
  try {
    url = new URL(value, ORIGIN);
  } catch {
    return null;
  }
  const path = `${url.pathname}${url.search}${url.hash}`;
  if (url.origin !== ORIGIN || path !== value || path.startsWith("//")) return null;
  return /^\/create(?:[?#]|$)/.test(path) ? path : null;
}

/** A label for the back link: the create wizard gets its own words. */
export function returnLabel(path: string): string {
  return path === "/create" || path.startsWith("/create?") ? "Back to factory setup" : "Back";
}

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const Stored = z.object({ path: z.string(), at: z.number() });

export function saveReturnPath(storage: Store, path: string, now: number): void {
  try {
    storage.setItem(RETURN_KEY, JSON.stringify({ path, at: now }));
  } catch {
    // Not kept: the back link only shows while the query has it.
  }
}

/** The saved return path while it is fresh and still safe, else null (and the entry is removed). */
export function loadReturnPath(storage: Store, now: number): string | null {
  try {
    const v = Stored.safeParse(JSON.parse(storage.getItem(RETURN_KEY) ?? "null"));
    const path = v.success ? safeReturnPath(v.data.path) : null;
    if (v.success && path && now - v.data.at <= RETURN_TTL_MS) return path;
  } catch {
    // Fall through and drop it.
  }
  clearReturnPath(storage);
  return null;
}

export function clearReturnPath(storage: Store): void {
  try {
    storage.removeItem(RETURN_KEY);
  } catch {
    // Nothing to do.
  }
}

/**
 * The return path for this visit to the integrations page: `?return=` (saved for the OAuth round trip),
 * else the saved one only when this is that round trip coming back (`?provider=`). Any other visit
 * drops it, so a later, unrelated connect does not jump to the wizard.
 */
export function returnForVisit(params: Pick<URLSearchParams, "get">, storage: Store, now: number): string | null {
  const fromQuery = safeReturnPath(params.get("return"));
  if (fromQuery) {
    saveReturnPath(storage, fromQuery, now);
    return fromQuery;
  }
  if (params.get("provider")) return loadReturnPath(storage, now);
  clearReturnPath(storage);
  return null;
}
