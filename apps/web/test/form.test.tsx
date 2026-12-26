import type { FormSpec, FormValue } from "@novi/core";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { connectionSpec } from "../src/features/dev/samples.ts";
import { Form } from "../src/ui/Form.tsx";
import {
  formValueToSubmit,
  initialFormValue,
  isVisible,
  type SecretsState,
  serverFieldErrors,
  validateForm,
} from "../src/ui/formValue.ts";
import { TooltipProvider } from "../src/ui/Tooltip.tsx";

/** A form that keeps its value, and shows it so tests can read it. */
function Harness({
  spec,
  start,
  secrets = {},
  check = false,
}: {
  spec: FormSpec;
  start?: FormValue;
  secrets?: SecretsState;
  check?: boolean;
}) {
  const [value, setValue] = useState<FormValue>(() => initialFormValue(spec, start));
  const errors = check ? validateForm(spec, value, secrets) : {};
  return (
    <>
      <Form spec={spec} value={value} onChange={setValue} secrets={secrets} errors={errors} />
      <output data-testid="value">{JSON.stringify(formValueToSubmit(spec, value))}</output>
    </>
  );
}

const sent = () => JSON.parse(screen.getByTestId("value").textContent ?? "{}") as FormValue;

describe("Form", () => {
  it("replaces a single name by keyboard and ignores a late list even if it finishes after cancellation", async () => {
    const user = userEvent.setup();
    const spec: FormSpec = {
      sections: [
        {
          controls: [
            {
              kind: "listed",
              key: "book",
              label: "Book",
              list: "books",
              requires: [],
              multiple: false,
              required: true,
            },
          ],
        },
      ],
    };
    const value = { book: "History" };
    let sent: FormValue = {};
    const props = {
      spec,
      value,
      onChange: (next: FormValue) => {
        sent = next;
      },
    };
    let finish: (() => void) | undefined;
    const view = render(
      <Form
        {...props}
        choices={(_, __, signal) =>
          new Promise((resolve) => {
            finish = () => {
              expect(signal.aborted).toBe(true);
              resolve({ choices: ["Earlier"], more: 0 });
            };
          })
        }
      />,
      { wrapper: TooltipProvider },
    );
    await user.click(screen.getByRole("combobox", { name: "Book" }));
    await waitFor(() => expect(finish).toBeDefined());
    view.rerender(<Form {...props} choices={async () => ({ choices: ["Current"], more: 0 })} />);
    await screen.findByRole("option", { name: "Current" });
    await act(async () => finish?.());
    expect(screen.queryByRole("option", { name: "Earlier" })).toBeNull();
    await user.keyboard("{Enter}");
    expect(sent).toEqual({});
    await user.keyboard("{ArrowDown}{Enter}");
    expect(sent).toEqual({ book: "Current" });
  });

  it("renders a control for each kind", async () => {
    const spec: FormSpec = {
      sections: [
        {
          controls: [
            { kind: "text", key: "host", label: "Host", required: true },
            { kind: "text", key: "notes", label: "Notes", multiline: true },
            { kind: "number", key: "port", label: "Port", default: 5432 },
            { kind: "secret", key: "password", label: "Password" },
            { kind: "toggle", key: "ssl", label: "Use SSL" },
            {
              kind: "choice",
              key: "mode",
              label: "Mode",
              options: [
                { value: "a", label: "Fast" },
                { value: "b", label: "Careful" },
              ],
            },
            {
              kind: "choice",
              key: "zone",
              label: "Zone",
              options: ["one", "two", "three", "four", "five"].map((value) => ({
                value,
                label: value,
              })),
            },
          ],
        },
      ],
    };
    render(<Harness spec={spec} />);
    expect(screen.getByRole("textbox", { name: /Host/ })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: /Notes/ }).tagName).toBe("TEXTAREA");
    expect((screen.getByRole("spinbutton", { name: /Port/ }) as HTMLInputElement).value).toBe(
      "5432",
    );
    expect((screen.getByLabelText(/Password/) as HTMLInputElement).type).toBe("password");
    expect(screen.getByRole("switch", { name: /Use SSL/ })).toBeTruthy();
    const mode = screen.getByRole("group", { name: /Mode/ });
    expect(within(mode).getAllByRole("radio")).toHaveLength(2);
    // Five options are too many for radio buttons: a select.
    expect(screen.getByRole("combobox", { name: /Zone/ })).toBeTruthy();
  });

  it("returns what is typed, chosen, and switched as the form's value", async () => {
    const user = userEvent.setup();
    render(<Harness spec={connectionSpec} />);
    await user.type(screen.getByRole("textbox", { name: /Host/ }), "db.internal");
    await user.click(screen.getByRole("radio", { name: /Verify fully/ }));
    const port = screen.getByRole("spinbutton", { name: /Port/ });
    await user.clear(port);
    await user.type(port, "6543");
    expect(sent()).toMatchObject({ host: "db.internal", sslMode: "verify-full", port: 6543 });
  });

  it("shows a control only while the one it depends on has a listed value", async () => {
    const user = userEvent.setup();
    render(<Harness spec={connectionSpec} />);
    await user.click(screen.getByRole("button", { name: "Advanced options" }));
    expect(screen.queryByRole("textbox", { name: /SSH host/ })).toBeNull();
    await user.click(screen.getByRole("switch", { name: /SSH tunnel/ }));
    expect(screen.getByRole("textbox", { name: /SSH host/ })).toBeTruthy();
    await user.click(screen.getByRole("switch", { name: /SSH tunnel/ }));
    expect(screen.queryByRole("textbox", { name: /SSH host/ })).toBeNull();
  });

  it("keeps advanced controls under a disclosure", async () => {
    const user = userEvent.setup();
    render(<Harness spec={connectionSpec} />);
    const toggle = screen.getByRole("button", { name: "Advanced options" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("spinbutton", { name: /Connection timeout/ })).toBeNull();
    await user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("spinbutton", { name: /Connection timeout/ })).toBeTruthy();
  });

  it("marks required controls left empty, with the message tied to the control", () => {
    render(<Harness spec={connectionSpec} check />);
    const host = screen.getByRole("textbox", { name: /Host/ });
    expect(host.getAttribute("aria-invalid")).toBe("true");
    const message = document.getElementById(host.getAttribute("aria-errormessage") ?? "");
    expect(message?.textContent).toBe("Host is needed.");
    expect(host.getAttribute("aria-describedby")).toContain(message?.id);
    // Optional and defaulted controls are not marked.
    expect(
      screen.getByRole("textbox", { name: /Schemas/ }).getAttribute("aria-invalid"),
    ).toBeNull();
  });

  it("opens the advanced options by itself when one of them is wrong", async () => {
    const spec: FormSpec = {
      sections: [
        {
          controls: [
            { kind: "text", key: "deep", label: "Deep setting", required: true, advanced: true },
          ],
        },
      ],
    };
    render(<Harness spec={spec} check />);
    expect(screen.getByRole("textbox", { name: /Deep setting/ }).getAttribute("aria-invalid")).toBe(
      "true",
    );
  });

  it("never shows a stored secret, and sends one only when it is replaced or removed", async () => {
    const user = userEvent.setup();
    render(
      <Harness
        spec={connectionSpec}
        start={{ host: "h", database: "d", user: "u" }}
        secrets={{ password: { set: true } }}
      />,
    );
    expect(screen.getByText("Saved. It is not shown.")).toBeTruthy();
    // No field holds a password while the stored one is kept.
    expect(document.querySelector('input[type="password"]')).toBeNull();
    expect(sent()).not.toHaveProperty("password");

    await user.click(screen.getByRole("button", { name: "Replace Password" }));
    const input = screen.getByLabelText(/Password/) as HTMLInputElement;
    expect(input.type).toBe("password");
    expect(input.value).toBe("");
    // Replacing with nothing typed yet still keeps the stored one.
    expect(sent()).not.toHaveProperty("password");
    await user.type(input, "new secret");
    expect(sent()).toMatchObject({ password: "new secret" });

    await user.click(screen.getByRole("button", { name: "Keep the saved value" }));
    expect(sent()).not.toHaveProperty("password");

    await user.click(screen.getByRole("button", { name: "Remove Password" }));
    expect(sent()).toMatchObject({ password: null });
  });

  it("asks again for a stored secret the server cannot read, or lets an optional one go", async () => {
    const user = userEvent.setup();
    const secrets = { password: { set: true, lost: true } };
    const start = initialFormValue(connectionSpec, { host: "h", database: "d", user: "u" });
    render(<Harness spec={connectionSpec} start={start} secrets={secrets} />);
    expect(screen.queryByText("Saved. It is not shown.")).toBeNull();
    const input = screen.getByLabelText(/Password/) as HTMLInputElement;
    expect(input.value).toBe("");
    expect(input.getAttribute("aria-describedby")).not.toBeNull();
    expect(
      screen.getByText("Novi cannot read the saved value with its secret key. Enter it again."),
    ).toBeTruthy();
    expect(validateForm(connectionSpec, start, secrets)).toEqual({
      password: "Enter Password again, or remove it.",
    });
    await user.type(input, "typed again");
    expect(sent()).toMatchObject({ password: "typed again" });
    expect(validateForm(connectionSpec, { ...start, password: "x" }, secrets)).toEqual({});

    await user.click(screen.getByRole("button", { name: "Remove the saved value" }));
    expect(sent()).toMatchObject({ password: null });
    expect(validateForm(connectionSpec, { ...start, password: null }, secrets)).toEqual({});
  });

  it("counts a stored secret as filled in for a required secret", () => {
    const spec: FormSpec = {
      sections: [{ controls: [{ kind: "secret", key: "key", label: "Key", required: true }] }],
    };
    expect(validateForm(spec, {}, { key: { set: true } })).toEqual({});
    expect(validateForm(spec, {}, {})).toEqual({ key: "Key is needed." });
    expect(validateForm(spec, {}, { key: { set: true, lost: true } })).toEqual({
      key: "Key is needed.",
    });
    expect(validateForm(spec, { key: "" }, { key: { set: true } })).toEqual({
      key: "Key is needed.",
    });
  });
});

