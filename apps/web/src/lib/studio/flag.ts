/** NEXT_PUBLIC_KILN_STUDIO_FAKE=1 runs /studio on the in-memory FakeStudioClient (development only). */
export function studioFakeEnabled(): boolean {
  return process.env.NEXT_PUBLIC_KILN_STUDIO_FAKE === "1";
}

/**
 * KILN_STUDIO_CONTEXT=1 makes the Context page (docs/specs/studio-context.md) the Studio page of an
 * App. Read on the server and passed down: without it the current page is what everyone gets.
 */
export function studioContextEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.KILN_STUDIO_CONTEXT === "1";
}

/**
 * Whether to show Studio: the API's /me says the server runs it (KILN_STUDIO=1 and a sandbox
 * backend), or the development fake is on. An older API that does not say counts as off.
 */
export function studioShown(me: { features?: { studio?: boolean } } | undefined, fake = studioFakeEnabled()): boolean {
  return fake || me?.features?.studio === true;
}
