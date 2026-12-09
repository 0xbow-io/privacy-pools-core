// Vercel Function: POST /migrate. Uses the bundle that vercel.json builds first.
import { fetchHandler } from "../bundle/web.mjs";

export const POST = fetchHandler;
export const GET = fetchHandler;
