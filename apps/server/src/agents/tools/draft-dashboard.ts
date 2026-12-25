import { draftDashboardInput, draftDashboardOutput } from "@novi/core";
import { draftingChecker } from "../../access/checker.ts";
import { checkDashboardSave } from "../../content/dashboards.ts";
import { saveDraft } from "../drafts.ts";
import { defineTool } from "../registry.ts";

/** Saves a draft of a dashboard, with the questions that belong to it, for the person to open. */
export const draftDashboard = defineTool({
  name: "draft_dashboard",
  title: "Draft a dashboard",
  description:
    "Saves a draft of a dashboard (its name, filters, tabs, and cards on a 24-column grid, with the questions that belong to it), new or replacing a saved one at the revision read, after checking it as saving it would. Cards, tabs, and new questions take ids you make (UUIDs). A question card shows a saved question the person may see, or one of the draft's own questions. Nothing is saved for anyone to see: answer the person with the draft's link, which opens it in the dashboard's editor as unsaved changes. A person may have 100 drafts they have not opened; one nobody opens for 30 days is removed.",
  scope: "drafts:write",
  discloses: "metadata",
  effects: { readOnly: false, idempotent: false },
  input: draftDashboardInput,
  output: draftDashboardOutput,
  // Those it makes: one the dashboard holds already may be kept as it was, which composes nothing.
  composes: (input) =>
    (input.questions ?? []).filter((each) => each.revision === undefined).map((each) => each.query),
  async handler(context, input) {
    const { services, subject } = context;
    const checker = draftingChecker(services, context.checker);
    const document = {
      name: input.name,
      description: input.description ?? null,
      parameters: input.filters ?? [],
      tabs: input.tabs ?? [],
      cards: input.cards,
      questions: input.questions ?? [],
    };
    await checkDashboardSave(
      services,
      checker,
      input.replaces
        ? { id: input.replaces.dashboardId }
        : { collectionId: input.collectionId ?? subject.personalCollectionId },
      document,
    );
    const draft = await saveDraft(
      context,
      { kind: "dashboard", document },
      input.replaces ? { id: input.replaces.dashboardId, revision: input.replaces.revision } : null,
      input.replaces ? null : (input.collectionId ?? null),
    );
    return {
      draft,
      note: "Saved as a draft for the person, and for no one else. Give them the link to open it.",
    };
  },
});
