/*
 * The onboarding client as the add-a-server screens use it. In the dev server
 * with `localStorage.hmcpMock` set, the calls are answered by `mock.ts`; in a
 * production build `import.meta.env.DEV` is false, the call below is removed,
 * and with it the mock module.
 */
import { onboardingApi } from "../../api/onboarding";
import { installMock } from "./mock";

if (import.meta.env.DEV) installMock();

export { onboardingApi };
