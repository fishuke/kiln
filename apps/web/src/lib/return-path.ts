/** Where the integrations page sends people back to after they connect something (kept across OAuth round trips). */
export const RETURN_KEY = "kiln:integrations-return";

/** How long a saved return path is offered: long enough for an OAuth round trip, not for later visits. */
export const RETURN_TTL_MS = 60 * 60 * 1000;

const ORIGIN = "http://kiln.invalid";

/**
 * The path when it is a plain same-site path such as `/create`, else null. The value is parsed against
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
  return path;
}

/** A label for the back link: the create wizard gets its own words. */
export function returnLabel(path: string): string {
  return path === "/create" || path.startsWith("/create?") ? "Back to factory setup" : "Back";
}

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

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
    const v = JSON.parse(storage.getItem(RETURN_KEY) ?? "null") as { path?: unknown; at?: unknown } | null;
    const path = typeof v?.path === "string" ? safeReturnPath(v.path) : null;
    if (path && typeof v?.at === "number" && now - v.at <= RETURN_TTL_MS) return path;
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
