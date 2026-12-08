import crypto from "node:crypto";

let lastMs = 0;
let seqCounter = 0;

/**
 * Generates an RFC 9562 time-ordered 36-character UUIDv7 string
 * (e.g., "019b04a2-7e94-7b3c-9d18-4f8a2c6e91b4"), matching the long
 * conversation & message UIDs used by prominent AI platforms.
 */
export function generateUuidV7(nowMs = Date.now()) {
  let ts = Math.max(0, Math.floor(nowMs));
  if (ts === lastMs) {
    seqCounter = (seqCounter + 1) & 0x0fff;
    if (seqCounter === 0) {
      ts += 1;
      lastMs = ts;
    }
  } else if (ts > lastMs) {
    lastMs = ts;
    seqCounter = crypto.randomBytes(2).readUInt16BE(0) & 0x03ff;
  } else {
    // Clock stepped backwards slightly: preserve monotonicity
    ts = lastMs;
    seqCounter = (seqCounter + 1) & 0x0fff;
  }

  const bytes = crypto.randomBytes(16);

  // 48-bit big-endian Unix epoch timestamp in milliseconds
  const hi = Math.floor(ts / 0x100000000);
  const lo = ts >>> 0;
  bytes[0] = (hi >>> 8) & 0xff;
  bytes[1] = hi & 0xff;
  bytes[2] = (lo >>> 24) & 0xff;
  bytes[3] = (lo >>> 16) & 0xff;
  bytes[4] = (lo >>> 8) & 0xff;
  bytes[5] = lo & 0xff;

  // Version 7 (0111) + 12-bit monotonic sequence rand_a
  bytes[6] = 0x70 | ((seqCounter >>> 8) & 0x0f);
  bytes[7] = seqCounter & 0xff;

  // Variant RFC 9562 (10xx) + 62-bit cryptographic rand_b
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const CHAT_UID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidChatUid(value) {
  return typeof value === "string" && CHAT_UID_RE.test(value.trim());
}

export function createTraceId(prefix = "trc") {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
}
