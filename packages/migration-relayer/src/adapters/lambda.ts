import { handle } from "../http.js";

/** The parts of an API Gateway HTTP API (payload v2) or Lambda Function URL event we use. */
interface LambdaEvent {
  rawPath?: string;
  body?: string | null;
  isBase64Encoded?: boolean;
  requestContext?: { http?: { method?: string } };
}

/**
 * AWS Lambda entrypoint, for an HTTP API or a Function URL.
 * Handler: bundle/lambda.handler (after `yarn bundle`)
 */
export const handler = async (event: LambdaEvent) => {
  const body =
    event.body == null
      ? null
      : event.isBase64Encoded
        ? Buffer.from(event.body, "base64").toString("utf8")
        : event.body;
  const res = await handle({
    method: event.requestContext?.http?.method ?? "GET",
    path: event.rawPath ?? "/",
    body,
  });
  return { statusCode: res.status, headers: res.headers, body: res.body };
};
