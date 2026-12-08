import {
  mintClientChatUid,
  buildDocumentTitle,
  createSpaRouter
} from "./router.js";
import { readSseResponseStream, subscribeRealtimeBus } from "./sseClient.js";
import { escapeHtml, renderMarkdown, patchStreamingMarkdown } from "./markdown.js";

const PREFS_STORAGE_KEY = "hydra_provider_prefs_v2";
const TEXT_SIZE_STORAGE_KEY = "hydra_text_size_px";
const UPDATE_DRAFT_RESTORE_KEY = "hydra_update_draft_restore";
const DEFAULT_TEXT_SIZE_PX = 14;
const MIN_TEXT_SIZE_PX = 10;
const MAX_TEXT_SIZE_PX = 24;
const TEXT_SIZE_STEP_PX = 2;

const state = {
  route: { view: "chat", isNew: true, chatUid: null, canonicalPath: "/new", query: {} },
  health: null,
  keysStatus: null,
  catalog: null,
  credits: null,

  activeProvider: "grok",
  providerPrefs: {
    grok: { model: "grok-4.7", thinking: "high", webSearch: false },
    gemini: { model: "gemini-4-carbon", thinking: "high", webSearch: false },
    openai: { model: "gpt-6.2-sol", thinking: "high", webSearch: false }
  },

  conversationsList: [],
  activeConversation: null,
  activeContextMetrics: null,
  showArchivedTurns: false,
  editingFromSeq: null,

  activeStreams: new Map(),
  autoScrollLocked: true,
  retryCountdownTimer: null
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

// Forward uncaught frontend errors silently to background log file
function reportUiError(message, details = {}) {
  fetch("/api/logs/client", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ level: "ERROR", message, details })
  }).catch(() => {});
}
window.addEventListener("error", (e) => {
  reportUiError(`UI Error: ${e.message}`, { filename: e.filename, lineno: e.lineno });
});
window.addEventListener("unhandledrejection", (e) => {
  reportUiError(`UI Unhandled Rejection: ${String(e.reason)}`, {});
});

// ============================================================================
// 1. Slick Toast Notification Engine
// ============================================================================
export function showToast({ title, message = "", type = "info", duration = 3600 } = {}) {
  const viewport = $("#toastViewport");
  if (!viewport) return;

  const icons = {
    success: "✔",
    info: "✦",
    warn: "⚠",
    error: "✖"
  };

  const card = document.createElement("div");
  card.className = `toast-card ${type}`;
  card.innerHTML = `
    <span class="toast-icon">${icons[type] || "✦"}</span>
    <div class="toast-body">
      <div class="toast-title">${escapeHtml(title || "Hydra")}</div>
      ${message ? `<div class="toast-msg">${escapeHtml(message)}</div>` : ""}
    </div>
    <button type="button" class="toast-close" aria-label="Dismiss">&times;</button>
  `;

  let dismissTimer = null;
  let remaining = duration;
  let started = Date.now();

  const removeCard = () => {
    if (card.classList.contains("leaving")) return;
    card.classList.add("leaving");
    setTimeout(() => card.remove(), 190);
  };

  const startTimer = () => {
    if (duration <= 0) return;
    started = Date.now();
    dismissTimer = setTimeout(removeCard, remaining);
  };

  card.addEventListener("mouseenter", () => {
    if (dismissTimer) {
      clearTimeout(dismissTimer);
      remaining = Math.max(800, remaining - (Date.now() - started));
    }
  });
  card.addEventListener("mouseleave", startTimer);
  card.querySelector(".toast-close").addEventListener("click", removeCard);

  viewport.appendChild(card);
  while (viewport.children.length > 4) {
    viewport.firstElementChild.remove();
  }
  startTimer();
}

// ============================================================================
// 2. Formatting Helpers & Preferences
// ============================================================================
function formatContextFriendly(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) {
    const m = num / 1_000_000;
    return `${m >= 1.9 ? "2M" : "1M"} context`;
  }
  if (num >= 1_000) return `${Math.round(num / 1_000)}K context`;
  return `${num} tokens`;
}

function formatCredits(val, decimals = 2) {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return "-- Credits";
  return `${Number(val).toLocaleString(undefined, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  })} Credits`;
}

function formatThinkingFriendly(lvl) {
  const map = {
    auto: "Auto",
    none: "Off",
    off: "Off",
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "Extra High",
    max: "Maximum",
    sonar: "Sonar"
  };
  return map[String(lvl || "").toLowerCase()] || lvl;
}

function loadSavedProviderPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed.activeProvider && ["grok", "gemini", "openai"].includes(parsed.activeProvider)) {
      state.activeProvider = parsed.activeProvider;
    }
    for (const pid of ["grok", "gemini", "openai"]) {
      if (parsed.prefs?.[pid]) {
        state.providerPrefs[pid] = { ...state.providerPrefs[pid], ...parsed.prefs[pid] };
      }
    }
  } catch {
    // ignore
  }
}

function saveProviderPrefs() {
  try {
    localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({
        activeProvider: state.activeProvider,
        prefs: state.providerPrefs
      })
    );
  } catch {
    // ignore
  }
}

// ============================================================================
// 3. Theme Toggle (Dark / Light / System)
// ============================================================================
function updateThemeButtonLabel() {
  const pref = document.documentElement.getAttribute("data-theme-pref") || "dark";
  const resolved = document.documentElement.getAttribute("data-theme") || "dark";
  const labelMap = {
    dark: "☾ Dark",
    light: "☀ Light",
    system: `◐ Auto (${resolved === "light" ? "Light" : "Dark"})`
  };
  $("#themeIconLabel").textContent = labelMap[pref] || "☾ Dark";
}

