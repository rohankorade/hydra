import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DATA_DIR, PROJECT_ROOT, loadConfig } from "./configLoader.js";
import { broadcastRealtimeEvent } from "./realtimeBus.js";
import { logger } from "./debugLogger.js";

const execFileAsync = promisify(execFile);

const VERSION_STATE_FILE = path.join(DATA_DIR, "installed-version.json");
const GIT_DIR = path.join(PROJECT_ROOT, ".git");

const PROTECTED_PREFIXES = [
  ".git/",
  "data/",
  "logs/",
  "node_modules/"
];

let checkTimer = null;
let initialCheckTimer = null;
let restartWaitTimer = null;
let checkInFlight = null;

let runtimeHooks = {
  getActiveWorkCount: () => 0,
  onRestartRequested: () => {}
};

const updaterState = {
  enabled: true,
  mode: "detecting", // "git" | "github_https"
  repo: "rohankorade/hydra",
  branch: "main",
  current_sha: null,
  short_sha: null,
  remote_sha: null,
  commit_subject: null,
  status: "initializing", // "idle" | "checking" | "up_to_date" | "updating" | "updated" | "pending_restart" | "ahead_of_remote" | "diverged" | "non_tracking_branch" | "disabled" | "error"
  last_checked_at: null,
  last_updated_at: null,
  last_error: null,
  etag: null,
  update_pending_restart: false,
  check_interval_seconds: 180
};

function shortSha(sha) {
  return typeof sha === "string" && sha.length >= 7 ? sha.slice(0, 7) : null;
}

function isProtectedRelativePath(relPosix) {
  const clean = String(relPosix || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!clean) return true;
  if (clean === ".env" || (clean.startsWith(".env.") && clean !== ".env.example")) {
    return true;
  }
  for (const prefix of PROTECTED_PREFIXES) {
    if (clean === prefix.slice(0, -1) || clean.startsWith(prefix)) {
      return true;
    }
  }
  const abs = path.resolve(PROJECT_ROOT, clean);
  const rootWithSep = PROJECT_ROOT.endsWith(path.sep) ? PROJECT_ROOT : PROJECT_ROOT + path.sep;
  if (!abs.startsWith(rootWithSep)) {
    return true;
  }
  return false;
}

function requiresBackendRestart(changedFiles = []) {
  return changedFiles.some((f) => {
    const clean = String(f || "").replace(/\\/g, "/");
    return (
      clean.startsWith("src/") ||
      clean.startsWith("config/") ||
      clean === "package.json" ||
      clean === "package-lock.json"
    );
  });
}

function requiresNpmInstall(changedFiles = []) {
  return changedFiles.some((f) => {
    const clean = String(f || "").replace(/\\/g, "/");
    return clean === "package.json" || clean === "package-lock.json";
  });
}

function computeGitBlobSha1(buf) {
  return crypto
    .createHash("sha1")
    .update(`blob ${buf.length}\0`)
    .update(buf)
    .digest("hex");
}

function localFileMatchesGitBlobSha(absPath, expectedSha) {
  if (!fs.existsSync(absPath)) return false;
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) return false;
    const rawBuf = fs.readFileSync(absPath);
    if (computeGitBlobSha1(rawBuf) === expectedSha) return true;

    // Account for Windows CRLF working-copy normalization on text files
    if (!rawBuf.includes(0)) {
      const lfBuf = Buffer.from(rawBuf.toString("utf8").replace(/\r\n/g, "\n"), "utf8");
      if (computeGitBlobSha1(lfBuf) === expectedSha) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function readStoredVersionState() {
  try {
    if (!fs.existsSync(VERSION_STATE_FILE)) return null;
    return JSON.parse(fs.readFileSync(VERSION_STATE_FILE, "utf8"));
  } catch {
    return null;
  }
}

function writeStoredVersionState(data) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${VERSION_STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, VERSION_STATE_FILE);
  } catch (err) {
    logger.warn("UPDATER", `Could not write version state file: ${err.message}`);
  }
}

async function runGit(args, timeoutMs = 30_000) {
  const { stdout, stderr } = await execFileAsync("git", args, {
    cwd: PROJECT_ROOT,
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0"
    }
  });
  return {
    stdout: String(stdout || "").trim(),
    stderr: String(stderr || "").trim()
  };
}

async function detectGitCapability() {
  if (!fs.existsSync(GIT_DIR)) return false;
  try {
    await runGit(["--version"], 5_000);
    await runGit(["rev-parse", "--is-inside-work-tree"], 5_000);
    return true;
  } catch {
    return false;
  }
}

