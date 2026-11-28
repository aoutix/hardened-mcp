/** Machine check, folder browser, console settings. Workstream E. */
import type { ApiOptions } from "../api.js";
import { route, type Route } from "../http.js";
import { doctor } from "../model/doctor.js";
import { listDirs } from "../model/fs-browse.js";
import { readConsoleSettings, writeConsoleSettings } from "../model/console-settings.js";
import type { ConsoleSettings, DirListing, DoctorResponse } from "../contracts/onboarding.js";

export function systemRoutes(_options: ApiOptions): Route[] {
  return [
    /** `?fresh=1` is "Check again", after something was installed. */
    route("GET", "/api/v1/system/doctor", (ctx): Promise<DoctorResponse> =>
      doctor({ fresh: ctx.query.get("fresh") === "1" })
    ),

    route("GET", "/api/v1/fs/dirs", (ctx): DirListing => listDirs(ctx.query.get("path"))),

    route("GET", "/api/v1/console/settings", (): ConsoleSettings => readConsoleSettings()),

    route("PUT", "/api/v1/console/settings", (ctx): ConsoleSettings => writeConsoleSettings(ctx.body))
  ];
}