function cycleTheme() {
  const order = ["dark", "light", "system"];
  const cur = document.documentElement.getAttribute("data-theme-pref") || "dark";
  const next = order[(order.indexOf(cur) + 1) % order.length];
  let resolved = next;
  if (next === "system") {
    resolved = window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  document.documentElement.setAttribute("data-theme-pref", next);
  document.documentElement.setAttribute("data-theme", resolved);
  try {
    localStorage.setItem("hydra_theme_pref", next);
  } catch {
    // ignore
  }
  updateThemeButtonLabel();
  showToast({
    title: `Switched to ${next.charAt(0).toUpperCase() + next.slice(1)} theme`,
    type: "info",
    duration: 1600
  });
}

function getCurrentTextSizePx() {
  const attr = parseInt(document.documentElement.getAttribute("data-text-size") || "", 10);
  if (!Number.isNaN(attr)) {
    return Math.max(MIN_TEXT_SIZE_PX, Math.min(MAX_TEXT_SIZE_PX, Math.round(attr / 2) * 2));
  }
  try {
    const stored = parseInt(localStorage.getItem(TEXT_SIZE_STORAGE_KEY) || "", 10);
    if (!Number.isNaN(stored)) {
      return Math.max(MIN_TEXT_SIZE_PX, Math.min(MAX_TEXT_SIZE_PX, Math.round(stored / 2) * 2));
    }
  } catch {
    // ignore
  }
  return DEFAULT_TEXT_SIZE_PX;
}

function applyTextSizePx(nextPx, { persist = true } = {}) {
  const clamped = Math.max(
    MIN_TEXT_SIZE_PX,
    Math.min(MAX_TEXT_SIZE_PX, Math.round(Number(nextPx) / 2) * 2)
  );
  document.documentElement.style.setProperty("--app-text-size", `${clamped}px`);
  document.documentElement.setAttribute("data-text-size", String(clamped));

  const labelEl = $("#textSizeDisplay");
  if (labelEl) labelEl.textContent = `${clamped}px`;

  const decBtn = $("#btnTextSizeDec");
  if (decBtn) decBtn.disabled = clamped <= MIN_TEXT_SIZE_PX;

  const incBtn = $("#btnTextSizeInc");
  if (incBtn) incBtn.disabled = clamped >= MAX_TEXT_SIZE_PX;

  if (persist) {
    try {
      localStorage.setItem(TEXT_SIZE_STORAGE_KEY, String(clamped));
    } catch {
      // ignore
    }
  }

  autoResizeComposer();
  return clamped;
}

function stepTextSize(deltaPx) {
  const cur = getCurrentTextSizePx();
  const next = Math.max(MIN_TEXT_SIZE_PX, Math.min(MAX_TEXT_SIZE_PX, cur + deltaPx));
  if (next === cur) return;
  applyTextSizePx(next, { persist: true });
}

// ============================================================================
// 4. Key Management (/key-management) & First-Run Welcome Overlay
// ============================================================================
function syncKeysUiAndOverlay() {
  const ks = state.keysStatus;
  if (!ks) return;

  const navTag = $("#navKeyStatusTag");
  if (navTag) {
    navTag.textContent = `${ks.configured_count}/${ks.total_providers}`;
    navTag.className = `mini-chip ${ks.any_configured ? "live" : "offline"}`;
  }

  const vaultBadge = $("#keysVaultSummaryBadge");
  if (vaultBadge) {
    vaultBadge.textContent = ks.any_configured
      ? `${ks.configured_count} of ${ks.total_providers} Connected`
      : "No Keys Connected";
    vaultBadge.className = `mini-chip ${ks.any_configured ? "live" : "offline"}`;
  }

  for (const pid of ["grok", "gemini", "openai"]) {
    const info = ks.providers?.[pid];
    const hasKey = Boolean(info?.has_api_key);

    const badge = $(`#keyStatusBadge-${pid}`);
    if (badge) {
      badge.textContent = hasKey ? `Connected (${info.masked_key})` : "Not Connected";
      badge.className = `mini-chip ${hasKey ? "live" : "offline"}`;
    }

    const clearBtn = $(`#btnClearKey-${pid}`);
    if (clearBtn) {
      clearBtn.classList.toggle("hidden", !hasKey);
    }

    const onboardStat = $(`#onboardStat-${pid}`);
    if (onboardStat) {
      onboardStat.textContent = hasKey ? "Connected" : "Not connected";
    }

    const pip = $(`#pip-${pid}`);
    if (pip && !hasKey) {
      pip.className = "health-pip no_key";
    }
  }

  // Show welcome overlay when zero keys are connected and user isn't on /key-management
  const shouldShowOverlay = !ks.any_configured && state.route.view !== "key-management";
  $("#keysOnboardingOverlay").classList.toggle("hidden", !shouldShowOverlay);
}

async function saveKeysFromManagement({ clearProvider = null } = {}) {
  const grokVal = $("#keyInput-grok").value.trim();
  const geminiVal = $("#keyInput-gemini").value.trim();
  const openaiVal = $("#keyInput-openai").value.trim();

  if (!clearProvider && !grokVal && !geminiVal && !openaiVal) {
    showToast({
      title: "Please enter an API key",
      message: "Paste at least one key for Grok, Gemini, or GPT before clicking Save.",
      type: "warn"
    });
    return;
  }

  const btn = $("#btnSaveApiKeys");
  const prevLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Saving & Connecting...";

  try {
    const resp = await fetch("/api/keys", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(grokVal ? { grok_api_key: grokVal } : {}),
        ...(geminiVal ? { gemini_api_key: geminiVal } : {}),
        ...(openaiVal ? { openai_api_key: openaiVal } : {}),
        ...(clearProvider ? { clear_providers: [clearProvider] } : {})
      })
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data?.error?.message || `Unable to save keys`);
    }

    $("#keyInput-grok").value = "";
    $("#keyInput-gemini").value = "";
    $("#keyInput-openai").value = "";

    state.keysStatus = data.keys_status;
    if (data.catalog) state.catalog = data.catalog;
    if (data.credits) updateCreditsHud(data.credits, 0);

    if (
      state.keysStatus.any_configured &&
      !state.keysStatus.providers?.[state.activeProvider]?.has_api_key
    ) {
      const firstConnected = ["grok", "gemini", "openai"].find(
        (p) => state.keysStatus.providers?.[p]?.has_api_key
      );
      if (firstConnected) {
        state.activeProvider = firstConnected;
        saveProviderPrefs();
      }
    }

    syncKeysUiAndOverlay();
    syncProviderModelControls();
    renderModelsExplorer();
    renderCreditsPage();

    const providerLabels = { grok: "Grok", gemini: "Gemini", openai: "GPT" };
    showToast({
      title: clearProvider ? `${providerLabels[clearProvider]} key removed` : "Keys saved successfully",
      message: state.keysStatus.any_configured
        ? `Models ready • Balance: ${formatCredits(data.credits?.balance_credits, 2)}`
        : "All keys have been removed.",
      type: "success"
    });
  } catch (err) {
    showToast({
      title: "Could not save keys",
      message: err.message,
      type: "error"
    });
  } finally {
    btn.disabled = false;
    btn.textContent = prevLabel;
  }
}

// ============================================================================
// 5. Provider, Model & Thinking-Level Controller
// ============================================================================
function getActiveModelSpec() {
  const pid = state.activeProvider;
  const bucket = state.catalog?.providers?.[pid];
  if (!bucket || !Array.isArray(bucket.models) || bucket.models.length === 0) {
    return null;
  }

  const desiredId = state.providerPrefs[pid]?.model;
  let found = bucket.models.find((m) => m.id === desiredId);
  if (!found || (!found.live_available && bucket.models.some((m) => m.live_available))) {
    found =
      bucket.models.find((m) => m.id === bucket.default_model && m.live_available) ||
      bucket.models.find((m) => m.live_available) ||
      bucket.models[0];
    if (found) {
      state.providerPrefs[pid].model = found.id;
    }
  }
  return found;
}

function syncProviderModelControls() {
  const pid = state.activeProvider;

  $$("[data-provider-btn]").forEach((btn) => {
    const bPid = btn.dataset.providerBtn;
    btn.classList.toggle("active", bPid === pid);

    const pip = $(`#pip-${bPid}`);
    if (pip) {
      const hasKey = state.keysStatus?.providers?.[bPid]?.has_api_key;
      const hStat = state.health?.providers_health?.[bPid]?.status || "healthy";
      pip.className = `health-pip ${!hasKey ? "no_key" : hStat}`;
    }
  });

  const spec = getActiveModelSpec();
  if (!spec) {
    $("#activeModelLabel").textContent = "Select Model";
    return;
  }

  $("#activeModelLabel").textContent = spec.name;

  // Populate clean Thinking Level selector
  const thinkSel = $("#thinkingLevelSelect");
  const options = (spec.thinking_options || []).filter((o) => o.live_available !== false);
  const effectiveOptions =
    options.length > 0 ? options : [{ id: "auto", label: "Auto" }];

  const prefThink = state.providerPrefs[pid]?.thinking;
  const selectedThink = effectiveOptions.some((o) => o.id === prefThink)
    ? prefThink
    : spec.default_thinking || effectiveOptions[0].id;

  thinkSel.innerHTML = "";
  for (const opt of effectiveOptions) {
    const el = document.createElement("option");
    el.value = opt.id;
    el.textContent = formatThinkingFriendly(opt.id);
    if (opt.id === selectedThink) el.selected = true;
    thinkSel.appendChild(el);
  }
  state.providerPrefs[pid].thinking = thinkSel.value || selectedThink;

  // Hide Thinking wrap if model only has "none" (non-thinking fast model)
  const hasThinkingChoices =
    effectiveOptions.length > 1 || (effectiveOptions[0]?.id !== "none");
  $("#thinkingControlWrap").classList.toggle("hidden", !hasThinkingChoices);

  $("#heroModelSummary").textContent = `Ready with ${spec.name}${
    hasThinkingChoices ? ` (${formatThinkingFriendly(state.providerPrefs[pid].thinking)} thinking)` : ""
  } — switch between Grok, Gemini, and GPT anytime.`;

  $("#webSearchChip").classList.toggle("hidden", !spec.supports_web_search);
  $("#chkWebSearch").checked = Boolean(
    spec.supports_web_search && state.providerPrefs[pid].webSearch
  );

  scheduleContextEstimate();
}

// ============================================================================
// 6. Clean Model Picker Modal
// ============================================================================
function openModelModal() {
  $("#modelPickerModal").classList.remove("hidden");
  const input = $("#modelModalSearch");
  input.value = "";
  renderModelModalResults();
  setTimeout(() => input.focus(), 20);
}

function closeModelModal() {
  $("#modelPickerModal").classList.add("hidden");
}

function renderModelModalResults() {
  const listEl = $("#modelModalList");
  if (!state.catalog) {
    listEl.innerHTML = `<div style="padding:16px; color:var(--text-muted)">Loading models...</div>`;
    return;
  }

  const q = $("#modelModalSearch").value.trim().toLowerCase();
  const activeSpec = getActiveModelSpec();

  const liveModels = state.catalog.models.filter((m) => m.live_available);
  const pool = liveModels.length > 0 ? liveModels : state.catalog.models;

  const items = pool.filter((m) => {
    if (!q) return true;
    return (
      m.name.toLowerCase().includes(q) ||
      m.provider_name.toLowerCase().includes(q) ||
      (m.description || "").toLowerCase().includes(q)
    );
  });

  if (items.length === 0) {
    listEl.innerHTML = `<div style="padding:18px; text-align:center; color:var(--text-muted)">No models match your search.</div>`;
    return;
  }

  listEl.innerHTML = items
    .map((m) => {
      const isSelected = activeSpec && activeSpec.id === m.id && m.provider === state.activeProvider;
      const levels = (m.thinking_levels || [])
        .filter((l) => l !== "none")
        .map(formatThinkingFriendly)
        .join(", ");
      return `
        <button type="button" class="command-model-item ${isSelected ? "selected" : ""}" data-pick-provider="${escapeHtml(m.provider)}" data-pick-model="${escapeHtml(m.id)}">
          <div style="display:flex; flex-direction:column; gap:3px; min-width:0">
            <div style="display:flex; align-items:center; gap:8px">
              <span class="provider-pill ${escapeHtml(m.provider)}">${escapeHtml(m.provider_name)}</span>
              <strong>${escapeHtml(m.name)}</strong>
            </div>
            <span class="wire-hint-tag">${levels ? `Thinking levels: ${escapeHtml(levels)}` : "Fast direct responses"}</span>
          </div>
          <span class="mini-chip">${escapeHtml(formatContextFriendly(m.context_window))}</span>
        </button>
      `;
    })
    .join("");
}

