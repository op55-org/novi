import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { openApp } from "../harness.tsx";
import { warehouse } from "./helpers.ts";

/** Administrators are found by name among the groups, on both permissions pages. */

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  ["/admin/permissions", "Groups on Warehouse"],
  ["/admin/permissions/collections", "Groups on collections"],
])("finds administrators by name on %s, and only then in a search", async (path, label) => {
  const user = userEvent.setup();
  const { api } = warehouse();
  for (const name of ["Finance", "Legal", "Marketing", "Operations", "Research", "Sales"]) {
    api.group(name);
  }
  openApp(path, api);
  const list = await screen.findByRole("list", { name: label });
  const shown = () =>
    [...list.querySelectorAll(".perm-group__name")].map((name) => name.textContent);
  expect(shown()).toHaveLength(10);
  expect(shown().at(-1)).toBe("Administrators");
  const search = screen.getByRole("searchbox", { name: "Search groups" });
  await user.type(search, "admin");
  await waitFor(() => expect(shown()).toEqual(["Administrators"]));
  await user.clear(search);
  await user.type(search, "le");
  await waitFor(() => expect(shown()).toEqual(["Legal", "Sales"]));
});
