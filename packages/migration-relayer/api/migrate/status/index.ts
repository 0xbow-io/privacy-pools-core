// Vercel Function: POST /migrate/status { hash }
import { fetchHandler } from "../../../bundle/web.mjs";

export const POST = fetchHandler;
