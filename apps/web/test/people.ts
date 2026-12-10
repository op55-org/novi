import type { Me } from "@novi/core";
import { me } from "./admin/harness.tsx";

/** The password of everyone the fakes know. */
export const PASSWORD = "correct horse battery";

/** Bo, who may sign in on the same browser after someone else. */
export const BO: Me = {
  ...me(false),
  user: {
    ...me(false).user,
    id: "01a24000-0000-7000-8000-0000000000b0",
    email: "bo@example.com",
    name: "Bo",
    personalCollectionId: "01a24000-0000-7000-8000-0000000000b1",
  },
};
