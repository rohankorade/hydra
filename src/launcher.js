import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const UPDATE_RESTART_EXIT_CODE = 75;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");
const SERVER_ENTRY = path.join(__dirname, "server.js");

let activeChild = null;
let shuttingDown = false;

function launchServerChild() {
  const nodeArgs = ["--no-warnings", SERVER_ENTRY];

  activeChild = spawn(process.execPath, nodeArgs, {
    cwd: PROJECT_ROOT,
    stdio: "inherit",
    env: {
      ...process.env,
      HYDRA_SUPERVISED: "1"
    }
  });

  activeChild.on("exit", (code, signal) => {
    activeChild = null;

    if (shuttingDown) {
      process.exit(0);
      return;
    }

    if (code === UPDATE_RESTART_EXIT_CODE) {
      console.log("\n[Hydra Updater] Codebase updated — restarting Hydra server cleanly...\n");
      setTimeout(launchServerChild, 250);
      return;
    }

    if (signal) {
      process.exit(0);
      return;
    }

    process.exit(typeof code === "number" ? code : 1);
  });

  activeChild.on("error", (err) => {
    console.error(`[Hydra Supervisor] Failed to spawn server: ${err.message}`);
    process.exit(1);
  });
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    shuttingDown = true;
    if (activeChild && !activeChild.killed) {
      try {
        activeChild.kill(sig);
      } catch {
        process.exit(0);
      }
    } else {
      process.exit(0);
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  launchServerChild();
}
