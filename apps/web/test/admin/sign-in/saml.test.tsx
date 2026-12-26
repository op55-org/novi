import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { openApp } from "../harness.tsx";
import { CERTIFICATE, NEXT_CERTIFICATE } from "./certificates.ts";
import { FakeSignInNovi, SAML_METADATA, type StoredProvider } from "./fake.ts";

/**
 * A SAML provider in the sign-in screens, which know nothing of SAML: its
 * form, where its settings come from, and what to register are what the
 * server says of the kind. What is read from metadata is shown as it was
 * saved, to look over.
 */

const patches = (api: FakeSignInNovi) => api.callsTo("PATCH", /^\/api\/v1\/sign-in-providers\//);
const field = (name: string | RegExp) => screen.getByRole("textbox", { name });
const shownIn = (name: string | RegExp) => (field(name) as HTMLInputElement).value;

const saved = (api: FakeSignInNovi, changes: Partial<StoredProvider> = {}) =>
  api.addProvider({
    name: "Acme",
    type: "saml",
    settings: { source: "entered", ...SAML_METADATA.says, startsThere: false },
    secrets: {},
    ...changes,
  });

describe("adding a SAML provider", () => {
  it("is one of the kinds to choose from", async () => {
    const user = userEvent.setup();
    const app = openApp("/admin/sign-in/new", new FakeSignInNovi());
    const kinds = await screen.findByRole("list", { name: "Kinds of provider" });
    expect(
      within(kinds)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["OpenID Connect", "SAML", "LDAP", "Proxy header"]);
    await user.click(within(kinds).getByRole("link", { name: "SAML" }));
    expect(await screen.findByRole("textbox", { name: /^Metadata address/ })).toBeTruthy();
    expect(app.router.state.location.search).toEqual({ type: "saml" });
  });

  it("shows both addresses to register, each with its own copy button", async () => {
    openApp("/admin/sign-in/new?type=saml", new FakeSignInNovi());
    await screen.findByRole("textbox", { name: "Assertion consumer service address" });
    expect(shownIn("Assertion consumer service address")).toBe(
      "https://novi.example.com/auth/saml/callback",
    );
    expect(shownIn("Entity ID, and metadata address")).toBe(
      "https://novi.example.com/auth/saml/metadata",
    );
    for (const name of [
      "Copy Assertion consumer service address",
      "Copy Entity ID, and metadata address",
    ]) {
      expect(screen.getByRole("button", { name })).toBeTruthy();
    }
  });

  it("reads metadata at an address, and shows what was read once it is added", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    const app = openApp("/admin/sign-in/new?type=saml", api);
    await user.type(await screen.findByRole("textbox", { name: /^Name/ }), "Acme");
    await user.type(field(/^Metadata address/), "https://login.example.com/nothing");
    await user.click(screen.getByRole("button", { name: "Add provider" }));
    // The server's words stand beside the address they are about.
    await waitFor(() =>
      expect(field(/^Metadata address/).getAttribute("aria-invalid")).toBe("true"),
    );
    expect(api.providers.size).toBe(0);

    await user.clear(field(/^Metadata address/));
    await user.type(field(/^Metadata address/), SAML_METADATA.address);
    await user.click(screen.getByRole("button", { name: "Add provider" }));
    await waitFor(() => expect(app.router.state.location.pathname).toMatch(/^\/admin\/sign-in\/0/));
    expect(api.callsTo("POST", /^\/api\/v1\/sign-in-providers$/).at(-1)?.body).toEqual({
      type: "saml",
      slug: "saml",
      name: "Acme",
      settings: { source: "address", metadataUrl: SAML_METADATA.address, startsThere: false },
    });
    expect(await screen.findByRole("textbox", { name: /^Sign-on address/ })).toBeTruthy();
    expect(shownIn(/^Sign-on address/)).toBe(SAML_METADATA.says.signOnUrl);
    expect(shownIn(/^Issuer/)).toBe(SAML_METADATA.says.issuer);
    expect(shownIn(/^Signing certificate/)).toBe(CERTIFICATE);
    expect(screen.queryByRole("textbox", { name: /^Metadata address/ })).toBeNull();
  });

  it("asks only for what the chosen way needs", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    openApp("/admin/sign-in/new?type=saml", api);
    await user.click(await screen.findByRole("radio", { name: "As entered here" }));
    expect(screen.queryByRole("textbox", { name: /^Metadata/ })).toBeNull();
    await user.type(field(/^Name/), "Acme");
    await user.type(field(/^Sign-on address/), SAML_METADATA.says.signOnUrl);
    await user.type(field(/^Issuer/), SAML_METADATA.says.issuer);
    await user.click(screen.getByRole("button", { name: "Add provider" }));
    expect((await screen.findAllByText("Signing certificate is needed.")).length).toBe(1);
    expect(api.callsTo("POST", /sign-in-providers$/)).toHaveLength(0);
    await user.click(field(/^Signing certificate/));
    await user.paste(`${CERTIFICATE}\n${NEXT_CERTIFICATE}`);
    await user.click(screen.getByRole("button", { name: "Add provider" }));
    await waitFor(() => expect(api.providers.size).toBe(1));
    expect([...api.providers.values()][0]?.settings.certificates).toBe(
      `${CERTIFICATE}\n${NEXT_CERTIFICATE}`,
    );
  });
});

