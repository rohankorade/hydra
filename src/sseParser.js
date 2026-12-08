/**
 * Spec-compliant Server-Sent Events (SSE) stream reader with:
 * - Blank-line frame boundary splitting (\r?\n\r?\n)
 * - Multi-line `data:` joining with `\n`
 * - Per-frame `event = "message"` reset
 * - EOF buffer flush so trailing frames without trailing newlines are never dropped
 * - Sliding idle-chunk watchdog timer so mid-stream TCP hangs abort cleanly
 */
export async function consumeSseStream(
  readableStream,
  { onFrame, signal = null, idleTimeoutMs = 90_000 } = {}
) {
  if (!readableStream) return;
  const reader = readableStream.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  function dispatchFrameBlock(rawBlock) {
    if (!rawBlock) return;
    const lines = rawBlock.split(/\r?\n/);
    let eventName = "message";
    let eventId = null;
    const dataLines = [];

    for (const line of lines) {
      if (!line || line.startsWith(":")) {
        // Comment / heartbeat frame
        continue;
      }
      const colonIdx = line.indexOf(":");
      let field = line;
      let value = "";
      if (colonIdx !== -1) {
        field = line.slice(0, colonIdx);
        value = line.slice(colonIdx + 1);
        if (value.startsWith(" ")) value = value.slice(1);
      }

      if (field === "event") {
        eventName = value.trim() || "message";
      } else if (field === "data") {
        dataLines.push(value);
      } else if (field === "id") {
        eventId = value.trim();
      }
    }

    if (dataLines.length === 0) return;
    const data = dataLines.join("\n");
    onFrame?.({ event: eventName, data, id: eventId });
  }

  function readNextChunkWithWatchdog() {
    if (!idleTimeoutMs || idleTimeoutMs <= 0) {
      return reader.read();
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reader.cancel().catch(() => {});
        const err = new Error(`Upstream SSE stream stalled (no chunk received for ${Math.round(idleTimeoutMs / 1000)}s)`);
        err.errorType = "stream_idle_timeout";
        err.status = 504;
        reject(err);
      }, idleTimeoutMs);

      const onAbort = () => {
        clearTimeout(timer);
        reader.cancel().catch(() => {});
        const abortErr = new Error("Request aborted by client");
        abortErr.name = "AbortError";
        reject(abortErr);
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      reader.read().then(
        (res) => {
          clearTimeout(timer);
          if (signal) signal.removeEventListener("abort", onAbort);
          resolve(res);
        },
        (err) => {
          clearTimeout(timer);
          if (signal) signal.removeEventListener("abort", onAbort);
          reject(err);
        }
      );
    });
  }

  try {
    while (true) {
      const { value, done } = await readNextChunkWithWatchdog();
      if (done) {
        buffer += decoder.decode();
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? "";

      for (const block of blocks) {
        dispatchFrameBlock(block);
      }
    }

    if (buffer.trim()) {
      const remainingBlocks = buffer.split(/\r?\n\r?\n/);
      for (const block of remainingBlocks) {
        dispatchFrameBlock(block);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}