async function runNpmInstall() {
  logger.info("UPDATER", "Dependencies changed in update — running npm install...");
  const isWin = process.platform === "win32";
  const cmd = isWin ? "cmd.exe" : "npm";
  const args = isWin
    ? ["/d", "/s", "/c", "npm install --omit=dev --no-audit --no-fund"]
    : ["install", "--omit=dev", "--no-audit", "--no-fund"];

  await execFileAsync(cmd, args, {
    cwd: PROJECT_ROOT,
    timeout: 180_000,
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024
  });
  logger.info("UPDATER", "npm install completed successfully.");
}

function scheduleIdleSafeRestart(updateSummary) {
  if (restartWaitTimer) return;
  updaterState.update_pending_restart = true;
  updaterState.status = "pending_restart";

  const startedWaitAt = Date.now();
  const MAX_DEFER_MS = 5 * 60 * 1000;
  let loggedDefer = false;

  const pollIdle = () => {
    const activeCount = Number(runtimeHooks.getActiveWorkCount?.() || 0);
    const waitedMs = Date.now() - startedWaitAt;

    if (activeCount > 0 && waitedMs < MAX_DEFER_MS) {
      if (!loggedDefer) {
        loggedDefer = true;
        logger.info(
          "UPDATER",
          `Deferring server restart until ${activeCount} active stream(s) finish...`
        );
      }
      restartWaitTimer = setTimeout(pollIdle, 900);
      return;
    }

    restartWaitTimer = null;
    logger.info("UPDATER", `Triggering graceful hot-restart to activate commit ${updateSummary.short_sha}`);
    broadcastRealtimeEvent("update_restarting", updateSummary);

    setTimeout(() => {
      runtimeHooks.onRestartRequested?.(updateSummary);
    }, 350);
  };

  restartWaitTimer = setTimeout(pollIdle, 600);
}

async function finalizeAppliedUpdate({
  oldSha,
  newSha,
  commitSubject,
  changedFiles,
  autoRestart
}) {
  if (requiresNpmInstall(changedFiles)) {
    await runNpmInstall();
  }

  const nowIso = new Date().toISOString();
  const needsRestart = requiresBackendRestart(changedFiles);

  updaterState.current_sha = newSha;
  updaterState.short_sha = shortSha(newSha);
  updaterState.remote_sha = newSha;
  updaterState.commit_subject = commitSubject || null;
  updaterState.last_updated_at = nowIso;
  updaterState.last_error = null;
  updaterState.status = needsRestart && autoRestart ? "pending_restart" : "updated";

  const summary = {
    old_sha: oldSha,
    new_sha: newSha,
    short_sha: shortSha(newSha),
    commit_subject: commitSubject || "Latest Git update",
    changed_files: changedFiles,
    requires_server_restart: needsRestart && autoRestart,
    updated_at: nowIso
  };

  logger.info(
    "UPDATER",
    `Applied update ${shortSha(oldSha) || "init"} -> ${shortSha(newSha)} (${changedFiles.length} file(s)): ${summary.commit_subject}`,
    summary
  );

  broadcastRealtimeEvent("app_updated", summary);

  if (needsRestart && autoRestart) {
    scheduleIdleSafeRestart(summary);
  }

  return {
    updated: true,
    ...summary
  };
}

/**
 * Mode 1: Native Git Fast-Forward (`git fetch` + `git merge --ff-only`)
 */
