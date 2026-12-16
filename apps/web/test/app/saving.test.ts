import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useOneAtATime, useSubmit } from "../../src/app/saving.tsx";

it("a submit callback kept by a dialog cannot start a request after its screen closes", async () => {
  const screen = renderHook(useSubmit);
  const { run } = screen.result.current;
  screen.unmount();
  const send = vi.fn(async () => "saved");
  await run(send, { done: vi.fn() });
  expect(send).not.toHaveBeenCalled();
});

it("a per-item save cannot start from a callback kept past the life of its row", async () => {
  const row = renderHook(() => useOneAtATime<string>());
  const { run } = row.result.current;
  row.unmount();
  const send = vi.fn(async () => "saved");
  await run("item", send);
  expect(send).not.toHaveBeenCalled();
});
