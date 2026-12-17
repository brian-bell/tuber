import { TOTAL_BYTES } from "../build/edits.js";
import { SERVICE_HOLD_MS } from "../build/limits.js";

// The largest patch a build can produce: every file byte, which may all be line
// breaks, becomes a "+" line of two bytes, plus the headers of three files.
export const PATCH_MAX_BYTES = 2 * TOTAL_BYTES + 4 * 1024;
// A permit is under 1 KiB; the rest is slack.
export const PERMIT_MAX_BYTES = 2 * 1024;
// The request line holds the patch as a JSON string, where every line break is two characters.
export const REQUEST_LINE_MAX_BYTES = 2 * PATCH_MAX_BYTES + PERMIT_MAX_BYTES + 1024;

// The owner reads the whole patch in messages of this size, in at most this many.
export const PREVIEW_PIECE_CHARS = 3_500;
export const PREVIEW_PIECES = Math.ceil(PATCH_MAX_BYTES / PREVIEW_PIECE_CHARS);

// The offline check the publisher repeats takes up to 11 minutes with its own limits
// (deploy/systemd/tuber-build-check@.service); the unit's limit adds the rest.
export const CHECK_WAIT_MS = 12 * 60_000;
export const PUBLISH_UNIT_SECONDS = 960;
export const PUBLISH_WAIT_MS = (PUBLISH_UNIT_SECONDS + 30) * 1000;
// How long a publisher that was lost may still be running, and its offline check with it: the unit's own
// limit, its start and stop timeouts, and then the check's own hold. Nothing else uses the checker meanwhile.
export const PUBLISH_HOLD_MS = (PUBLISH_UNIT_SECONDS + 60) * 1000 + SERVICE_HOLD_MS.check;
