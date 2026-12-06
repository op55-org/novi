import { call, col, lit, type Me } from "@novi/core";
import { addFilter } from "@novi/query";
import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { draftAddress, draftOf } from "../../src/features/questions/draft.ts";
import { me } from "../admin/harness.tsx";
import { column, resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { metadata, ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion } from "./harness.tsx";

/**
 * A draft belongs to the session that made it, as its revision belongs to
 * it: after one person signs out and another signs in on the same browser,
 * going back to the first one's draft opens nothing of it, and says
 * nothing of it.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const SECRET = "PRIVATE-ANA-PLAN";

const mia: Me = {
  ...me(false),
  user: {
    ...me(false).user,
    id: "01a24000-0000-7000-8000-0000000000a2",
    email: "mia@example.com",
    name: "Mia",
    personalCollectionId: "01a24000-0000-7000-8000-0000000000a3",
  },
};

describe("a draft after its session ended", () => {
  useBoxes(1200, 800);

  it("is not opened for the next person who goes back to it, and nothing says it was there", async () => {
    const api = new FakeQuestionApi();
    api.answer = () => resultOf([column("count", "Count", "aggregation", "integer")], [[3]]);
    const tab = openQuestion(api, "/question/new");
    await screen.findByRole("heading", { name: "New question" });

    // Ana's unsaved question, made and named in the address as the page does.
    const planned = addFilter(ordersQuery(), 0, call("=", [col("status"), lit(SECRET)]), {
      metadata: metadata.provider,
    }).query;
    await act(() =>
      tab.app.router().navigate({
        to: "/question/new",
        search: { q: draftAddress(tab.app.keep(), draftOf(planned)) },
      }),
    );
    expect(await screen.findByText(new RegExp(SECRET))).toBeDefined();

    // She leaves it, and signs out; Mia signs in on the same browser.
    await act(() => tab.app.router().navigate({ to: "/question/new", search: {} }));
    await screen.findByRole("heading", { name: "New question" });
    api.person = null;
    await act(() => tab.app.session.signedOut());
    api.person = mia;
    await act(() => tab.app.session.signedIn(mia, "/question/new"));
    await screen.findByRole("heading", { name: "New question" });

    // Mia goes back to where Ana's draft was.
    const before = api.runs.length;
    act(() => tab.app.router().history.back());
    await waitFor(() => expect((tab.app.location().search as { q?: string }).q).toBeUndefined());
    expect(screen.getByRole("heading", { name: "New question" })).toBeDefined();
    expect(screen.queryByText(new RegExp(SECRET))).toBeNull();
    expect(screen.queryByText("This unsaved question is not here.")).toBeNull();
    expect(JSON.stringify(Object.entries(sessionStorage))).not.toContain(SECRET);
    await act(() => new Promise((done) => setTimeout(done, 300)));
    expect(JSON.stringify(api.runs.slice(before))).not.toContain(SECRET);
  });
});