describe("a SAML provider's page", () => {
  it("reads new metadata over what is saved, and keeps what was typed meanwhile", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    const acme = saved(api, {
      settings: {
        source: "entered",
        ...SAML_METADATA.says,
        certificates: NEXT_CERTIFICATE,
        startsThere: false,
      },
    });
    openApp(`/admin/sign-in/${acme.id}`, api);
    await user.click(await screen.findByRole("radio", { name: "Read its metadata at an address" }));
    await user.type(field(/^Metadata address/), SAML_METADATA.address);
    const held = api.wire.hold("PATCH", /sign-in-providers\//);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(held.count()).toBe(1));
    await user.type(field(/^Name/), " SSO");
    held.end();
    // What was read replaces the way it was read; the name typed since is still to be saved.
    await waitFor(() => expect(shownIn(/^Signing certificate/)).toBe(CERTIFICATE));
    expect(shownIn(/^Name/)).toBe("Acme SSO");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(patches(api)).toHaveLength(2));
    expect(patches(api)[1]?.body).toEqual({ revision: 2, name: "Acme SSO" });
  });

  it("keeps both certificates when a third is pasted cut short, and says why, checked or saved", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    const both = `${CERTIFICATE}\n${NEXT_CERTIFICATE}`;
    const acme = saved(api, {
      settings: {
        source: "entered",
        ...SAML_METADATA.says,
        certificates: both,
        startsThere: false,
      },
    });
    openApp(`/admin/sign-in/${acme.id}`, api);
    const certificates = await screen.findByRole("textbox", { name: /^Signing certificate/ });
    await user.click(certificates);
    await user.paste(`\n${CERTIFICATE.slice(0, -30)}`);
    await user.click(screen.getByRole("button", { name: "Check" }));
    expect(await screen.findByText(/holds more than whole certificates/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(certificates.getAttribute("aria-invalid")).toBe("true"));
    // What was typed is still there to mend, and what was saved is as it was.
    expect(shownIn(/^Signing certificate/)).toContain(CERTIFICATE.slice(0, -30));
    expect(api.providers.get(acme.id)).toMatchObject({
      revision: 1,
      settings: { certificates: both },
    });
  });

  it("lets people start at the provider only when it is turned on, saying what that opens", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    const acme = saved(api);
    openApp(`/admin/sign-in/${acme.id}`, api);
    await user.click(await screen.findByRole("button", { name: "Advanced options" }));
    const toggle = screen.getByRole("switch", { name: /People can start at the provider/ });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText(/make another person's browser sign in as them/)).toBeTruthy();
    await user.click(toggle);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(patches(api)).toHaveLength(1));
    expect(patches(api)[0]?.body).toMatchObject({ settings: { startsThere: true } });
  });

  it("says why the issuer does not change while people sign in as who it says", async () => {
    const user = userEvent.setup();
    const api = new FakeSignInNovi();
    const acme = saved(api, { people: 3 });
    openApp(`/admin/sign-in/${acme.id}`, api);
    const issuer = await screen.findByRole("textbox", { name: /^Issuer/ });
    await user.type(issuer, "/other");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText(/as who its issuer says, so it does not change/)).toBeTruthy();
    expect(shownIn(/^Issuer/)).toBe(`${SAML_METADATA.says.issuer}/other`);
  });
});
