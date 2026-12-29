import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { openApp } from "../harness.tsx";
import { FakeSignInNovi } from "./fake.ts";

/**
 * A provider's form changed while its save is on its way: what differs from
 * what was sent is a change still to be saved, and nothing else is. And
 * settings that would end a way in, which are said before they are saved.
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

it("keeps a blank typed while its save is on its way", async () => {
  const { user, name, send, answer } = await openOkta();
  await user.type(name, " A");
  await send();
  await user.type(name, " ");
  await answer();
  await user.type(name, "2");
  expect(name.value).toBe("Okta A 2");
});

it("keeps a blank typed after a word as the page takes a newer read", async () => {
  const user = userEvent.setup();
  const api = new FakeSignInNovi();
  const okta = api.addProvider({ name: "Okta" });
  const app = openApp(`/admin/sign-in/${okta.id}`, api);
  const name = (await screen.findByRole("textbox", { name: /^Name/ })) as HTMLInputElement;
  const issuer = screen.getByRole("textbox", { name: /^Issuer/ }) as HTMLInputElement;
  await user.type(name, " ");
  // Somebody else changes it, and the page reads it again.
  api.providers.set(okta.id, {
    ...okta,
    revision: okta.revision + 1,
    settings: { ...okta.settings, issuer: "https://other.example.com" },
  });
  await act(() => app.queryClient.invalidateQueries());
  await waitFor(() => expect(issuer.value).toBe("https://other.example.com"));
  await user.type(name, "2");
  expect(name.value).toBe("Okta 2");
});

/** The page of a provider that is on, changed to one no one could sign in with. */
async function changeToUnusable() {
  const user = userEvent.setup();
  const api = new FakeSignInNovi();
  api.cannotUseWith = (settings) =>
    settings.issuer === "https://elsewhere.example.com"
      ? "Its page could not send them back."
      : null;
  const okta = api.addProvider({ name: "Okta", enabled: true, secrets: {} });
  openApp(`/admin/sign-in/${okta.id}`, api);
  const issuer = await screen.findByRole("textbox", { name: /^Issuer/ });
  await user.clear(issuer);
  await user.type(issuer, "https://elsewhere.example.com");
  await user.click(save());
  return { user, api, okta, issuer: issuer as HTMLInputElement };
}

it("says before it saves settings no one could sign in with, and saves them only when told to", async () => {
  const { user, api, okta, issuer } = await changeToUnusable();
  const asked = await screen.findByRole("alertdialog", {
    name: "Save Okta so that no one can sign in through it?",
  });
  expect(asked.textContent).toContain("Its page could not send them back.");
  expect(api.providers.get(okta.id)?.revision).toBe(1);

  // Kept from saving, the form is as it was typed.
  await user.click(within(asked).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(patches(api)).toHaveLength(1);
  expect(issuer.value).toBe("https://elsewhere.example.com");

  await user.click(save());
  await user.click(await screen.findByRole("button", { name: "Save anyway" }));
  await waitFor(() => expect(api.providers.get(okta.id)?.revision).toBe(2));
  expect(patches(api)[1]).toEqual(patches(api)[0]);
  expect(patches(api)[2]).toEqual({ ...(patches(api)[0] as object), evenIfUnusable: true });
  await waitFor(() => expect(save().disabled).toBe(true));
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

it("offers no way past the refusal where nobody else could sign people in", async () => {
  const user = userEvent.setup();
  const api = new FakeSignInNovi();
  api.required = true;
  api.cannotUseWith = (settings) =>
    settings.issuer === "https://b.example.com" ? "Not here." : null;
  const okta = api.addProvider({ name: "Okta", enabled: true, secrets: {} });
  openApp(`/admin/sign-in/${okta.id}`, api);
  const issuer = await screen.findByRole("textbox", { name: /^Issuer/ });
  await user.clear(issuer);
  await user.type(issuer, "https://b.example.com");
  await user.click(save());
  expect(await screen.findByText(/Single sign-on is required and this is the only/)).toBeTruthy();
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(api.providers.get(okta.id)?.revision).toBe(1);
});