describe("form values", () => {
  it("starts from what was saved and each control's default", () => {
    expect(initialFormValue(connectionSpec, { host: "saved" })).toEqual({
      host: "saved",
      port: 5432,
      sslMode: "require",
      timeoutSeconds: 10,
      sshTunnel: false,
    });
  });

  it("checks numbers against their bounds", () => {
    const value = { ...initialFormValue(connectionSpec), host: "h", database: "d", user: "u" };
    expect(validateForm(connectionSpec, { ...value, port: 70000 })).toEqual({
      port: "Port must be at most 65,535.",
    });
    expect(validateForm(connectionSpec, { ...value, port: 1.5 })).toEqual({
      port: "Port must be a whole number.",
    });
    expect(validateForm(connectionSpec, value)).toEqual({});
  });

  it("leaves hidden controls and empty text out of what is sent", () => {
    const value = {
      ...initialFormValue(connectionSpec),
      host: "h",
      schemas: "",
      sshHost: "bastion",
    };
    const out = formValueToSubmit(connectionSpec, value);
    expect(out).not.toHaveProperty("sshHost");
    expect(out).not.toHaveProperty("schemas");
    expect(out).toMatchObject({ host: "h", port: 5432 });
  });

  it("does not check hidden controls", () => {
    const hidden = connectionSpec.sections[1]?.controls.find(
      (control) => control.key === "sshHost",
    );
    expect(hidden && isVisible(hidden, { sshTunnel: false })).toBe(false);
    const value = { ...initialFormValue(connectionSpec), host: "h", database: "d", user: "u" };
    expect(validateForm(connectionSpec, value)).toEqual({});
    expect(validateForm(connectionSpec, { ...value, sshTunnel: true })).toMatchObject({
      sshHost: "SSH host is needed.",
    });
  });

  it("reads the server's field errors by key", () => {
    const details = {
      issues: [
        { path: "body.settings.host", message: "Enter a host." },
        { path: "body.name", message: "A name is needed." },
      ],
    };
    expect(serverFieldErrors(details, "body.settings")).toEqual({ host: "Enter a host." });
    expect(serverFieldErrors(details, "body")).toEqual({
      settings: "Enter a host.",
      name: "A name is needed.",
    });
    expect(serverFieldErrors(undefined, "body")).toEqual({});
  });
});
