import dns from "node:dns";
dns.setDefaultResultOrder("ipv4first");

import { loadConfig } from "./configLoader.js";
import { getCatalog } from "./modelCatalog.js";
import { syncAllCredits } from "./creditService.js";
import { getDatabaseStats } from "./hydraDb.js";

async function main() {
  const cfg = loadConfig();
  console.log("=== HYDRA Multi-Provider Inspection (127.0.0.1:3026) ===");
  console.log("Database:", getDatabaseStats());
  if (cfg.warnings.length) {
    console.log("Warnings:", cfg.warnings);
  }

  const [catalog, credits] = await Promise.all([
    getCatalog({ forceRefresh: true }),
    syncAllCredits({ broadcast: false })
  ]);

  console.log(
    `\nCredits Balance: ${credits.balance_credits?.toFixed(2) ?? "N/A"} ${credits.currency_code} (Raw: ${credits.raw_balance} ${credits.unit}, 1 ${credits.unit} = ${credits.credits_per_unit} ${credits.currency_code})`
  );

  for (const [pid, p] of Object.entries(catalog.providers)) {
    const liveModels = p.models.filter((m) => m.live_available);
    console.log(
      `\n[${p.name} / ${pid}] (${p.protocol} @ ${p.base_url}) — ${liveModels.length} live primary models (${p.raw_live_wire_count} wire endpoints):`
    );
    for (const m of liveModels) {
      console.log(
        `  • ${m.id} (${m.name}) — ctx=${m.context_window.toLocaleString()}, out=${m.max_output_tokens.toLocaleString()}, thinking=[${m.thinking_levels.join(", ")}] (default=${m.default_thinking})`
      );
    }
  }
}

main().catch((err) => {
  console.error("Inspect failed:", err);
  process.exit(1);
});
