import type { Engine, FormControl, Json } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENGINES } from "./engines.ts";
import { FakeNovi, openApp } from "./harness.tsx";

/**
 * Every engine's connection form, rendered by the one generic renderer and
 * filled in as a person would: each control found by its label, given a
 * value of its kind, and sent to the server's test exactly as given. The
 * renderer is the same for all, so only the made-up engine's form, which
 * has every kind of control, is typed key by key; the others are pasted.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

/** An engine this web app has never seen, with every kind of control. */
const NEWCOMER: Engine = {
  id: "newcomer",
  displayName: "Newcomer DB",
  capabilities: {
    structured: true,
    native: true,
    schemas: true,
    foreignKeys: false,
    cancellation: "abandon",
    readOnly: "none",
    binds: true,
    limits: { time: false, rows: false, bytes: false, read: false },
    billsByRead: false,
    resumesListing: true,
  },
  languages: [{ id: "sql", displayName: "SQL" }],
  form: {
    sections: [
      {
        title: "Where it is",
        description: "A made-up engine, to show forms need no code of their own.",
        controls: [
          {
            kind: "text",
            key: "account",
            label: "Account id",
            required: true,
            help: "Where to find it: your settings page.",
          },
          { kind: "secret", key: "apiKey", label: "API key", required: true },
          {
            kind: "choice",
            key: "region",
            label: "Region",
            options: ["eu-1", "eu-2", "us-1", "us-2", "ap-1"].map((value) => ({
              value,
              label: value,
            })),
          },
          { kind: "toggle", key: "useProxy", label: "Use a proxy", default: false },
          {
            kind: "text",
            key: "proxyUrl",
            label: "Proxy address",
            visibleWhen: { key: "useProxy", in: [true] },
          },
          { kind: "secret", key: "privateKey", label: "Private key", multiline: true },
          {
            kind: "number",
            key: "timeoutSeconds",
            label: "Time limit (seconds)",
            min: 1,
            max: 600,
            advanced: true,
          },
        ],
      },
    ],
  },
};

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A control's name: its label, and "Optional" when the form says so. */
const labelled = (label: string) => new RegExp(`^${escapeRegExp(label)}(\\s*Optional)?$`);

/** The choice another control waits for, so filling in the form shows it. */
function wantedValue(control: FormControl, all: FormControl[]): Json | undefined {
  const dependent = all.find((other) => other.visibleWhen?.key === control.key);
  return dependent?.visibleWhen?.in[0];
}

type User = ReturnType<typeof userEvent.setup>;
/** Puts `text` in a box: key by key, or pasted. */
type Write = (user: User, box: HTMLElement, text: string) => Promise<void>;
const typed: Write = (user, box, text) => user.type(box, text);
const pasted: Write = async (user, box, text) => {
  await user.click(box);
  await user.paste(text);
};

/**
 * Fills one control as a person would and returns the value the form
 * should send for it.
 */
async function fill(
  user: User,
  control: FormControl,
  all: FormControl[],
  write: Write,
): Promise<Json> {
  switch (control.kind) {
    case "listed": {
      await user.click(screen.getByRole("combobox", { name: labelled(control.label) }));
      const name = `value-${control.key}`;
      await write(user, screen.getByRole("combobox", { name: "Search or type a name" }), name);
      await user.keyboard("{Enter}");
      if (!control.detailLabel) return name;
      await write(
        user,
        screen.getByRole("textbox", { name: `${control.detailLabel} · ${name}` }),
        "type",
      );
      return `${name}: type`;
    }
    case "text":
    case "secret": {
      const box = screen.getByLabelText(labelled(control.label));
      const text = control.multiline ? `line one ${control.key}\nline two` : `value-${control.key}`;
      await user.clear(box);
      await write(user, box, text);
      return text;
    }
    case "number": {
      const box = screen.getByRole("spinbutton", { name: labelled(control.label) });
      const value = control.min ?? 3;
      await user.clear(box);
      await write(user, box, String(value));
      return value;
    }
    case "toggle": {
      const wanted = wantedValue(control, all);
      const on = wanted === undefined ? true : wanted === true;
      // A switch's help is part of its label.
      const box = screen.getByRole("switch", {
        name: new RegExp(
          `^${escapeRegExp([control.label, control.help].filter(Boolean).join(" "))}$`,
        ),
      });
      if ((box as HTMLInputElement).checked !== on) await user.click(box);
      return on;
    }
    case "choice": {
      const wanted = wantedValue(control, all);
      const option =
        control.options.find((candidate) => candidate.value === wanted) ?? control.options.at(-1);
      if (!option) throw new Error(`${control.key} has no options`);
      if (control.options.length <= 4) {
        const group = screen.getByRole("group", { name: labelled(control.label) });
        await user.click(within(group).getByRole("radio", { name: labelled(option.label) }));
      } else {
        await user.click(screen.getByRole("combobox", { name: labelled(control.label) }));
        await user.click(await screen.findByRole("option", { name: option.label }));
      }
      return option.value;
    }
  }
}