function selectProviderAndModel(providerId, modelId, thinkingOverride = null) {
  if (!["grok", "gemini", "openai"].includes(providerId)) return;
  state.activeProvider = providerId;
  if (modelId) {
    state.providerPrefs[providerId].model = modelId;
  }
  if (thinkingOverride) {
    state.providerPrefs[providerId].thinking = thinkingOverride;
  }
  saveProviderPrefs();
  syncProviderModelControls();

  if (state.activeConversation?.id) {
    fetch(`/api/chats/${state.activeConversation.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: state.activeProvider,
        model: state.providerPrefs[providerId].model,
        thinking_level: state.providerPrefs[providerId].thinking,
        touch_updated_at: false
      })
    }).catch(() => {});
  }
}

// ============================================================================
// 7. Shared Account Credit Balance HUD & /credits Page
// ============================================================================
let deltaHideTimer = null;

function updateCreditsHud(creditsSnap, deltaCredits = 0) {
  if (!creditsSnap) return;
  state.credits = creditsSnap;

  const pill = $("#creditHudPill");
  const valEl = $("#creditHudValue");
  const deltaEl = $("#creditDeltaBadge");

  if (!creditsSnap.initialized || creditsSnap.balance_credits === null) {
    valEl.textContent = state.keysStatus?.any_configured ? "Syncing..." : "-- Credits";
    return;
  }

  valEl.textContent = formatCredits(creditsSnap.balance_credits, 2);

  if (deltaCredits > 0) {
    pill.classList.remove("pulsing");
    void pill.offsetWidth;
    pill.classList.add("pulsing");

    deltaEl.textContent = `-${deltaCredits < 0.01 ? deltaCredits.toFixed(3) : deltaCredits.toFixed(2)}`;
    deltaEl.classList.remove("hidden");
    if (deltaHideTimer) clearTimeout(deltaHideTimer);
    deltaHideTimer = setTimeout(() => {
      deltaEl.classList.add("hidden");
    }, 6000);
  }

  if (state.route.view === "credits") {
    renderCreditsPage();
  }
}

function renderCreditsPage() {
  const c = state.credits;
  const kpiGrid = $("#creditsKpiGrid");
  const modelWrap = $("#creditsModelTableWrap");
  const ledgerWrap = $("#creditsLedgerWrap");
  if (!kpiGrid) return;

  if (!c || !c.initialized) {
    kpiGrid.innerHTML = `<div class="kpi-card"><span class="kpi-label">Balance</span><span class="kpi-value">Not Connected</span><span class="kpi-sub">Add your API keys in Key Management to view your live Credit balance.</span></div>`;
    modelWrap.innerHTML = "";
    ledgerWrap.innerHTML = "";
    return;
  }

  kpiGrid.innerHTML = `
    <div class="kpi-card">
      <span class="kpi-label">Available Balance</span>
      <span class="kpi-value emerald">${formatCredits(c.balance_credits, 2)}</span>
      <span class="kpi-sub">Shared across Grok, Gemini &amp; GPT</span>
    </div>
    <div class="kpi-card">
      <span class="kpi-label">Used Today</span>
      <span class="kpi-value">${formatCredits(c.today_credits_spent, 2)}</span>
      <span class="kpi-sub">${Number(c.today_requests || 0).toLocaleString()} messages today</span>
    </div>
    <div class="kpi-card">
      <span class="kpi-label">Last Updated</span>
      <span class="kpi-value" style="font-size:19px">${c.synced_at ? new Date(c.synced_at).toLocaleTimeString() : "Just now"}</span>
      <span class="kpi-sub">Updates automatically as you chat</span>
    </div>
  `;

  const stats = c.model_stats || [];
  if (stats.length === 0) {
    modelWrap.innerHTML = `<div style="padding:14px; color:var(--text-muted)">No model usage recorded today yet.</div>`;
  } else {
    modelWrap.innerHTML = `
      <table class="md-table">
        <thead>
          <tr>
            <th>Provider</th>
            <th>Model</th>
            <th style="text-align:right">Messages</th>
            <th style="text-align:right">Credits Used</th>
          </tr>
        </thead>
        <tbody>
          ${stats
            .map(
              (s) => `
            <tr>
              <td><span class="provider-pill ${escapeHtml(s.provider)}">${escapeHtml(s.provider_name)}</span></td>
              <td><strong>${escapeHtml(s.model)}</strong></td>
              <td style="text-align:right">${s.requests.toLocaleString()}</td>
              <td style="text-align:right"><strong>${formatCredits(s.credits_spent, 3)}</strong></td>
            </tr>`
            )
            .join("")}
        </tbody>
      </table>
    `;
  }

  const ledger = (c.recent_ledger || []).filter((r) => r.model !== "startup_sync");
  if (ledger.length === 0) {
    ledgerWrap.innerHTML = `<div style="padding:14px; color:var(--text-muted)">Recent Credit activity will appear here as you chat.</div>`;
  } else {
    ledgerWrap.innerHTML = `
      <table class="md-table">
        <thead>
          <tr>
            <th>Time</th>
            <th>Model</th>
            <th>Conversation</th>
            <th style="text-align:right">Credits Used</th>
            <th style="text-align:right">Remaining</th>
          </tr>
        </thead>
        <tbody>
          ${ledger
            .map(
              (row) => `
            <tr>
              <td>${new Date(row.recorded_at).toLocaleTimeString()}</td>
              <td>${escapeHtml(row.model || "-")}</td>
              <td>${
                row.conversation_id
                  ? `<a class="md-link" href="/c/${escapeHtml(row.conversation_id)}">Open Chat</a>`
                  : "—"
              }</td>
              <td style="text-align:right">${row.delta_credits > 0 ? `-${formatCredits(row.delta_credits, 3)}` : "—"}</td>
              <td style="text-align:right"><strong>${formatCredits(row.balance_credits, 2)}</strong></td>
            </tr>`
            )
            .join("")}
        </tbody>
      </table>
    `;
  }
}

// ============================================================================
// 8. Sidebar Conversations History & Search
// ============================================================================
let searchDebounceTimer = null;

async function refreshConversationsList() {
  const q = $("#chatSearchInput")?.value?.trim() || "";
  try {
    const resp = await fetch(`/api/chats${q ? `?q=${encodeURIComponent(q)}` : ""}`);
    const data = await resp.json();
    if (data.ok) {
      state.conversationsList = data.items || [];
      renderSidebarChatList();
    }
  } catch {
    // ignore
  }
}

function renderSidebarChatList() {
  const container = $("#chatListContainer");
  if (!container) return;

  const list = state.conversationsList;
  const activeUid = state.route.view === "chat" ? state.route.chatUid : null;

  if (list.length === 0) {
    const hasQuery = Boolean($("#chatSearchInput")?.value?.trim());
    container.innerHTML = `<div style="padding:18px 10px; text-align:center; color:var(--text-muted); font-size:12.5px">${
      hasQuery ? "No matching conversations." : "Your conversations will appear here."
    }</div>`;
    return;
  }

  const pinned = list.filter((c) => c.pinned);
  const unpinned = list.filter((c) => !c.pinned);

  const renderGroup = (label, items) => {
    if (items.length === 0) return "";
    return `
      <div class="chat-group-label">${escapeHtml(label)}</div>
      ${items
        .map((c) => {
          const isActive = c.id === activeUid;
          const isStreaming = state.activeStreams.has(c.id);
          return `
            <a href="/c/${escapeHtml(c.id)}" class="chat-item ${isActive ? "active" : ""}">
              <div class="chat-item-main">
                <div class="chat-item-title-row">
                  <span class="provider-dot ${escapeHtml(c.provider)}"></span>
                  <span class="chat-item-title">${isStreaming ? "● " : ""}${escapeHtml(c.title)}</span>
                </div>
                ${c.match_snippet ? `<div class="chat-item-snippet">${c.match_snippet}</div>` : ""}
              </div>
              <div class="chat-item-actions">
                <button type="button" class="icon-action-btn" data-pin-chat="${escapeHtml(c.id)}" data-pinned="${c.pinned ? "1" : "0"}" title="${c.pinned ? "Unpin" : "Pin"}">${c.pinned ? "★" : "☆"}</button>
                <button type="button" class="icon-action-btn danger" data-del-chat="${escapeHtml(c.id)}" title="Delete">&times;</button>
              </div>
            </a>
          `;
        })
        .join("")}
    `;
  };

  container.innerHTML =
    renderGroup("Pinned", pinned) +
    renderGroup(pinned.length > 0 ? "Recent" : "Conversations", unpinned);
}

// ============================================================================
// 9. Chat Studio, Clean Memory Indicator & 60fps Streaming
// ============================================================================
let contextEstTimer = null;

function scheduleContextEstimate() {
  if (contextEstTimer) clearTimeout(contextEstTimer);
  contextEstTimer = setTimeout(runContextEstimateNow, 200);
}

async function runContextEstimateNow() {
  if (state.route.view !== "chat") return;
  const spec = getActiveModelSpec();
  if (!spec) return;

  try {
    const resp = await fetch("/api/context/estimate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        conversation_id: state.route.chatUid || null,
        draft: $("#chatPromptInput")?.value || "",
        provider: state.activeProvider,
        model: spec.id,
        system_prompt: $("#chatSystemInput")?.value ?? null
      })
    });
    const data = await resp.json();
    if (data.ok) {
      applyContextMetricsToUi(data);
    }
  } catch {
    // ignore
  }
}

function applyContextMetricsToUi(m) {
  if (!m) return;
  state.activeContextMetrics = m;
  const hasTurns = !state.route.isNew && (state.activeConversation?.messages?.length || 0) > 0;
  $("#composerContextRow").classList.toggle("hidden", !hasTurns);
  if (!hasTurns) return;

  const pct = Math.min(100, Number(m.usage_percent) || 0);
  const fill = $("#contextFillBar");
  fill.style.width = `${Math.max(2, pct)}%`;
  fill.classList.toggle("warn", m.will_compact_on_send || pct >= 70);

  const label = m.will_compact_on_send
    ? `Memory full (${Math.round(pct)}%) — will auto-summarize older messages on send`
    : `Chat memory: ${pct < 1 ? "<1" : Math.round(pct)}% used`;

  $("#contextStatsText").textContent = label;

  const showCompactBtn = (state.activeConversation?.messages?.length || 0) >= 4 && pct >= 15;
  $("#btnCompactNow").classList.toggle("hidden", !showCompactBtn);
}

function isNearBottom(el) {
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 52;
}

function scrollToBottomIfLocked(force = false) {
  const stage = $("#chatScrollStage");
  if (!stage) return;
  if (force || state.autoScrollLocked) {
    requestAnimationFrame(() => {
      const lastCard = $("#chatMessagesList")?.lastElementChild;
      if (force && lastCard) {
        lastCard.scrollIntoView({ block: "end", behavior: "instant" });
      }
      const maxScroll = Math.max(0, stage.scrollHeight - stage.clientHeight);
      stage.scrollTop = maxScroll;
      state.autoScrollLocked = true;
      $("#btnJumpLiveStream").classList.add("hidden");
    });
  }
}

async function loadConversationView(chatUid) {
  try {
    const resp = await fetch(`/api/chats/${encodeURIComponent(chatUid)}`);
    if (resp.status === 404) {
      if (state.activeStreams.has(chatUid)) {
        renderActiveConversationDom();
        return;
      }
      showToast({ title: "Conversation not found", type: "warn" });
      router.navigate("/new", { replace: true });
      return;
    }
    const data = await resp.json();
    if (!data.ok) throw new Error(data.error?.message || "Could not load conversation");

    state.activeConversation = data.conversation;
    state.showArchivedTurns = false;
    $("#chatSystemInput").value = data.conversation.system_prompt || "";

    if (!state.activeStreams.has(chatUid)) {
      if (["grok", "gemini", "openai"].includes(data.conversation.provider)) {
        state.activeProvider = data.conversation.provider;
        state.providerPrefs[state.activeProvider].model = data.conversation.model;
        state.providerPrefs[state.activeProvider].thinking = data.conversation.thinking_level || "high";
        state.providerPrefs[state.activeProvider].webSearch = Boolean(data.conversation.web_search);
        syncProviderModelControls();
      }
    }

    applyContextMetricsToUi(data.context_metrics);
    updateTopbarHeader();
    renderActiveConversationDom();
    scrollToBottomIfLocked(true);
  } catch (err) {
    showToast({ title: "Could not open chat", message: err.message, type: "error" });
  }
}

function getFriendlyModelName(providerId, modelId) {
  if (!modelId) return "AI";
  const bucket = state.catalog?.providers?.[providerId];
  const found = bucket?.models?.find((m) => m.id === modelId);
  if (found) return found.name;
  return modelId
    .replace(/^gpt-/i, "GPT-")
    .replace(/^gemini-/i, "Gemini ")
    .replace(/^grok-/i, "Grok ")
    .replace(/-/g, " ");
}

function renderActiveConversationDom() {
  const isNew = state.route.isNew || !state.route.chatUid;
  const conv = state.activeConversation;

  $("#chatHeroEmpty").classList.toggle("hidden", !isNew);
  $("#btnExportChatMd").classList.toggle("hidden", isNew);
  if (isNew) {
    $("#composerContextRow").classList.add("hidden");
  }

  const cpBox = $("#chatCheckpointBox");
  const msgContainer = $("#chatMessagesList");

  if (isNew) {
    cpBox.classList.add("hidden");
    msgContainer.innerHTML = "";
    syncSendStopButtons();
    return;
  }

  const activeCp = conv?.active_checkpoint || null;
  if (activeCp) {
    cpBox.classList.remove("hidden");
    cpBox.innerHTML = `
      <div class="checkpoint-header">
        <div>
          <strong>&#x2726; Earlier conversation summarized</strong>
          <span class="wire-hint-tag"> • ${activeCp.covered_count} earlier messages condensed to keep memory fresh</span>
        </div>
        <div style="display:flex; gap:6px">
          <button type="button" class="btn btn-xs" id="btnToggleArchivedTurns">
            ${state.showArchivedTurns ? "Hide" : "Show"} Earlier Messages
          </button>
          <button type="button" class="btn btn-xs" id="btnToggleCpSummary">Summary</button>
        </div>
      </div>
      <div id="cpSummaryBody" class="checkpoint-summary-body markdown-prose hidden">
        ${renderMarkdown(activeCp.summary_text)}
      </div>
    `;
  } else {
    cpBox.classList.add("hidden");
    cpBox.innerHTML = "";
  }

  const messages = conv?.messages || [];
  const activeStream = state.activeStreams.get(state.route.chatUid);

  msgContainer.innerHTML = messages
    .filter((m) => {
      if (activeCp && m.seq <= activeCp.covers_up_to_seq && !state.showArchivedTurns) {
        return false;
      }
      if (activeStream && m.id === activeStream.assistantMessageId) {
        return false;
      }
      return true;
    })
    .map((m) => renderCompletedMessageHtml(m, activeCp))
    .join("");

  if (activeStream) {
    if (activeStream.optimisticUserPrompt && !messages.some((m) => m.id === activeStream.userMessageId)) {
      const uWrap = document.createElement("div");
      uWrap.className = "msg-card";
      uWrap.innerHTML = `<div class="msg-user-bubble">${escapeHtml(activeStream.optimisticUserPrompt)}</div>`;
      msgContainer.appendChild(uWrap);
    }

    const streamCard = document.createElement("div");
    streamCard.className = "msg-card";
    streamCard.innerHTML = `
      <div class="msg-assistant-card">
        <div class="msg-meta-header">
          <div class="msg-author-badges">
            <span class="provider-pill ${escapeHtml(activeStream.provider)}">${escapeHtml(activeStream.providerLabel)}</span>
            <span class="model-tag">${escapeHtml(activeStream.model)}</span>
            ${
              activeStream.thinking && activeStream.thinking !== "none"
                ? `<span class="thinking-badge">${escapeHtml(formatThinkingFriendly(activeStream.thinking))}</span>`
                : ""
            }
          </div>
          <span id="liveStreamTimer" class="wire-hint-tag tabular">0.0s</span>
        </div>

        <div id="liveStreamStatusBar" class="live-status-bar">
          <div class="status-row-top">
            <span><span class="pulse-dot"></span> <span id="liveStreamStatusText">${escapeHtml(activeStream.statusText || "Thinking...")}</span></span>
            <span id="liveStreamCountdown" class="tabular"></span>
          </div>
          <div id="liveRetryTrack" class="retry-progress-track hidden">
            <div id="liveRetryFill" class="retry-progress-fill" style="width:100%"></div>
          </div>
        </div>

        <details id="liveReasoningAcc" class="thinking-accordion ${activeStream.reasoning ? "" : "hidden"}" ${activeStream.text ? "" : "open"}>
          <summary><span>Thought process</span><span id="liveReasoningMeta" class="tabular"></span></summary>
          <pre id="liveReasoningPre" class="thinking-trace-pre"></pre>
        </details>

        <div id="liveMarkdownProse" class="markdown-prose"></div>
      </div>
    `;
    msgContainer.appendChild(streamCard);

    if (activeStream.reasoning) {
      $("#liveReasoningPre").textContent = activeStream.reasoning;
    }
    if (activeStream.text) {
      patchStreamingMarkdown($("#liveMarkdownProse"), activeStream.text);
    }
  }

  syncSendStopButtons();
}

function renderCompletedMessageHtml(m, activeCp) {
  const isArchived = activeCp && m.seq <= activeCp.covers_up_to_seq;

  if (m.role === "user") {
    return `
      <div class="msg-card ${isArchived ? "archived-turn" : ""}" data-msg-seq="${m.seq}">
        <div class="msg-user-bubble">${escapeHtml(m.content)}</div>
        <div class="user-turn-actions">
          <button type="button" class="btn btn-xs" data-copy-raw="${escapeHtml(m.id)}">Copy</button>
          <button type="button" class="btn btn-xs" data-edit-seq="${m.seq}">Edit</button>
        </div>
      </div>
    `;
  }

  const prov = m.provider || state.activeConversation?.provider || "grok";
  const provLabels = { grok: "Grok", gemini: "Gemini", openai: "GPT" };
  const friendlyModel = getFriendlyModelName(prov, m.model || m.wire_model);
  const latText = m.latency_ms ? `${(m.latency_ms / 1000).toFixed(1)}s` : "";
  const crText =
    m.credits_spent > 0
      ? formatCredits(m.credits_spent, m.credits_spent < 0.01 ? 4 : 2)
      : "";

  const citationsHtml =
    Array.isArray(m.citations) && m.citations.length > 0
      ? `<div class="citations-strip">${m.citations
          .map(
            (c) =>
              `<a class="citation-chip" href="${escapeHtml(c.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.title || c.url)}</a>`
          )
          .join("")}</div>`
      : "";

  const statusAlertHtml =
    m.status === "error" || m.status === "aborted"
      ? `<div class="live-status-bar ${m.status === "error" ? "error" : "retrying"}">${escapeHtml(
          m.error_message || (m.status === "aborted" ? "Stopped" : "Unable to complete response")
        )}</div>`
      : "";

  return `
    <div class="msg-card ${isArchived ? "archived-turn" : ""}" data-msg-seq="${m.seq}" data-msg-id="${escapeHtml(m.id)}">
      <div class="msg-assistant-card">
        <div class="msg-meta-header">
          <div class="msg-author-badges">
            <span class="provider-pill ${escapeHtml(prov)}">${escapeHtml(provLabels[prov] || prov)}</span>
            <span class="model-tag">${escapeHtml(friendlyModel)}</span>
            ${
              m.thinking_level && m.thinking_level !== "none"
                ? `<span class="thinking-badge">${escapeHtml(formatThinkingFriendly(m.thinking_level))}</span>`
                : ""
            }
          </div>
          ${latText ? `<span class="wire-hint-tag tabular">${escapeHtml(latText)}</span>` : ""}
        </div>

        ${
          m.reasoning_text
            ? `<details class="thinking-accordion">
                 <summary>
                   <span>Thought process</span>
                   <span class="wire-hint-tag">View reasoning</span>
                 </summary>
                 <pre class="thinking-trace-pre">${escapeHtml(m.reasoning_text)}</pre>
               </details>`
            : ""
        }

        ${statusAlertHtml}

        <div class="markdown-prose">${m.content ? renderMarkdown(m.content) : ""}</div>

        ${citationsHtml}

        <div class="msg-footer-bar">
          <div class="msg-telemetry tabular">
            ${crText ? `<span class="credit-cost-chip">${escapeHtml(crText)} used</span>` : ""}
          </div>
          <div class="msg-actions">
            <button type="button" class="btn btn-xs" data-copy-raw="${escapeHtml(m.id)}">Copy</button>
            <button type="button" class="btn btn-xs" data-regen-seq="${m.seq}" title="Try again with active model">Try Again</button>
            <button type="button" class="btn btn-xs" data-fork-seq="${m.seq}" title="Branch into a new chat">Branch</button>
          </div>
        </div>
      </div>
    </div>
  `;
}

function syncSendStopButtons() {
  const chatUid = state.route.chatUid;
  const isStreamingHere = Boolean(chatUid && state.activeStreams.has(chatUid));
  $("#btnStopStream").classList.toggle("hidden", !isStreamingHere);
  $("#btnSendChat").disabled = isStreamingHere;
}

// ============================================================================
// 10. Streaming Chat Submission with Instant UUIDv7 URL (/c/<chat_uid>)
// ============================================================================
async function sendChatMessage({ regenerateFromSeq = null } = {}) {
  const pid = state.activeProvider;
  const provLabels = { grok: "Grok", gemini: "Gemini", openai: "GPT" };

  if (!state.keysStatus?.providers?.[pid]?.has_api_key) {
    showToast({
      title: `Connect your ${provLabels[pid]} key first`,
      message: `Add your ${provLabels[pid]} API key in Key Management to use this model.`,
      type: "warn"
    });
    router.navigate("/key-management");
    setTimeout(() => $(`#keyInput-${pid}`)?.focus(), 60);
    return;
  }

  const promptEl = $("#chatPromptInput");
  const rawPrompt = promptEl.value.trim();

  if (regenerateFromSeq === null && !rawPrompt) {
    promptEl.focus();
    return;
  }

  const spec = getActiveModelSpec();
  const modelId = spec?.id || state.providerPrefs[pid].model;
  const thinkingLevel = $("#thinkingLevelSelect").value || state.providerPrefs[pid].thinking;

  let chatUid = state.route.chatUid;
  const wasNew = state.route.isNew || !chatUid;
  if (wasNew) {
    chatUid = mintClientChatUid();
    state.activeConversation = {
      id: chatUid,
      title: rawPrompt.slice(0, 56) || "New Chat",
      provider: pid,
      model: modelId,
      thinking_level: thinkingLevel,
      system_prompt: $("#chatSystemInput").value || "",
      messages: [],
      checkpoints: [],
      active_checkpoint: null
    };
  }

  const editSeq = state.editingFromSeq;
  state.editingFromSeq = null;
  $("#btnCancelEdit").classList.add("hidden");

  if (regenerateFromSeq === null) {
    promptEl.value = "";
    autoResizeComposer();
  }

  const abortCtrl = new AbortController();
  const streamSession = {
    chatUid,
    abortCtrl,
    provider: pid,
    providerLabel: provLabels[pid] || pid,
    model: spec?.name || modelId,
    thinking: thinkingLevel,
    optimisticUserPrompt: regenerateFromSeq === null ? rawPrompt : null,
    userMessageId: null,
    assistantMessageId: null,
    statusText: "Connecting...",
    reasoning: "",
    text: "",
    retryInfo: null,
    startedAt: performance.now(),
    firstTextArrived: false,
    rafPending: false
  };

  state.activeStreams.set(chatUid, streamSession);
  state.autoScrollLocked = true;

  if (wasNew) {
    router.navigate(`/c/${chatUid}`, { replace: false, silent: true });
    state.route = {
      view: "chat",
      isNew: false,
      chatUid,
      canonicalPath: `/c/${chatUid}`,
      query: {}
    };
    updateTopbarHeader();
  }

  renderActiveConversationDom();
  scrollToBottomIfLocked(true);
  ensureLiveTimersRunning();

  const scheduleDomFlush = () => {
    if (streamSession.rafPending) return;
    streamSession.rafPending = true;
    requestAnimationFrame(() => {
      streamSession.rafPending = false;
      if (state.route.view !== "chat" || state.route.chatUid !== chatUid) return;

      const rAcc = $("#liveReasoningAcc");
      const rPre = $("#liveReasoningPre");
      const prose = $("#liveMarkdownProse");
      const stBar = $("#liveStreamStatusBar");
      const stTxt = $("#liveStreamStatusText");

      if (streamSession.reasoning && rAcc && rPre) {
        rAcc.classList.remove("hidden");
        rPre.textContent = streamSession.reasoning;
        if (!streamSession.firstTextArrived) {
          rPre.scrollTop = rPre.scrollHeight;
        }
      }

      if (streamSession.text && prose) {
        if (!streamSession.firstTextArrived) {
          streamSession.firstTextArrived = true;
          if (rAcc && streamSession.reasoning) rAcc.open = false;
          // Hide status box once smooth answer text is visibly streaming unless retrying
          if (stBar && !streamSession.retryInfo) stBar.classList.add("hidden");
        }
        patchStreamingMarkdown(prose, streamSession.text);
      }

      if (stBar && stTxt && (!streamSession.firstTextArrived || streamSession.retryInfo)) {
        stBar.classList.remove("hidden");
        stBar.className = `live-status-bar ${streamSession.retryInfo ? "retrying" : ""}`;
        stTxt.textContent = streamSession.statusText;
        $("#liveRetryTrack")?.classList.toggle("hidden", !streamSession.retryInfo);
      }

      scrollToBottomIfLocked(false);
    });
  };

  try {
    const reqPayload = {
      provider: pid,
      model: modelId,
      thinking_level: thinkingLevel,
      system_prompt: $("#chatSystemInput").value,
      prompt: rawPrompt,
      web_search: Boolean($("#chkWebSearch").checked && spec?.supports_web_search),
      ...(editSeq !== null ? { edit_from_seq: editSeq } : {}),
      ...(regenerateFromSeq !== null ? { regenerate_from_seq: regenerateFromSeq } : {}),
      stream: true
    };

    const resp = await fetch(`/api/chats/${encodeURIComponent(chatUid)}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reqPayload),
      signal: abortCtrl.signal
    });

    if (!resp.ok) {
      const errData = await resp.json().catch(() => ({}));
      throw new Error(errData?.error?.message || `Request failed (${resp.status})`);
    }

    await readSseResponseStream(resp, {
      signal: abortCtrl.signal,
      onEvent: (evtName, payload) => {
        if (evtName === "status" && payload.phase === "compacting") {
          streamSession.statusText = "Summarizing earlier conversation history...";
          scheduleDomFlush();
        } else if (evtName === "compacted") {
          showToast({
            title: "Conversation memory refreshed",
            message: "Earlier messages were summarized to keep your chat fast and accurate.",
            type: "info"
          });
        } else if (evtName === "turn_started") {
          streamSession.userMessageId = payload.user_message?.id || null;
          streamSession.assistantMessageId = payload.assistant_message?.id || null;
          if (payload.conversation) {
            if (state.route.chatUid === chatUid) {
              state.activeConversation = {
                ...(state.activeConversation || {}),
                ...payload.conversation,
                messages: [
                  ...(state.activeConversation?.messages || []).filter(
                    (m) =>
                      (editSeq === null || m.seq < editSeq) &&
                      (regenerateFromSeq === null || m.seq < regenerateFromSeq)
                  ),
                  ...(payload.user_message ? [payload.user_message] : [])
                ]
              };
              updateTopbarHeader();
            }
            refreshConversationsList();
          }
        } else if (evtName === "request_meta") {
          streamSession.retryInfo = null;
          streamSession.statusText = "Thinking...";
          scheduleDomFlush();
        } else if (evtName === "retry") {
          streamSession.retryInfo = payload;
          streamSession.statusText = `High demand on ${provLabels[pid]} — retrying (${payload.attempt + 1}/${payload.maxAttempts})`;
          scheduleDomFlush();
        } else if (evtName === "tool_status") {
          streamSession.statusText = "Searching the web...";
          scheduleDomFlush();
        } else if (evtName === "reasoning_delta") {
          streamSession.retryInfo = null;
          streamSession.reasoning += payload.delta || "";
          streamSession.statusText = "Reasoning through your question...";
          scheduleDomFlush();
        } else if (evtName === "text_delta") {
          streamSession.retryInfo = null;
          streamSession.text += payload.delta || "";
          scheduleDomFlush();
        } else if (evtName === "done") {
          state.activeStreams.delete(chatUid);
          if (state.route.chatUid === chatUid) {
            loadConversationView(chatUid);
          }
          refreshConversationsList();
        } else if (evtName === "error") {
          throw new Error(payload.message || "Unable to complete response");
        }
      }
    });

    // Safety net: if SSE stream closed without emitting `done`, reload finalized state from SQLite
    if (state.activeStreams.has(chatUid)) {
      state.activeStreams.delete(chatUid);
      if (state.route.chatUid === chatUid) {
        await loadConversationView(chatUid);
      }
      refreshConversationsList();
    }
  } catch (err) {
    state.activeStreams.delete(chatUid);
    if (abortCtrl.signal.aborted || err.name === "AbortError") {
      showToast({ title: "Response stopped", type: "info", duration: 1800 });
    } else {
      showToast({ title: `${provLabels[pid]} couldn't respond`, message: err.message, type: "error", duration: 5000 });
    }
    if (state.route.chatUid === chatUid) {
      await loadConversationView(chatUid);
    }
    refreshConversationsList();
  } finally {
    state.activeStreams.delete(chatUid);
    syncSendStopButtons();
  }
}

function ensureLiveTimersRunning() {
  if (state.retryCountdownTimer) return;
  state.retryCountdownTimer = setInterval(() => {
    if (state.activeStreams.size === 0) {
      clearInterval(state.retryCountdownTimer);
      state.retryCountdownTimer = null;
      return;
    }

    const active = state.route.chatUid ? state.activeStreams.get(state.route.chatUid) : null;
    if (!active) return;

    const timerEl = $("#liveStreamTimer");
    if (timerEl) {
      timerEl.textContent = `${((performance.now() - active.startedAt) / 1000).toFixed(1)}s`;
    }

    if (active.retryInfo) {
      const remMs = Math.max(0, active.retryInfo.nextRetryAt - Date.now());
      const pct = Math.max(0, Math.min(100, (remMs / Math.max(1, active.retryInfo.delayMs)) * 100));
      const cdEl = $("#liveStreamCountdown");
      const fillEl = $("#liveRetryFill");
      if (cdEl) cdEl.textContent = `in ${(remMs / 1000).toFixed(1)}s`;
      if (fillEl) fillEl.style.width = `${pct}%`;
    } else {
      const cdEl = $("#liveStreamCountdown");
      if (cdEl) cdEl.textContent = "";
    }
  }, 100);
}

// ============================================================================
// 11. Models Directory (/models) & Direct Logs (/logs)
// ============================================================================
function renderModelsExplorer() {
  const grid = $("#modelsExplorerGrid");
  if (!grid || !state.catalog) return;

  const q = ($("#modelsFilterInput")?.value || "").trim().toLowerCase();
  const liveOnly = state.catalog.models.filter((m) => m.live_available);
  const sourceList = liveOnly.length > 0 ? liveOnly : state.catalog.models;

  const filtered = sourceList.filter((m) => {
    if (!q) return true;
    return (
      m.name.toLowerCase().includes(q) ||
      m.provider_name.toLowerCase().includes(q) ||
      (m.description || "").toLowerCase().includes(q)
    );
  });

  grid.innerHTML = filtered
    .map((m) => {
      const defThink = m.default_thinking || "auto";
      const chatHref = `/new?provider=${encodeURIComponent(m.provider)}&model=${encodeURIComponent(m.id)}&thinking=${encodeURIComponent(defThink)}`;
      const levels = (m.thinking_levels || []).filter((l) => l !== "none");
      return `
        <div class="model-card">
          <div style="display:flex; flex-direction:column; gap:8px">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:6px">
              <span class="provider-pill ${escapeHtml(m.provider)}">${escapeHtml(m.provider_name)}</span>
              <span class="mini-chip">${escapeHtml(formatContextFriendly(m.context_window))}</span>
            </div>
            <strong style="font-size:15.5px">${escapeHtml(m.name)}</strong>
            <p style="font-size:12.6px; color:var(--text-secondary)">${escapeHtml(m.description || "")}</p>
            ${
              levels.length > 0
                ? `<div class="chip-list">
                     ${levels.map((lvl) => `<span class="thinking-badge">${escapeHtml(formatThinkingFriendly(lvl))}</span>`).join("")}
                   </div>`
                : ""
            }
          </div>
          <div style="display:flex; justify-content:flex-end; padding-top:6px">
            <a href="${escapeHtml(chatHref)}" class="btn btn-xs btn-primary">Start Chat &#x2192;</a>
          </div>
        </div>
      `;
    })
    .join("");
}

async function refreshLogsView() {
  if (state.route.view !== "logs") return;
  try {
    const resp = await fetch(`/api/logs?limit=100`);
    const data = await resp.json();
    if (!data.ok) return;
    const evts = data.events || [];
    $("#logsEventsContainer").innerHTML =
      evts.length === 0
        ? `<div style="padding:14px; color:var(--text-muted)">No activity recorded yet.</div>`
        : evts
            .map(
              (e) => `
            <div class="log-event-row ${escapeHtml(e.level)}">
              <div style="display:flex; justify-content:space-between; gap:8px">
                <span><strong>${escapeHtml(e.level)}</strong> • ${escapeHtml(e.message)}</span>
                <span class="wire-hint-tag tabular">${new Date(e.timestamp).toLocaleTimeString()}</span>
              </div>
            </div>`
            )
            .join("");
  } catch {
    // ignore
  }
}

// ============================================================================
// 12. Route Transitions & Topbar Sync
// ============================================================================
function updateTopbarHeader() {
  const r = state.route;
  const activeChatTitle =
    r.view === "chat" && !r.isNew ? state.activeConversation?.title || "Conversation" : null;

  document.title = buildDocumentTitle(r, activeChatTitle);

  const titleEl = $("#topbarTitle");
  if (r.view === "chat") {
    titleEl.textContent = r.isNew ? "New Chat" : activeChatTitle;
    titleEl.style.cursor = r.isNew ? "default" : "pointer";
  } else {
    const titles = {
      models: "Models",
      credits: "Credits & Usage",
      "key-management": "Key Management",
      logs: "Activity Logs"
    };
    titleEl.textContent = titles[r.view] || "Hydra";
    titleEl.style.cursor = "default";
  }

  // Only show Model/Thinking switcher on the Chat view so other pages stay ultra-clean
  $("#topbarModelBar").classList.toggle("hidden", r.view !== "chat");

  $$("[data-nav-view]").forEach((el) => {
    el.classList.toggle("active", el.dataset.navView === r.view);
  });
  renderSidebarChatList();
}

function handleRouteChange(parsedRoute) {
  state.route = parsedRoute;

  for (const v of ["chat", "models", "credits", "key-management", "logs"]) {
    $(`#view-${v}`)?.classList.toggle("hidden", parsedRoute.view !== v);
  }

  syncKeysUiAndOverlay();

  if (parsedRoute.view === "chat") {
    if (parsedRoute.isNew) {
      state.activeConversation = null;
      state.editingFromSeq = null;
      $("#btnCancelEdit").classList.add("hidden");

      const q = parsedRoute.query || {};
      if (q.provider && ["grok", "gemini", "openai"].includes(q.provider)) {
        selectProviderAndModel(q.provider, q.model || null, q.thinking || null);
      }
      renderActiveConversationDom();
      scheduleContextEstimate();
    } else if (parsedRoute.chatUid) {
      loadConversationView(parsedRoute.chatUid);
    }
  } else if (parsedRoute.view === "models") {
    renderModelsExplorer();
  } else if (parsedRoute.view === "credits") {
    renderCreditsPage();
    fetch("/api/credits?refresh=1")
      .then((r) => r.json())
      .then((d) => {
        if (d.ok) updateCreditsHud(d, 0);
      })
      .catch(() => {});
  } else if (parsedRoute.view === "key-management") {
    fetch("/api/keys/status")
      .then((r) => r.json())
      .then((d) => {
        if (d.ok) {
          state.keysStatus = d;
          syncKeysUiAndOverlay();
        }
      })
      .catch(() => {});
  } else if (parsedRoute.view === "logs") {
    refreshLogsView();
  }

  updateTopbarHeader();
}

const router = createSpaRouter({ onRoute: handleRouteChange });

// ============================================================================
// 13. DOM Event Bindings & Realtime SSE Bus
// ============================================================================
function autoResizeComposer() {
  const el = $("#chatPromptInput");
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${Math.min(240, Math.max(54, el.scrollHeight))}px`;
}

function bindDomEvents() {
  const setSidebarCollapsed = (collapsed) => {
    $("#appShell").classList.toggle("sidebar-collapsed", collapsed);
    $("#btnExpandSidebar").classList.toggle("hidden", !collapsed);
  };
  $("#btnCollapseSidebar").addEventListener("click", () => setSidebarCollapsed(true));
  $("#btnExpandSidebar").addEventListener("click", () => setSidebarCollapsed(false));

  $("#btnCycleTheme").addEventListener("click", cycleTheme);

  $("#btnTextSizeDec").addEventListener("click", () => stepTextSize(-TEXT_SIZE_STEP_PX));
  $("#btnTextSizeInc").addEventListener("click", () => stepTextSize(TEXT_SIZE_STEP_PX));
  $("#textSizeDisplay").addEventListener("click", () => {
    if (getCurrentTextSizePx() !== DEFAULT_TEXT_SIZE_PX) {
      applyTextSizePx(DEFAULT_TEXT_SIZE_PX, { persist: true });
      showToast({ title: `Text size reset to ${DEFAULT_TEXT_SIZE_PX}px`, type: "info", duration: 1400 });
    }
  });

  $("#topbarTitle").addEventListener("click", async () => {
    if (state.route.view !== "chat" || state.route.isNew || !state.activeConversation) return;
    const nextTitle = window.prompt("Rename conversation:", state.activeConversation.title);
    if (!nextTitle || !nextTitle.trim() || nextTitle.trim() === state.activeConversation.title) return;
    const resp = await fetch(`/api/chats/${state.activeConversation.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: nextTitle.trim() })
    });
    const data = await resp.json();
    if (data.ok) {
      state.activeConversation.title = data.conversation.title;
      updateTopbarHeader();
      refreshConversationsList();
      showToast({ title: "Chat renamed", type: "success", duration: 1600 });
    }
  });

  $$("[data-provider-btn]").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectProviderAndModel(btn.dataset.providerBtn, null);
    });
  });

  $("#thinkingLevelSelect").addEventListener("change", () => {
    const pid = state.activeProvider;
    state.providerPrefs[pid].thinking = $("#thinkingLevelSelect").value;
    saveProviderPrefs();
    syncProviderModelControls();
  });

  $("#btnOpenModelModal").addEventListener("click", openModelModal);
  $("#btnCloseModelModal").addEventListener("click", closeModelModal);
  $("#modelPickerModal").addEventListener("click", (e) => {
    if (e.target.id === "modelPickerModal") closeModelModal();
  });
  $("#modelModalSearch").addEventListener("input", renderModelModalResults);

  $("#modelModalList").addEventListener("click", (e) => {
    const item = e.target.closest("[data-pick-model]");
    if (!item) return;
    selectProviderAndModel(item.dataset.pickProvider, item.dataset.pickModel);
    closeModelModal();
    showToast({
      title: `Selected ${getActiveModelSpec()?.name || item.dataset.pickModel}`,
      type: "info",
      duration: 1600
    });
  });

  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if ($("#modelPickerModal").classList.contains("hidden")) openModelModal();
      else closeModelModal();
    } else if (e.key === "Escape") {
      if (!$("#modelPickerModal").classList.contains("hidden")) closeModelModal();
    }
  });

  // Welcome Overlay CTA -> /key-management
  $("#btnGoToKeysSettings").addEventListener("click", () => {
    $("#keysOnboardingOverlay").classList.add("hidden");
    router.navigate("/key-management");
    setTimeout(() => $("#keyInput-grok")?.focus(), 80);
  });

  // Key Management Save / Show / Remove
  $("#btnSaveApiKeys").addEventListener("click", () => saveKeysFromManagement());

  document.addEventListener("click", (e) => {
    const visBtn = e.target.closest("[data-toggle-key-vis]");
    if (visBtn) {
      const inp = $(`#${visBtn.dataset.toggleKeyVis}`);
      if (inp) {
        const nextType = inp.type === "password" ? "text" : "password";
        inp.type = nextType;
        visBtn.textContent = nextType === "password" ? "Show" : "Hide";
      }
      return;
    }

    const clrBtn = e.target.closest("[data-clear-key]");
    if (clrBtn) {
      saveKeysFromManagement({ clearProvider: clrBtn.dataset.clearKey });
      return;
    }

    const copyCodeBtn = e.target.closest("[data-copy-code]");
    if (copyCodeBtn) {
      const codeEl = copyCodeBtn.closest(".code-block-wrap")?.querySelector("code");
      if (codeEl) {
        navigator.clipboard.writeText(codeEl.textContent || "");
        copyCodeBtn.textContent = "Copied!";
        setTimeout(() => (copyCodeBtn.textContent = "Copy"), 1400);
        showToast({ title: "Code copied", type: "success", duration: 1500 });
      }
    }
  });

  $("#chatSearchInput").addEventListener("input", () => {
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(refreshConversationsList, 160);
  });

  $("#chatListContainer").addEventListener("click", async (e) => {
    const pinBtn = e.target.closest("[data-pin-chat]");
    if (pinBtn) {
      e.preventDefault();
      e.stopPropagation();
      const uid = pinBtn.dataset.pinChat;
      const nextPinned = pinBtn.dataset.pinned !== "1";
      await fetch(`/api/chats/${uid}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pinned: nextPinned, touch_updated_at: false })
      });
      refreshConversationsList();
      showToast({ title: nextPinned ? "Pinned conversation" : "Unpinned conversation", type: "info", duration: 1500 });
      return;
    }

    const delBtn = e.target.closest("[data-del-chat]");
    if (delBtn) {
      e.preventDefault();
      e.stopPropagation();
      const uid = delBtn.dataset.delChat;
      await fetch(`/api/chats/${uid}`, { method: "DELETE" });
      if (state.route.chatUid === uid) {
        router.navigate("/new");
      }
      refreshConversationsList();
      showToast({ title: "Conversation deleted", type: "info", duration: 1600 });
    }
  });

  $$("[data-starter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("#chatPromptInput").value = btn.dataset.starter;
      autoResizeComposer();
      $("#chatPromptInput").focus();
      scheduleContextEstimate();
    });
  });

  const scrollStage = $("#chatScrollStage");
  scrollStage.addEventListener("scroll", () => {
    const near = isNearBottom(scrollStage);
    state.autoScrollLocked = near;
    const isStreaming = state.route.chatUid && state.activeStreams.has(state.route.chatUid);
    $("#btnJumpLiveStream").classList.toggle("hidden", near || !isStreaming);
  });
  $("#btnJumpLiveStream").addEventListener("click", () => scrollToBottomIfLocked(true));

  $("#chatCheckpointBox").addEventListener("click", (e) => {
    if (e.target.closest("#btnToggleArchivedTurns")) {
      state.showArchivedTurns = !state.showArchivedTurns;
      renderActiveConversationDom();
    } else if (e.target.closest("#btnToggleCpSummary")) {
      $("#cpSummaryBody")?.classList.toggle("hidden");
    }
  });

  $("#chatMessagesList").addEventListener("click", async (e) => {
    const copyBtn = e.target.closest("[data-copy-raw]");
    if (copyBtn) {
      const mId = copyBtn.dataset.copyRaw;
      const msg = state.activeConversation?.messages?.find((m) => m.id === mId);
      if (msg) {
        navigator.clipboard.writeText(msg.content || "");
        showToast({ title: "Copied to clipboard", type: "success", duration: 1600 });
      }
      return;
    }

    const editBtn = e.target.closest("[data-edit-seq]");
    if (editBtn) {
      const seq = Number(editBtn.dataset.editSeq);
      const msg = state.activeConversation?.messages?.find((m) => m.seq === seq);
      if (msg) {
        state.editingFromSeq = seq;
        $("#chatPromptInput").value = msg.content;
        autoResizeComposer();
        $("#btnCancelEdit").classList.remove("hidden");
        $("#chatPromptInput").focus();
      }
      return;
    }

    const regenBtn = e.target.closest("[data-regen-seq]");
    if (regenBtn) {
      sendChatMessage({ regenerateFromSeq: Number(regenBtn.dataset.regenSeq) });
      return;
    }

    const forkBtn = e.target.closest("[data-fork-seq]");
    if (forkBtn && state.activeConversation?.id) {
      const seq = Number(forkBtn.dataset.forkSeq);
      const resp = await fetch(`/api/chats/${state.activeConversation.id}/fork`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ up_to_seq: seq })
      });
      const data = await resp.json();
      if (data.ok && data.conversation) {
        showToast({ title: "Branched into a new chat", type: "success" });
        router.navigate(`/c/${data.conversation.id}`);
      }
    }
  });

  $("#btnToggleComposerOptions").addEventListener("click", () => {
    $("#composerAdvancedDrawer").classList.toggle("hidden");
  });

  $("#chkWebSearch").addEventListener("change", () => {
    state.providerPrefs[state.activeProvider].webSearch = $("#chkWebSearch").checked;
    saveProviderPrefs();
  });

  $("#chatPromptInput").addEventListener("input", () => {
    autoResizeComposer();
    scheduleContextEstimate();
  });

  $("#chatPromptInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendChatMessage();
    }
  });

  $("#btnSendChat").addEventListener("click", () => sendChatMessage());
  $("#btnCancelEdit").addEventListener("click", () => {
    state.editingFromSeq = null;
    $("#chatPromptInput").value = "";
    autoResizeComposer();
    $("#btnCancelEdit").classList.add("hidden");
  });

  $("#btnStopStream").addEventListener("click", () => {
    const active = state.route.chatUid ? state.activeStreams.get(state.route.chatUid) : null;
    active?.abortCtrl?.abort();
  });

  $("#btnCompactNow").addEventListener("click", async () => {
    if (!state.activeConversation?.id) return;
    const btn = $("#btnCompactNow");
    btn.disabled = true;
    btn.textContent = "Summarizing...";
    try {
      const resp = await fetch(`/api/chats/${state.activeConversation.id}/compact`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: state.activeProvider,
          model: getActiveModelSpec()?.id,
          force: true
        })
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error(data?.error?.message || "Could not summarize");
      if (data.compacted) {
        state.activeConversation = data.conversation;
        applyContextMetricsToUi(data.context_metrics);
        renderActiveConversationDom();
        showToast({ title: "Earlier messages summarized", type: "success" });
      }
    } catch (err) {
      showToast({ title: "Could not summarize", message: err.message, type: "error" });
    } finally {
      btn.disabled = false;
      btn.textContent = "Summarize Earlier Messages";
    }
  });

  $("#btnExportChatMd").addEventListener("click", () => {
    if (!state.activeConversation?.id) return;
    window.open(`/api/chats/${state.activeConversation.id}/export?format=md`, "_blank");
  });

  $("#modelsFilterInput").addEventListener("input", renderModelsExplorer);
  $("#btnSyncCatalog").addEventListener("click", async () => {
    const btn = $("#btnSyncCatalog");
    btn.disabled = true;
    btn.textContent = "Refreshing...";
    try {
      const resp = await fetch("/api/models/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}"
      });
      const data = await resp.json();
      if (data.ok) {
        state.catalog = data;
        syncProviderModelControls();
        renderModelsExplorer();
        showToast({ title: "Models refreshed", type: "success" });
      }
    } finally {
      btn.disabled = false;
      btn.textContent = "Refresh Models";
    }
  });

  $("#btnRefreshCredits").addEventListener("click", async () => {
    const btn = $("#btnRefreshCredits");
    btn.disabled = true;
    btn.textContent = "Refreshing...";
    try {
      const resp = await fetch("/api/credits/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}"
      });
      const data = await resp.json();
      if (data.ok) {
        updateCreditsHud(data, 0);
        showToast({
          title: "Credits updated",
          message: formatCredits(data.balance_credits, 2),
          type: "success"
        });
      }
    } finally {
      btn.disabled = false;
      btn.textContent = "Refresh Balance";
    }
  });

  $("#btnRefreshLogs")?.addEventListener("click", refreshLogsView);
}

// ============================================================================
// 14. Bootstrap Hydra
// ============================================================================
let pendingUpdateReload = false;

function restoreDraftAfterAutoUpdate() {
  try {
    const raw = sessionStorage.getItem(UPDATE_DRAFT_RESTORE_KEY);
    if (!raw) return;
    sessionStorage.removeItem(UPDATE_DRAFT_RESTORE_KEY);
    const saved = JSON.parse(raw);
    if (saved?.prompt && $("#chatPromptInput")) {
      $("#chatPromptInput").value = saved.prompt;
      autoResizeComposer();
    }
    if (saved?.short_sha) {
      showToast({
        title: `Updated to latest version (${saved.short_sha})`,
        message: saved.commit_subject || "Hydra is now running the newest Git release.",
        type: "success",
        duration: 4200
      });
    }
  } catch {
    // ignore
  }
}

function scheduleSeamlessBrowserUpdateReload(updatePayload = {}) {
  if (pendingUpdateReload) return;
  pendingUpdateReload = true;

  const shortVer = updatePayload.short_sha || "latest";
  showToast({
    title: `New update installed (${shortVer})`,
    message: "Refreshing automatically once active tasks finish...",
    type: "info",
    duration: 5000
  });

  const attemptReloadWhenReady = async (triesLeft = 30) => {
    // Never interrupt an active response stream in this tab
    if (state.activeStreams.size > 0) {
      setTimeout(() => attemptReloadWhenReady(triesLeft), 900);
      return;
    }

    try {
      const resp = await fetch("/api/health", { cache: "no-store" });
      if (resp.ok) {
        const data = await resp.json();
        const serverReady =
          data?.ok &&
          (!updatePayload.requires_server_restart ||
            !updatePayload.new_sha ||
            data?.updater?.current_sha === updatePayload.new_sha);

        if (serverReady || triesLeft <= 1) {
          try {
            sessionStorage.setItem(
              UPDATE_DRAFT_RESTORE_KEY,
              JSON.stringify({
                prompt: $("#chatPromptInput")?.value || "",
                short_sha: shortVer,
                commit_subject: updatePayload.commit_subject || ""
              })
            );
          } catch {
            // ignore
          }
          window.location.reload();
          return;
        }
      }
    } catch {
      // Server may be in the ~300ms restart window; retry shortly
    }

    if (triesLeft > 0) {
      setTimeout(() => attemptReloadWhenReady(triesLeft - 1), 650);
    } else {
      pendingUpdateReload = false;
    }
  };

  setTimeout(() => attemptReloadWhenReady(30), updatePayload.requires_server_restart ? 950 : 350);
}

async function bootstrapHydra() {
  loadSavedProviderPrefs();
  updateThemeButtonLabel();
  applyTextSizePx(getCurrentTextSizePx(), { persist: false });
  bindDomEvents();

  try {
    const [healthRes, modelsRes, creditsRes, chatsRes] = await Promise.all([
      fetch("/api/health").then((r) => r.json()),
      fetch("/api/models").then((r) => r.json()),
      fetch("/api/credits").then((r) => r.json()),
      fetch("/api/chats").then((r) => r.json())
    ]);

    if (healthRes.ok) {
      state.health = healthRes;
      state.keysStatus = healthRes.keys_status;
    }
    if (modelsRes.ok) state.catalog = modelsRes;
    if (chatsRes.ok) state.conversationsList = chatsRes.items || [];
    if (creditsRes.ok) updateCreditsHud(creditsRes, 0);

    syncKeysUiAndOverlay();
    syncProviderModelControls();
  } catch (err) {
    showToast({ title: "Connection warning", message: err.message, type: "warn" });
  }

  router.start();
  restoreDraftAfterAutoUpdate();

  subscribeRealtimeBus({
    onEvent: (evtName, payload) => {
      if (evtName === "connected") {
        if (payload.keys_status) {
          state.keysStatus = payload.keys_status;
          syncKeysUiAndOverlay();
        }
        if (payload.credits) updateCreditsHud(payload.credits, 0);
      } else if (evtName === "keys_updated") {
        state.keysStatus = payload.keys_status;
        syncKeysUiAndOverlay();
      } else if (evtName === "credit_update") {
        updateCreditsHud(payload.credits, payload.delta_credits || 0);
        if (
          payload.conversation_id &&
          state.route.chatUid === payload.conversation_id &&
          !state.activeStreams.has(payload.conversation_id)
        ) {
          loadConversationView(payload.conversation_id);
        }
        refreshConversationsList();
      } else if (
        evtName === "chat_created" ||
        evtName === "chat_updated" ||
        evtName === "chat_deleted" ||
        evtName === "chat_compacted" ||
        evtName === "message_saved"
      ) {
        refreshConversationsList();
      } else if (evtName === "app_updated" || evtName === "update_restarting") {
        scheduleSeamlessBrowserUpdateReload(payload);
      } else if (evtName === "catalog_synced") {
        fetch("/api/models")
          .then((r) => r.json())
          .then((d) => {
            if (d.ok) {
              state.catalog = d;
              syncProviderModelControls();
              if (state.route.view === "models") renderModelsExplorer();
            }
          })
          .catch(() => {});
      }
    }
  });
}

bootstrapHydra();
