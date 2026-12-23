import { useState } from "react";
import { Image as ImageIcon, Link2, Loader2, Share2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { downloadBlob } from "@/lib/download";
import { canShareImage } from "@/lib/map-image";

interface Props {
  className?: string;
  /** The address that reopens the current view. */
  getShareUrl: () => string;
  /** A picture of the map as it is now. Rejects with a message for the visitor. */
  makeImage: () => Promise<File>;
}

/** Empty file for asking the browser, before there is a picture, whether it can share one. */
const probe = () => new File([], "map.png", { type: "image/png" });

/** Share this view: its link, or a picture of the map to save or hand to another app (Phase 24e). */
export function ShareMenu({ className, getShareUrl, makeImage }: Props) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [canShare, setCanShare] = useState(false);

  const copyLink = async () => {
    const url = getShareUrl();
    setOpen(false);
    try {
      await navigator.clipboard.writeText(url);
      toast("Link copied");
    } catch {
      // Clipboard blocked (insecure page or permissions): show the link so it can be copied by hand.
      toast(url, { duration: 15_000 });
    }
  };

  const withImage = async (deliver: (file: File) => void | Promise<void>) => {
    setBusy(true);
    try {
      await deliver(await makeImage());
      setOpen(false);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "This browser could not make the picture.");
    } finally {
      setBusy(false);
    }
  };

  const save = (file: File) => {
    toast(downloadBlob(file.name, file) ? "Picture saved" : "Download is not available here");
  };

  const share = async (file: File) => {
    try {
      await navigator.share({ files: [file], text: getShareUrl() });
    } catch (e) {
      const name = e instanceof Error ? e.name : "";
      // Closing the share sheet is not a failure.
      if (name === "AbortError") return;
      if (name !== "NotAllowedError")
        throw new Error("Sharing did not work. Save the picture instead.");
      // Making the picture took longer than the browser lets a tap count for: ask for one more.
      toast("The picture is ready", {
        action: { label: "Share", onClick: () => void share(file).catch(() => save(file)) },
        duration: 15_000,
      });
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        if (o) setCanShare(canShareImage(probe()));
        setOpen(o);
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="panel"
          size="icon"
          className={className}
          aria-label="Share this view"
          title="Share this view: link or picture"
        >
          <Share2 />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        aria-label="Share this view"
        align="start"
        side="right"
        className="glass-panel w-64 space-y-2 max-md:bg-card! max-md:backdrop-blur-none"
      >
        <Button
          variant="secondary"
          className="h-10 w-full justify-start"
          onClick={() => void copyLink()}
        >
          <Link2 /> Copy link
        </Button>
        <Button
          variant="secondary"
          className="h-10 w-full justify-start"
          disabled={busy}
          onClick={() => void withImage(save)}
        >
          {busy ? <Loader2 className="animate-spin" /> : <ImageIcon />} Save picture
        </Button>
        {canShare && (
          <Button
            variant="secondary"
            className="h-10 w-full justify-start"
            disabled={busy}
            onClick={() => void withImage(share)}
          >
            <Share2 /> Share picture
          </Button>
        )}
        <p className="text-[11px] text-muted-foreground">
          The picture shows the map without the panels, with the time and the map credits. It is
          made in your browser.
        </p>
      </PopoverContent>
    </Popover>
  );
}
