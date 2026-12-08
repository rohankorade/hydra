/**
 * Hydra Full Client-Side SPA Router & RFC 9562 UUIDv7 Generator.
 *
 * Canonical User-Facing Routes:
 * - `/new`                       -> Fresh conversation (supports ?provider=&model=&thinking=)
 * - `/c/:chatUid`                -> Active 36-char UUIDv7 conversation thread
 * - `/models`                    -> Clean Models & Thinking Levels directory
 * - `/credits`                   -> Shared Account Credits & Usage overview
 * - `/key-management`            -> Simple, clean 3-Provider API Key Management page
 * - `/logs`                      -> Background diagnostic log viewer (direct URL access)
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let lastClientMs = 0;
let clientSeq = 0;

/**
 * Mints a 36-character RFC 9562 time-ordered UUIDv7 in the browser
 * (e.g., "019b04a2-7e94-7b3c-9d18-4f8a2c6e91b4") so `/new` transitions instantaneously
 * to `/c/<chat_uid>` on message send.
 */
export function mintClientChatUid(nowMs = Date.now()) {
  let ts = Math.max(0, Math.floor(nowMs));
  const randBytes = new Uint8Array(16);
  crypto.getRandomValues(randBytes);

  if (ts === lastClientMs) {
    clientSeq = (clientSeq + 1) & 0x0fff;
    if (clientSeq === 0) {
      ts += 1;
      lastClientMs = ts;
    }
  } else if (ts > lastClientMs) {
    lastClientMs = ts;
    clientSeq = ((randBytes[6] << 8) | randBytes[7]) & 0x03ff;
  } else {
    ts = lastClientMs;
    clientSeq = (clientSeq + 1) & 0x0fff;
  }

  const hi = Math.floor(ts / 0x100000000);
  const lo = ts >>> 0;
  randBytes[0] = (hi >>> 8) & 0xff;
  randBytes[1] = hi & 0xff;
  randBytes[2] = (lo >>> 24) & 0xff;
  randBytes[3] = (lo >>> 16) & 0xff;
  randBytes[4] = (lo >>> 8) & 0xff;
  randBytes[5] = lo & 0xff;

  randBytes[6] = 0x70 | ((clientSeq >>> 8) & 0x0f);
  randBytes[7] = clientSeq & 0xff;
  randBytes[8] = (randBytes[8] & 0x3f) | 0x80;

  let hex = "";
  for (let i = 0; i < 16; i++) {
    hex += randBytes[i].toString(16).padStart(2, "0");
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function isValidUuid(str) {
  return typeof str === "string" && UUID_RE.test(str.trim());
}

function safeDecode(seg) {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

export function parseHydraRoute(loc = window.location) {
  let rawPath = typeof loc.pathname === "string" ? loc.pathname : "/";
  const rawSearch = typeof loc.search === "string" ? loc.search : "";
  const rawHash = typeof loc.hash === "string" ? loc.hash : "";

  let needsReplace = false;

  if ((rawPath === "/" || rawPath === "") && rawHash.startsWith("#/")) {
    rawPath = rawHash.slice(1).split("?")[0];
    needsReplace = true;
  }

  const cleanPath = rawPath.replace(/\/+$/, "") || "/";
  if (rawPath !== cleanPath && rawPath !== "/") {
    needsReplace = true;
  }

  const segments = cleanPath
    .split("/")
    .filter(Boolean)
    .map((s) => safeDecode(s).trim());
  const seg0 = (segments[0] || "").toLowerCase();
  const seg1 = segments[1] || "";

  const params = new URLSearchParams(rawSearch);
  const query = Object.fromEntries(params.entries());

  if (segments.length === 0 || seg0 === "new") {
    if (segments.length === 0) needsReplace = true;
    return {
      view: "chat",
      isNew: true,
      chatUid: null,
      canonicalPath: "/new",
      query,
      needsReplace
    };
  }

  if (seg0 === "c" || seg0 === "chat" || seg0 === "chats") {
    if (seg0 !== "c") needsReplace = true;
    const candidateUid = seg1.toLowerCase();
    if (!isValidUuid(candidateUid)) {
      return {
        view: "chat",
        isNew: true,
        chatUid: null,
        canonicalPath: "/new",
        query,
        needsReplace: true
      };
    }
    if (segments.length > 2) needsReplace = true;
    return {
      view: "chat",
      isNew: false,
      chatUid: candidateUid,
      canonicalPath: `/c/${candidateUid}`,
      query,
      needsReplace
    };
  }

  if (seg0 === "models" || seg0 === "catalog") {
    if (seg0 !== "models") needsReplace = true;
    return {
      view: "models",
      canonicalPath: "/models",
      query,
      needsReplace
    };
  }

  if (seg0 === "credits" || seg0 === "balance" || seg0 === "usage") {
    if (seg0 !== "credits") needsReplace = true;
    return {
      view: "credits",
      canonicalPath: "/credits",
      query,
      needsReplace
    };
  }

  if (
    seg0 === "key-management" ||
    seg0 === "keys" ||
    seg0 === "settings" ||
    seg0 === "config"
  ) {
    if (seg0 !== "key-management") needsReplace = true;
    return {
      view: "key-management",
      canonicalPath: "/key-management",
      query,
      needsReplace
    };
  }

  if (seg0 === "logs" || seg0 === "debug") {
    if (seg0 !== "logs") needsReplace = true;
    return {
      view: "logs",
      canonicalPath: "/logs",
      query,
      needsReplace
    };
  }

  return {
    view: "chat",
    isNew: true,
    chatUid: null,
    canonicalPath: "/new",
    query: {},
    needsReplace: true
  };
}

export function buildDocumentTitle(route, activeChatTitle = null) {
  if (route.view === "chat") {
    if (route.isNew) return "New Chat — Hydra";
    const t = activeChatTitle ? activeChatTitle.slice(0, 56) : "Conversation";
    return `${t} — Hydra`;
  }
  if (route.view === "models") return "Models — Hydra";
  if (route.view === "credits") return "Credits — Hydra";
  if (route.view === "key-management") return "Key Management — Hydra";
  if (route.view === "logs") return "Activity Logs — Hydra";
  return "Hydra";
}

export function createSpaRouter({ onRoute }) {
  function navigate(targetUrl, { replace = false, silent = false } = {}) {
    const urlObj = new URL(targetUrl, window.location.origin);
    const nextRel = `${urlObj.pathname}${urlObj.search}`;
    const currRel = `${window.location.pathname}${window.location.search}`;

    if (nextRel !== currRel || window.location.hash) {
      if (replace) {
        window.history.replaceState({ url: nextRel }, "", nextRel);
      } else {
        window.history.pushState({ url: nextRel }, "", nextRel);
      }
    }

    const parsed = parseHydraRoute(window.location);
    if (parsed.needsReplace) {
      const qs = new URLSearchParams(parsed.query).toString();
      const normalizedRel = qs ? `${parsed.canonicalPath}?${qs}` : parsed.canonicalPath;
      if (normalizedRel !== `${window.location.pathname}${window.location.search}`) {
        window.history.replaceState({ url: normalizedRel }, "", normalizedRel);
      }
    }

    if (!silent) {
      onRoute(parsed, { isPopState: false });
    }
    return parsed;
  }

  document.addEventListener("click", (e) => {
    if (e.defaultPrevented) return;
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;

    const anchor = e.target.closest("a[href]");
    if (!anchor) return;
    if (anchor.hasAttribute("download") || anchor.getAttribute("target") === "_blank") return;

    const rawHref = anchor.getAttribute("href") || "";
    if (
      !rawHref.startsWith("/") ||
      rawHref.startsWith("//") ||
      rawHref.startsWith("/api/") ||
      rawHref.startsWith("/v1/")
    ) {
      return;
    }

    e.preventDefault();
    navigate(rawHref, { replace: false });
  });

  window.addEventListener("popstate", () => {
    const parsed = parseHydraRoute(window.location);
    onRoute(parsed, { isPopState: true });
  });

  function start() {
    const parsed = parseHydraRoute(window.location);
    if (parsed.needsReplace) {
      const qs = new URLSearchParams(parsed.query).toString();
      const normalizedRel = qs ? `${parsed.canonicalPath}?${qs}` : parsed.canonicalPath;
      window.history.replaceState({ url: normalizedRel }, "", normalizedRel);
    }
    onRoute(parsed, { isPopState: false, isInitial: true });
  }

  return {
    navigate,
    start,
    currentRoute: () => parseHydraRoute(window.location)
  };
}
