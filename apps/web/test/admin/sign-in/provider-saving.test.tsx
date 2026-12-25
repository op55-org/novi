import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { openApp } from "../harness.tsx";
import { FakeSignInNovi } from "./fake.ts";

/**
 * A provider's form changed while its save is on its way: what differs from
 * what was sent is a change still to be saved, and nothing else is.
 */

afterEach(() => vi.unstubAllGlobals());

const patches = (api: FakeSignInNovi) =>
  api.callsTo("PATCH", /^\/api\/v1\/sign-in-providers\//).map((call) => call.body);
const save = () => screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement;

/** The page of a provider named Okta, whose saves wait for their answers. */
async function openOkta() {
  const user = userEvent.setup();
  const api = new FakeSignInNovi();
  const okta = api.addProvider({ name: "Okta" });
  openApp(`/admin/sign-in/${okta.id}`, api);
  const name = (await screen.findByRole("textbox", { name: /^Name/ })) as HTMLInputElement;
  const held = api.wire.hold("PATCH", /sign-in-providers\//);
  const send = async () => {
    await user.click(save());
    await waitFor(() => expect(held.count()).toBe(1));
  };
  /** Lets the save's answer come, and waits until the form took it. */
  const answer = async () => {
    held.release();
    await waitFor(() => expect(save().getAttribute("aria-busy")).not.toBe("true"));
  };
  return { user, api, okta, name, send, answer };
}

it("keeps a name put back while its save is on its way, to be saved", async () => {
  const { user, api, okta, name, send, answer } = await openOkta();
  await user.type(name, " A");
  await send();
  await user.clear(name);
  await user.type(name, "Okta");
  await answer();
  await waitFor(() => expect(save().disabled).toBe(false));
  expect(name.value).toBe("Okta");
  await send();
  expect(patches(api)).toEqual([
    { revision: 1, name: "Okta A" },
    { revision: 2, name: "Okta" },
  ]);
  await answer();
  expect(api.providers.get(okta.id)?.name).toBe("Okta");
});

it("does not send a secret again with a change made while it was being saved", async () => {
  const { user, api, name, send, answer } = await openOkta();
  await user.click(screen.getByRole("button", { name: "Replace Client secret" }));
  await user.type(screen.getByLabelText(/^Client secret/), "new-secret");
  await send();
  await user.type(name, " A");
  await answer();
  await waitFor(() => expect(save().disabled).toBe(false));
  await send();
  expect(patches(api)).toMatchObject([{ settings: { clientSecret: "new-secret" } }, {}]);
  expect(patches(api)[1]).toEqual({ revision: 2, name: "Okta A" });
});
