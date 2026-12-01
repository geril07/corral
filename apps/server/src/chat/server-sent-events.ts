/** LF and CRLF frames, `data:` lines, and comments such as the heartbeat. */
export class ServerSentEvents {
  #buffer = "";

  push(chunk: string): unknown[] {
    this.#buffer += chunk;
    const events: unknown[] = [];
    let boundary = frameBoundary(this.#buffer);
    while (boundary !== undefined) {
      const frame = this.#buffer.slice(0, boundary.index);
      this.#buffer = this.#buffer.slice(boundary.index + boundary.length);
      const data = frame
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data !== "") {
        try {
          events.push(JSON.parse(data));
        } catch {
          // A frame that is not JSON is not ours to interpret; the next one may be.
        }
      }
      boundary = frameBoundary(this.#buffer);
    }
    return events;
  }
}

function frameBoundary(text: string): { index: number; length: number } | undefined {
  const lf = text.indexOf("\n\n");
  const crlf = text.indexOf("\r\n\r\n");
  if (lf < 0 && crlf < 0) return undefined;
  if (crlf >= 0 && (lf < 0 || crlf < lf)) return { index: crlf, length: 4 };
  return { index: lf, length: 2 };
}
