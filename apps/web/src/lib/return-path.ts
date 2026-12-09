/** Where the integrations page sends people back to after they connect something (kept across OAuth round trips). */
export const RETURN_KEY = "kiln:integrations-return";

/** The path when it is a same-site path such as `/create`, else null (no `//host` or `/\host` open redirects). */
export function safeReturnPath(value: string | null | undefined): string | null {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return null;
  return value;
}

/** A label for the back link: the create wizard gets its own words. */
export function returnLabel(path: string): string {
  return path === "/create" || path.startsWith("/create?") ? "Back to factory setup" : "Back";
}
