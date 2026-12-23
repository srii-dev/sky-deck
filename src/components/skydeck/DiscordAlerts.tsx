import { useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import type { DiscordApi } from "@/hooks/use-discord-alerts";
import type { SendResult } from "@/lib/discord-alerts";

/* Settings, Discord (Phase 24u): connect, switch, test and remove the visitor's own webhook. */

function resultText(r: SendResult | "invalid"): string {
  if (r === "sent") return "Sent. Look in your Discord channel.";
  if (r === "invalid")
    return "This is not a Discord webhook address. It starts with https://discord.com/api/webhooks/.";
  if (r === "gone") return "Discord does not know this webhook. It may have been deleted.";
  if (r === "failed") return "Discord could not be reached, or did not take the message.";
  return "Discord asks to wait a moment. Try again in a minute.";
}

export function DiscordAlerts({ discord }: { discord: DiscordApi }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SendResult | "invalid" | null>(null);

  const run = async (job: () => Promise<SendResult | "invalid">) => {
    setBusy(true);
    setResult(null);
    const r = await job();
    setBusy(false);
    setResult(r);
    return r;
  };
  const connect = async (e: FormEvent) => {
    e.preventDefault();
    if ((await run(() => discord.connect(text))) === "sent") setText("");
  };

  return (
    <>
      {discord.hint === null ? (
        <form onSubmit={(e) => void connect(e)} className="space-y-2">
          <label className="block space-y-1 text-sm">
            <span>Discord webhook address</span>
            {/* No spelling check: some browsers send the text away for it. */}
            <Input
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="https://discord.com/api/webhooks/..."
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              className="h-10"
            />
          </label>
          <Button
            type="submit"
            variant="secondary"
            className="h-10 w-full"
            disabled={busy || !text.trim()}
          >
            Connect and send a test
          </Button>
        </form>
      ) : (
        <>
          <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 text-sm">
            <span>
              Send alerts to Discord
              <span className="block text-[11px] text-muted-foreground">
                Webhook with the number ending in {discord.hint}
              </span>
            </span>
            <Switch checked={discord.on} onCheckedChange={discord.setOn} />
          </label>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="secondary"
              className="h-10 flex-1"
              disabled={busy}
              onClick={() => void run(discord.test)}
            >
              Send a test
            </Button>
            <Button
              type="button"
              variant="secondary"
              className="h-10 flex-1"
              onClick={() => {
                setResult(null);
                discord.remove();
              }}
            >
              Remove webhook
            </Button>
          </div>
        </>
      )}
      <p role="status" className="text-xs">
        {busy ? "Sending…" : result && resultText(result)}
      </p>
      <p className="text-xs text-muted-foreground">
        Copies the messages about watched items, tracked flights and alert rules to a channel of
        yours, only while the map is open and showing: a hidden tab gets no aircraft data. In
        Discord: channel settings, Integrations, Webhooks. The address works like a password, so do
        not share it. It stays in this browser and messages go straight to Discord, not through our
        server.
      </p>
    </>
  );
}
