import { handle } from "../http.js";

/**
 * Fetch-API entrypoint (Request in, Response out). Used by Vercel Functions
 * (see api/) and anything else that speaks web Request/Response.
 */
export const fetchHandler = async (request: Request): Promise<Response> => {
  const body =
    request.method === "GET" || request.method === "HEAD"
      ? null
      : await request.text();
  const res = await handle({
    method: request.method,
    path: new URL(request.url).pathname,
    body,
  });
  return new Response(res.body, { status: res.status, headers: res.headers });
};
