export function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json", ...headers },
    status,
    statusText:
      {
        401: "Unauthorized",
        403: "Forbidden",
        404: "Not Found",
        429: "Too Many Requests",
        503: "Service Unavailable",
      }[status] ?? "OK",
  });
}

export function source(bytes = new TextEncoder().encode("release fixture")) {
  return {
    open: async () =>
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
    size: bytes.byteLength,
  };
}

export async function readBody(body) {
  if (body?.getReader) {
    const reader = body.getReader();
    const chunks = [];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
  return Buffer.from(body ?? "");
}
