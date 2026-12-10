"use client";

import { useEffect } from "react";
import { clearAllDrafts } from "@/lib/factory-draft";
import { clearReturnPath } from "@/lib/return-path";

/** Sign-out lands on the login page with ?signed_out=1: drop half-filled setups so the next person on this browser does not see them. */
export function ClearBrowserDrafts() {
  useEffect(() => {
    clearAllDrafts(localStorage);
    clearReturnPath(sessionStorage);
  }, []);
  return null;
}