async function checkAndUpdateViaGit(uCfg) {
  const { remote, branch, auto_restart: autoRestart } = uCfg;

  const branchRes = await runGit(["rev-parse", "--abbrev-ref", "HEAD"]);
  const currentBranch = branchRes.stdout;

  const headRes = await runGit(["rev-parse", "HEAD"]);
  const localSha = headRes.stdout;
  updaterState.current_sha = localSha;
  updaterState.short_sha = shortSha(localSha);

  try {
    const subjRes = await runGit(["log", "-1", "--format=%s", "HEAD"]);
    updaterState.commit_subject = subjRes.stdout || updaterState.commit_subject;
  } catch {
    // ignore
  }

  if (currentBranch !== branch) {
    updaterState.status = "non_tracking_branch";
    return {
      updated: false,
      status: "non_tracking_branch",
      current_branch: currentBranch,
      target_branch: branch,
      current_sha: localSha
    };
  }

  await runGit(["fetch", remote, branch, "--quiet"], 30_000);
  const remoteRes = await runGit(["rev-parse", `${remote}/${branch}`]);
  const remoteSha = remoteRes.stdout;
  updaterState.remote_sha = remoteSha;

  if (!remoteSha || localSha === remoteSha) {
    updaterState.status = updaterState.update_pending_restart ? "pending_restart" : "up_to_date";
    return {
      updated: false,
      status: updaterState.status,
      current_sha: localSha,
      remote_sha: remoteSha
    };
  }

  const baseRes = await runGit(["merge-base", "HEAD", `${remote}/${branch}`]);
  const mergeBase = baseRes.stdout;

  if (mergeBase === remoteSha) {
    // Local repo has unpushed commits ahead of origin/main — never clobber developer commits
    updaterState.status = "ahead_of_remote";
    return {
      updated: false,
      status: "ahead_of_remote",
      current_sha: localSha,
      remote_sha: remoteSha
    };
  }

  if (mergeBase !== localSha) {
    logger.warn(
      "UPDATER",
      `Local branch "${branch}" (${shortSha(localSha)}) diverged from ${remote}/${branch} (${shortSha(remoteSha)}); skipping automatic merge.`
    );
    updaterState.status = "diverged";
    return {
      updated: false,
      status: "diverged",
      current_sha: localSha,
      remote_sha: remoteSha
    };
  }

  // Fast-forward update available! Safely handle any dirty tracked files (never touches .env, data/, logs/)
  updaterState.status = "updating";
  const dirtyRes = await runGit(["status", "--porcelain", "--untracked-files=no"]);
  let stashed = false;

  if (dirtyRes.stdout) {
    const realDiff = await runGit(["diff", "--ignore-space-at-eol"]);
    if (!realDiff.stdout) {
      await runGit(["checkout", "--", "."]);
    } else {
      await runGit(["stash", "push", "-m", `hydra-auto-update-${Date.now()}`]);
      stashed = true;
    }
  }

  await runGit(["merge", "--ff-only", `${remote}/${branch}`], 30_000);

  if (stashed) {
    try {
      await runGit(["stash", "pop"]);
    } catch {
      logger.warn(
        "UPDATER",
        "Local tracked edits conflicted with upstream update; kept clean upstream files and preserved backup in git stash."
      );
      await runGit(["checkout", "--", "."]).catch(() => {});
      await runGit(["reset", "HEAD"]).catch(() => {});
    }
  }

  const diffRes = await runGit(["diff", "--name-only", localSha, remoteSha]);
  const changedFiles = diffRes.stdout
    ? diffRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    : [];

  const subjRes = await runGit(["log", "-1", "--format=%s", remoteSha]);
  const commitSubject = subjRes.stdout || "Updated from origin";

  return finalizeAppliedUpdate({
    oldSha: localSha,
    newSha: remoteSha,
    commitSubject,
    changedFiles,
    autoRestart
  });
}

/**
 * Mode 2: Gitless GitHub HTTPS Fallback (for Windows ZIP deployments without Git installed)
 */
