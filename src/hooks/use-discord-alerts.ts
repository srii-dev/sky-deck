import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import {
  alertMessage,
  createDiscordQueue,
  loadDiscord,
  NO_DISCORD,
  parseWebhook,
  sendToDiscord,
  storeDiscord,
  testMessage,
  webhookHint,
  type DiscordPrefs,
  type PageAlert,
  type SendResult,
} from "@/lib/discord-alerts";

/*
 * Sends the page's alert messages to the visitor's own Discord channel too (Phase 24u). The alert hooks call `notify`
 * where they show a message, so the message choices, the alerts switch and quiet hours apply here as well.
 */

/** Gets a copy of every alert message the page shows. */
export type NotifyAlert = (alert: PageAlert) => void;

export interface DiscordApi {
  /** Digits that tell this webhook from another, or null when none is set up. The address itself is not handed out. */
  hint: string | null;
  on: boolean;
  setOn: (on: boolean) => void;
  /** Sends a test to the pasted address and keeps it only when Discord took it. */
  connect: (text: string) => Promise<SendResult | "invalid">;
  test: () => Promise<SendResult>;
  remove: () => void;
}

export function useDiscordAlerts(): { discord: DiscordApi; notify: NotifyAlert } {
  const [prefs, setPrefs] = useState<DiscordPrefs>(NO_DISCORD);
  // Read after the first render so the server and first paint match.
  useEffect(() => setPrefs(loadDiscord()), []);
  const save = useCallback((next: DiscordPrefs) => {
    setPrefs(next);
    storeDiscord(next);
  }, []);

  const { on, url } = prefs;
  const queue = useRef<ReturnType<typeof createDiscordQueue> | null>(null);
  useEffect(() => {
    if (!on || !url) return;
    let told = false;
    const q = createDiscordQueue({
      send: (alerts, skipped) =>
        sendToDiscord(url, alertMessage(alerts, skipped, window.location.origin)),
      onGone: () => {
        save(NO_DISCORD);
        toast.error("Discord alerts are off", {
          description: "The webhook no longer exists. Set up a new one in Settings.",
          duration: 15_000,
        });
      },
      onFailed: () => {
        if (told) return;
        told = true;
        toast.error("An alert could not be sent to Discord", {
          description: "Settings, Discord has a button to send a test.",
        });
      },
    });
    queue.current = q;
    return () => {
      q.stop();
      queue.current = null;
    };
  }, [on, url, save]);

  const notify = useCallback<NotifyAlert>((alert) => queue.current?.push(alert), []);

  return {
    notify,
    discord: {
      hint: url ? webhookHint(url) : null,
      on,
      setOn: (v) => save({ url, on: v && url !== null }),
      connect: async (text) => {
        const next = parseWebhook(text);
        if (!next) return "invalid";
        const result = await sendToDiscord(next, testMessage());
        if (result === "sent") save({ on: true, url: next });
        return result;
      },
      test: async () => (url ? sendToDiscord(url, testMessage()) : "failed"),
      remove: () => save(NO_DISCORD),
    },
  };
}