const connectable = [...ENGINES, NEWCOMER].filter((each) => !each.synced?.managedFiles);
describe.each(connectable.map((each) => [each.displayName, each] as const))(
  "the %s form",
  (_, engine) => {
    it("labels every control, its help under it, and is filled in by label and tested as given", async () => {
      const user = userEvent.setup();
      const api = new FakeNovi();
      api.engines = [...ENGINES, NEWCOMER];
      openApp(`/admin/datasources/new?engine=${engine.id}`, api);
      await user.type(await screen.findByRole("textbox", { name: "Name" }), "Test source");

      // Advanced controls wait behind their disclosure until asked for.
      const advanced = engine.form.sections.flatMap((section) =>
        section.controls.filter((control) => control.advanced),
      );
      for (const control of advanced) {
        expect(screen.queryByLabelText(labelled(control.label))).toBeNull();
      }
      for (const toggle of screen.queryAllByRole("button", { name: "Advanced options" })) {
        await user.click(toggle);
      }
      for (const section of engine.form.sections) {
        if (section.title)
          expect(screen.getByRole("heading", { name: section.title })).toBeTruthy();
        if (section.description) expect(screen.getByText(section.description)).toBeTruthy();
        for (const control of section.controls) {
          if (control.visibleWhen || !control.help) continue;
          expect(screen.getByText(control.help)).toBeTruthy();
        }
      }

      const all = engine.form.sections.flatMap((section) => section.controls);
      const expected: Record<string, Json> = {};
      /** What a control holds now: what was filled in, or its default. */
      const holds = (key: string): Json | undefined => {
        if (key in expected) return expected[key];
        const control = all.find((each) => each.key === key);
        return control && "default" in control ? control.default : undefined;
      };
      for (const control of all) {
        const waitsFor = control.visibleWhen;
        if (waitsFor && !waitsFor.in.some((value) => value === holds(waitsFor.key))) {
          // It waits for another choice (the other way of signing in): hidden, and not sent.
          expect(screen.queryByLabelText(labelled(control.label))).toBeNull();
          continue;
        }
        expected[control.key] = await fill(
          user,
          control,
          all,
          engine === NEWCOMER ? typed : pasted,
        );
      }

      await user.click(screen.getByRole("button", { name: "Test connection" }));
      await waitFor(() => expect(api.callsTo("POST", /test$/)).toHaveLength(1));
      expect(api.callsTo("POST", /test$/)[0]?.body).toEqual({
        engine: engine.id,
        settings: expected,
      });
      expect(await screen.findByText("Engine 1.0")).toBeTruthy();
    });
  },
);

describe("an engine the web app has never seen", () => {
  it("is offered with the others, its form drawn from what the server sends", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    api.engines = [...ENGINES, NEWCOMER];
    openApp("/admin/datasources/new", api);
    await user.click(await screen.findByRole("link", { name: /^Newcomer DB/ }));
    expect(await screen.findByRole("heading", { name: "Where it is" })).toBeTruthy();
    // Its capabilities say it cannot be made to only read, so the form asks for an account that can only read.
    expect(screen.getByText("Give Novi an account that can only read.")).toBeTruthy();
    // Required controls, a secret among them, are marked when left empty.
    await user.type(screen.getByRole("textbox", { name: "Name" }), "New");
    await user.click(screen.getByRole("button", { name: "Test connection" }));
    expect(screen.getByLabelText(/^Account id/).getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByLabelText(/^API key/).getAttribute("aria-invalid")).toBe("true");
    expect(api.callsTo("POST", /test$/)).toHaveLength(0);
  });
});