async function checkAndUpdateViaGitHubHttps(uCfg) {
  const { repo_owner: owner, repo_name: repo, branch, auto_restart: autoRestart } = uCfg;
  const stored = readStoredVersionState();
  if (stored?.sha && !updaterState.current_sha) {
    updaterState.current_sha = stored.sha;
    updaterState.short_sha = shortSha(stored.sha);
    updaterState.commit_subject = stored.commit_subject || null;
  }

  const commitUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(branch)}`;
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "Hydra-AI-Studio-AutoUpdater/1.0"
  };
  if (updaterState.etag && updaterState.current_sha) {
    headers["If-None-Match"] = updaterState.etag;
  }

  const commitResp = await fetch(commitUrl, {
    headers,
    signal: AbortSignal.timeout(18_000)
  });

  if (commitResp.status === 304) {
    updaterState.status = updaterState.update_pending_restart ? "pending_restart" : "up_to_date";
    return {
      updated: false,
      status: updaterState.status,
      current_sha: updaterState.current_sha,
      remote_sha: updaterState.current_sha
    };
  }

  if (!commitResp.ok) {
    throw new Error(`GitHub commits API returned HTTP ${commitResp.status}`);
  }

  const newEtag = commitResp.headers.get("etag");
  if (newEtag) updaterState.etag = newEtag;

  const commitJson = await commitResp.json();
  const remoteSha = String(commitJson?.sha || "").trim();
  const commitSubject = String(commitJson?.commit?.message || "")
    .split(/\r?\n/)[0]
    .trim();

  if (!remoteSha) {
    throw new Error("GitHub API did not return a valid commit SHA");
  }

  updaterState.remote_sha = remoteSha;

  if (updaterState.current_sha && updaterState.current_sha === remoteSha) {
    updaterState.status = updaterState.update_pending_restart ? "pending_restart" : "up_to_date";
    return {
      updated: false,
      status: updaterState.status,
      current_sha: remoteSha,
      remote_sha: remoteSha
    };
  }

  // Fetch recursive Git tree and compare exact Git blob SHA-1s against local disk
  const treeUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(remoteSha)}?recursive=1`;
  const treeResp = await fetch(treeUrl, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "Hydra-AI-Studio-AutoUpdater/1.0"
    },
    signal: AbortSignal.timeout(20_000)
  });

  if (!treeResp.ok) {
    throw new Error(`GitHub tree API returned HTTP ${treeResp.status}`);
  }

  const treeJson = await treeResp.json();
  const blobs = Array.isArray(treeJson?.tree)
    ? treeJson.tree.filter((item) => item.type === "blob" && !isProtectedRelativePath(item.path))
    : [];

  const filesToDownload = [];
  const remotePathsSet = new Set();

  for (const blob of blobs) {
    remotePathsSet.add(blob.path);
    const localAbs = path.resolve(PROJECT_ROOT, blob.path);
    if (!localFileMatchesGitBlobSha(localAbs, blob.sha)) {
      filesToDownload.push(blob);
    }
  }

  const prevTrackedFiles = Array.isArray(stored?.files) ? stored.files : [];
  const removedFiles = prevTrackedFiles.filter(
    (rel) => !remotePathsSet.has(rel) && !isProtectedRelativePath(rel)
  );

  // If this was a fresh ZIP extraction whose local files already match remoteSha byte-for-byte,
  // record baseline version without triggering a bogus update/restart!
  if (!updaterState.current_sha && filesToDownload.length === 0 && removedFiles.length === 0) {
    updaterState.current_sha = remoteSha;
    updaterState.short_sha = shortSha(remoteSha);
    updaterState.commit_subject = commitSubject;
    updaterState.status = "up_to_date";
    writeStoredVersionState({
      sha: remoteSha,
      commit_subject: commitSubject,
      updated_at: new Date().toISOString(),
      files: Array.from(remotePathsSet)
    });
    return {
      updated: false,
      status: "up_to_date",
      current_sha: remoteSha,
      remote_sha: remoteSha
    };
  }

  updaterState.status = "updating";
  const oldSha = updaterState.current_sha;
  const changedFiles = [];

  for (const blob of filesToDownload) {
    const rawUrl = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(remoteSha)}/${blob.path
      .split("/")
      .map(encodeURIComponent)
      .join("/")}`;

    const fileResp = await fetch(rawUrl, {
      headers: { "User-Agent": "Hydra-AI-Studio-AutoUpdater/1.0" },
      signal: AbortSignal.timeout(25_000)
    });
    if (!fileResp.ok) {
      throw new Error(`Failed downloading ${blob.path} (HTTP ${fileResp.status})`);
    }
    const buf = Buffer.from(await fileResp.arrayBuffer());
    const destAbs = path.resolve(PROJECT_ROOT, blob.path);
    fs.mkdirSync(path.dirname(destAbs), { recursive: true });
    const tmpAbs = `${destAbs}.hydra-upd-tmp`;
    fs.writeFileSync(tmpAbs, buf);
    fs.renameSync(tmpAbs, destAbs);
    changedFiles.push(blob.path);
  }

  for (const rel of removedFiles) {
    const targetAbs = path.resolve(PROJECT_ROOT, rel);
    if (fs.existsSync(targetAbs)) {
      try {
        fs.unlinkSync(targetAbs);
        changedFiles.push(rel);
      } catch {
        // ignore
      }
    }
  }

  writeStoredVersionState({
    sha: remoteSha,
    commit_subject: commitSubject,
    updated_at: new Date().toISOString(),
    files: Array.from(remotePathsSet)
  });

  if (changedFiles.length === 0) {
    updaterState.current_sha = remoteSha;
    updaterState.short_sha = shortSha(remoteSha);
    updaterState.commit_subject = commitSubject;
    updaterState.status = "up_to_date";
    return {
      updated: false,
      status: "up_to_date",
      current_sha: remoteSha,
      remote_sha: remoteSha
    };
  }

  return finalizeAppliedUpdate({
    oldSha,
    newSha: remoteSha,
    commitSubject,
    changedFiles,
    autoRestart
  });
}

export async function checkForUpdatesNow({ reason = "scheduled" } = {}) {
  if (checkInFlight) {
    return checkInFlight;
  }

  checkInFlight = (async () => {
    const cfg = loadConfig();
    const uCfg = cfg.updater;

    updaterState.enabled = uCfg.enabled;
    updaterState.repo = `${uCfg.repo_owner}/${uCfg.repo_name}`;
    updaterState.branch = uCfg.branch;
    updaterState.check_interval_seconds = uCfg.check_interval_seconds;

    if (!uCfg.enabled && reason !== "manual") {
      updaterState.status = "disabled";
      return { updated: false, status: "disabled" };
    }

    const prevStatus = updaterState.status;
    if (!updaterState.update_pending_restart) {
      updaterState.status = "checking";
    }

    try {
      const hasGit = await detectGitCapability();
      updaterState.mode = hasGit ? "git" : "github_https";

      const res = hasGit
        ? await checkAndUpdateViaGit(uCfg)
        : await checkAndUpdateViaGitHubHttps(uCfg);

      updaterState.last_checked_at = new Date().toISOString();
      updaterState.last_error = null;
      return {
        ok: true,
        mode: updaterState.mode,
        ...res,
        state: getAutoUpdaterStatus()
      };
    } catch (err) {
      updaterState.last_checked_at = new Date().toISOString();
      updaterState.last_error = err.message;
      updaterState.status = updaterState.update_pending_restart
        ? "pending_restart"
        : prevStatus === "up_to_date"
        ? "up_to_date"
        : "error";

      logger.warn("UPDATER", `Background update check warning (${reason}): ${err.message}`);
      return {
        ok: false,
        updated: false,
        error: err.message,
        state: getAutoUpdaterStatus()
      };
    } finally {
      checkInFlight = null;
    }
  })();

  return checkInFlight;
}

export function getAutoUpdaterStatus() {
  return { ...updaterState };
}

export async function startAutoUpdater({ getActiveWorkCount, onRestartRequested } = {}) {
  if (typeof getActiveWorkCount === "function") {
    runtimeHooks.getActiveWorkCount = getActiveWorkCount;
  }
  if (typeof onRestartRequested === "function") {
    runtimeHooks.onRestartRequested = onRestartRequested;
  }

  stopAutoUpdater();

  const cfg = loadConfig();
  const uCfg = cfg.updater;
  updaterState.enabled = uCfg.enabled;
  updaterState.repo = `${uCfg.repo_owner}/${uCfg.repo_name}`;
  updaterState.branch = uCfg.branch;
  updaterState.check_interval_seconds = uCfg.check_interval_seconds;

  // Populate initial local commit SHA immediately without waiting for network
  const hasGit = await detectGitCapability();
  updaterState.mode = hasGit ? "git" : "github_https";
  if (hasGit) {
    try {
      const headRes = await runGit(["rev-parse", "HEAD"], 5_000);
      updaterState.current_sha = headRes.stdout;
      updaterState.short_sha = shortSha(headRes.stdout);
      const subjRes = await runGit(["log", "-1", "--format=%s", "HEAD"], 5_000);
      updaterState.commit_subject = subjRes.stdout || null;
      updaterState.status = uCfg.enabled ? "idle" : "disabled";
    } catch {
      // ignore
    }
  } else {
    const stored = readStoredVersionState();
    if (stored?.sha) {
      updaterState.current_sha = stored.sha;
      updaterState.short_sha = shortSha(stored.sha);
      updaterState.commit_subject = stored.commit_subject || null;
    }
    updaterState.status = uCfg.enabled ? "idle" : "disabled";
  }

  if (!uCfg.enabled) {
    logger.info("UPDATER", "Automatic background Git updater is disabled.");
    return;
  }

  const intervalMs = Math.max(30_000, uCfg.check_interval_seconds * 1000);

  logger.info(
    "UPDATER",
    `Background auto-updater active (${updaterState.mode} mode, ${updaterState.repo}@${updaterState.branch}, every ${uCfg.check_interval_seconds}s)`
  );

  // First background check 12s after server boot so startup stays instant
  initialCheckTimer = setTimeout(() => {
    checkForUpdatesNow({ reason: "startup" }).catch(() => {});
  }, 12_000);
  initialCheckTimer.unref?.();

  checkTimer = setInterval(() => {
    checkForUpdatesNow({ reason: "scheduled" }).catch(() => {});
  }, intervalMs);
  checkTimer.unref?.();
}

export function stopAutoUpdater() {
  if (initialCheckTimer) {
    clearTimeout(initialCheckTimer);
    initialCheckTimer = null;
  }
  if (checkTimer) {
    clearInterval(checkTimer);
    checkTimer = null;
  }
  if (restartWaitTimer) {
    clearTimeout(restartWaitTimer);
    restartWaitTimer = null;
  }
}
