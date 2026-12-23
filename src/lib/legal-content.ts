/*
 * About, privacy, terms and disclaimer pages (Phase 16e). The text is data so a test can check every page, and so
 * the privacy page stays in step with DATA.md. This is a draft written from what the code does; the owner must read it
 * before the site is made public, and replace the contact with a real one (see CONTACT_NOTE).
 */
import { APP_NAME, REPO_URL } from "@/config/brand";
import { serverFlags } from "./flags";

export interface LegalSection {
  heading: string;
  paragraphs: string[];
}

export interface LegalPage {
  path: "/about" | "/privacy" | "/terms" | "/disclaimer";
  navLabel: string;
  title: string;
  description: string;
  /** ISO date the text was last changed. */
  updated: string;
  sections: LegalSection[];
}

export const CONTACT_URL = REPO_URL + "/issues";
export const CONTACT_NOTE =
  "Questions, corrections and takedown requests: open an issue on the project's GitHub page. Do not put private details in a public issue; say that you want a private reply and a way to give one will be arranged.";

const UPDATED = "2026-11-25";

export const LEGAL_PAGES: readonly LegalPage[] = [
  {
    path: "/about",
    navLabel: "About",
    title: "About " + APP_NAME,
    description:
      APP_NAME + " is a free, non-commercial hobby project that shows live aircraft on a 3D map.",
    updated: UPDATED,
    sections: [
      {
        heading: "What it is",
        paragraphs: [
          APP_NAME +
            " shows aircraft that broadcast their position (ADS-B) on a map, with trails, filters, weather, airspace, alerts and some learning tools. It is a free, non-commercial hobby and learning project made by one student. It is not a company and has no staff or support desk.",
        ],
      },
      {
        heading: "Where the data comes from",
        paragraphs: [
          `Aircraft positions come from community feeds (adsb.lol, with airplanes.live as a fallback), weather from public aviation sources, and map tiles from OpenFreeMap${serverFlags().satellite ? ", Esri" : ""} and AWS. The credits list, reachable from the footer of every page, names each source and its licence.`,
        ],
      },
      {
        heading: "What it is not",
        paragraphs: [
          "It is not an official flight tracker, not endorsed by any airline, airport or authority, and not for navigation or safety. See the disclaimer.",
        ],
      },
      {
        heading: "Contact",
        paragraphs: [CONTACT_NOTE],
      },
    ],
  },
  {
    path: "/privacy",
    navLabel: "Privacy",
    title: "Privacy",
    description: "What " + APP_NAME + " stores, where, for how long, and how to delete it.",
    updated: UPDATED,
    sections: [
      {
        heading: "The short version",
        paragraphs: [
          APP_NAME +
            " works without an account and does not use advertising or tracking cookies. Most of what it remembers stays in your own browser. If you create an account, a small amount of data is stored for it.",
        ],
      },
      {
        heading: "Kept in your browser only",
        paragraphs: [
          "Settings and choices (units, theme, map style, layers, shortcuts), your last map position, saved views, recent searches, your watchlist and recently viewed flights, alert rules, the stage history of flights you track, and your collection of opened aircraft types and registrations are saved in this browser's local storage. They are not sent to us. Settings, then Delete my saved data, removes them, and Download my data gives you a copy of the main ones.",
          "If you connect Discord in Settings, the webhook address you paste is also kept only in this browser and left out of the download, because it works like a password for your channel. While it is on, your browser sends the text of your alert messages, with a link to the aircraft's page, straight to Discord, which handles them under its own terms. Nothing of it passes through our server.",
          "While the page is open it also keeps about the last 30 minutes of aircraft positions it received, in memory, for the replay. That is never written to disk or sent anywhere and disappears when you close or reload the page.",
          "The Look up page uses your location, your phone's motion sensors and its camera only after you ask it to. The exact location, the sensor readings and the camera picture stay on your device and are not saved. Our server gets only the location rounded to about 10 km, to know which aircraft to send.",
        ],
      },
      {
        heading: "If you create an account",
        paragraphs: [
          "An account stores your email address and a password hash (we never see your password), an optional display name, your watchlist (up to 50 items) and your recently viewed flights (up to 15), so they follow you between devices. Accounts and data are provided by Supabase. In the account dialog, Delete my account removes all of it at once.",
          "If you switch on alerts while SkyDeck is closed (Alert rules), your account also stores this browser's push subscription (the address of your browser maker's push service and two keys that let us encrypt alerts only your browser can read) and your alert rules that have an area (for a Planes over my home rule that is the place you chose, rounded to about 100 m), with your quiet hours and time zone if you set them. Our server checks those rules every few minutes. Switching the alerts off removes the browser, and the rules when no browser is left; deleting the account removes everything. The alerts travel through Google, Mozilla or Apple's push service, encrypted, so they see only that something was sent.",
        ],
      },
      {
        heading: "What our server sees",
        paragraphs: [
          "Our server fetches aircraft, weather, airport and route data for you and keeps answers in memory for seconds to hours. Looking up a flight's route sends its flight number to our server. Browser error reports (message, stack, page path) are written to the hosting platform's log. Your network address is used only as a temporary key to limit request rates; the app does not store it. The hosting platform and Supabase keep their own request logs under their own terms.",
        ],
      },
      {
        heading: "What other companies see",
        paragraphs: [
          `Your browser requests map tiles${serverFlags().satellite ? " and imagery" : ""} directly from OpenFreeMap${serverFlags().satellite ? ", Esri" : ""} and AWS, radar from RainViewer, lightning from NOAA while that layer is on${serverFlags().acars ? ", and, only when you open it, ACARS messages from Airframes" : ""}. Those providers can see your network address and the area you are viewing. If you send feedback, it goes to GitHub, where it is public. The status page asks the data providers whether they are answering, from our server, not from your browser. The fonts are served by this site, not by Google.`,
        ],
      },
      {
        heading: "AI descriptions",
        paragraphs: [
          [
            `Some features write short plain-language text with AI, only when you ask${serverFlags().acars ? " or while the ACARS panel is open" : ""}.`,
            serverFlags().acars
              ? "The ACARS panel and the ACARS card send the message text with its flight, registration, label and route."
              : "",
            "The Explain with AI buttons send the airport page's brief with the airport's name and code, or the selected flight's public facts (callsign, airline, registration, type, altitude, speed, track, squawk, route, progress).",
            "They go through our server to Cloudflare Workers AI and, only when Workers AI cannot answer, to Google Gemini.",
          ]
            .filter(Boolean)
            .join(" "),
          "SkyDeck stores none of it: the text and the answers are kept in memory for a few hours and shared between visitors, and only counters (calls per provider and day) are saved. Messages can contain operational details, so do not rely on them being private. AI text is labelled, can be wrong, and is not advice. The providers handle the text under their own terms.",
        ],
      },
      {
        heading: "Contact",
        paragraphs: [CONTACT_NOTE],
      },
    ],
  },
  {
    path: "/terms",
    navLabel: "Terms",
    title: "Terms of use",
    description: "The terms for using " + APP_NAME + ".",
    updated: UPDATED,
    sections: [
      {
        heading: "Using the service",
        paragraphs: [
          "You may use " +
            APP_NAME +
            " for personal, educational and hobby purposes. Please do not overload it with automated requests, try to break or bypass its limits, or use it to harass or track a person.",
        ],
      },
      {
        heading: "Accounts",
        paragraphs: [
          "An account is optional. You can sign in with an email address so your watchlist and recently viewed flights follow you between devices. You are responsible for keeping your sign-in details safe, and you can delete the account and its data at any time in the account dialog (Delete my account). The Privacy page says what is stored.",
        ],
      },
      {
        heading: "AI text",
        paragraphs: [
          "Some descriptions are written by AI. They are for learning only, may be wrong or out of date, and are not advice. Do not rely on them for any decision.",
        ],
      },
      {
        heading: "No promises",
        paragraphs: [
          "The service is free and is provided as it is, with no promise that it is correct, complete, on time or always available, and it can change or stop at any time. To the extent the law allows, the maker is not liable for loss caused by using it. Nothing here limits rights that cannot be limited by law.",
        ],
      },
      {
        heading: "Third-party data",
        paragraphs: [
          "Data and map tiles come from other providers, each with its own terms and licences (see the credits). You must follow those terms too. Aircraft data is shown for information only and is not republished by this site beyond what the page shows you.",
        ],
      },
      {
        heading: "The source code",
        paragraphs: [
          "The project's source code is public on GitHub. Its licence is stated in the repository, and it does not change the terms of the data above.",
        ],
      },
      {
        heading: "Feedback you send",
        paragraphs: [
          "The only content visitors can send is feedback and bug reports, and they go to the project's public GitHub page, where GitHub's own terms apply. Anything you post there is public. Please do not include passwords, personal details or anything you do not want others to read. It is used to fix and improve the app and may be quoted or answered in public. To have your own post removed, edit or delete it on GitHub or ask in the same issue.",
        ],
      },
      {
        heading: "Complaints and takedown process",
        paragraphs: [
          "If you are a rights holder, an operator, an owner or a person shown here and you believe something should be removed or corrected, please say what it is, where you saw it (the page and what was on screen) and why it should change. Do not include more personal information than needed. " +
            CONTACT_NOTE,
          "What happens next: the request is read, and the maker will remove or correct what can be removed or corrected here as soon as practical, usually within a few days, and will say what was done. Data shown on the map comes from other providers; where the right fix is at the source, the answer will say so and point there. This describes a good-faith process by a student hobbyist, not a legal service level, and it is not legal advice.",
        ],
      },
    ],
  },
  {
    path: "/disclaimer",
    navLabel: "Disclaimer",
    title: "Disclaimer",
    description: APP_NAME + " is not for navigation, flight planning or safety decisions.",
    updated: UPDATED,
    sections: [
      {
        heading: "Not for operational or safety use",
        paragraphs: [
          APP_NAME +
            " is for education and hobby use only. Do not use it for navigation, flight planning, air traffic control, search and rescue, or any decision where being wrong could hurt someone.",
        ],
      },
      {
        heading: "Data can be wrong",
        paragraphs: [
          "Positions come from aircraft broadcasts received by volunteers. They can be late, missing, wrong or filtered, and some aircraft do not broadcast at all. Routes can be out of date. Stages, distances, arrival times, glide ranges and nearby-airport suggestions are estimates from a straight line and current speed, without winds or air traffic control. Weather and airspace are shown for context and are not official briefings.",
        ],
      },
      {
        heading: "AI text can be wrong",
        paragraphs: [
          "Descriptions written by AI (the Explain with AI buttons" +
            (serverFlags().acars ? " and the ACARS panel" : "") +
            ") can misread the facts, invent detail or be out of date. They are for education only and are not advice or an official reading of anything.",
        ],
      },
      {
        heading: "No affiliation",
        paragraphs: [
          "Airline, airport and aircraft names are used only to identify what is shown. They belong to their owners, and no endorsement or connection is meant.",
        ],
      },
    ],
  },
];

export function legalPage(path: string): LegalPage | undefined {
  return LEGAL_PAGES.find((p) => p.path === path);
}
