"use client";

import { useEffect } from "react";

import { startCallWidget } from "@/lib/mcCallWidget";
import { createClient } from "@/lib/supabase/client";

/** Mounts the shared voice-call widget for signed-in members. The /api/mc route reads the session cookie. */
export function CallWidgetMount() {
  useEffect(() => {
    const supabase = createClient();
    startCallWidget(async () => {
      const { data } = await supabase.auth.getSession();
      return data.session ? {} : null;
    });
  }, []);
  return null;
}
