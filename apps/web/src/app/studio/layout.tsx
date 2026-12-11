import { notFound } from "next/navigation";
import { api, safe } from "@/lib/kiln";
import { studioShown } from "@/lib/studio/flag";

/** Studio pages exist only when the server runs Studio (KILN_STUDIO=1); otherwise they are not found. */
export default async function StudioLayout({ children }: { children: React.ReactNode }) {
  if (!studioShown(await safe(() => api.me(), undefined))) notFound();
  return children;
}
