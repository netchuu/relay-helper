/** The iOS app's notices file: update card, messages and what's new, one JSON file the app reads at most once a day. */
import file from "../app/ios.json";

export const APP_NOTICES_PATH = "/v1/app/ios.json";

/** The file as served: a plain, cacheable GET with nothing in it that depends on who asks. */
export function appNoticesResponse(): Response {
  return new Response(JSON.stringify(file), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=3600",
      "x-content-type-options": "nosniff",
    },
  });
}
