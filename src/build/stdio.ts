import { StringDecoder } from "node:string_decoder";

// A service started on a socket reads one request line and keeps the connection:
// its end is how a caller that left is told. An iterator that returned early
// would close the stream, and a chunk boundary inside a multi-byte character
// would corrupt the text, so this reads by events and decodes as a stream.
export function readRequestLine(stream: NodeJS.ReadableStream, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder("utf8");
    let text = "";
    let done = false;
    stream.on("data", (chunk: Buffer) => {
      if (done) return;
      text += decoder.write(chunk);
      const end = text.indexOf("\n");
      // The limit holds for the line however its newline arrives.
      if (Buffer.byteLength(end >= 0 ? text.slice(0, end) : text) > limit) {
        done = true;
        reject(new Error("the request is too large"));
      } else if (end >= 0) {
        done = true;
        resolve(text.slice(0, end));
      }
    });
    stream.on("end", () => !done && reject(new Error("the request has no end")));
  });
}

// Runs once when the caller goes away, after the request was read.
export function onHangup(stream: NodeJS.ReadableStream, hangup: () => void): void {
  for (const event of ["end", "close", "error"]) stream.on(event, hangup);
}
