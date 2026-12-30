import {
  collectionRoutes,
  dashboardRoutes,
  historyRoutes,
  questionRoutes,
  searchRoutes,
  settingsForEveryone,
  settingsRoutes,
  trashRoutes,
} from "@novi/core";
import { accessFor } from "../access/checker.ts";
import { finishedByPage } from "../agents/drafts.ts";
import { RELEASE } from "../db/database.ts";
import { transaction } from "../db/transactions.ts";
import { whileWaited } from "../db/waited.ts";
import type { Router } from "../http/router.ts";
import { audit } from "../services/audit.ts";
import { readBaseMap, readSettings, updateSettings } from "../services/settings.ts";
import type { Services } from "../services.ts";
import { changeReportZone } from "../subscriptions/schedule.ts";
import {
  collectionChildren,
  collectionItems,
  collectionNode,
  collectionTops,
  createCollection,
  getCollection,
  moveCollection,
  restoreCollection,
  trashCollection,
  updateCollection,
} from "./collections.ts";
import { copyDashboard } from "./copies.ts";
import {
  createDashboard,
  createDashboardWith,
  getDashboard,
  moveDashboard,
  saveDashboard,
  setDashboardTrashed,
} from "./dashboards.ts";
import { deleteForGood, previewDeletion } from "./deletion.ts";
import { homeFor } from "./home.ts";
import { recentItems, trashItems } from "./items.ts";
import { previewMove } from "./moves.ts";
import {
  createQuestion,
  getQuestion,
  moveQuestion,
  questionDependents,
  readQuestions,
  setQuestionTrashed,
  updateQuestion,
} from "./questions.ts";
import { search, searchCollections } from "./search.ts";
import {
  listHistory,
  readVersion,
  restoreDashboardVersion,
  restoreQuestionVersion,
} from "./versions.ts";

/** How many recent items a picker leads with. */
const RECENTS = 20;

/** Collections, questions, dashboards, Home, search, recent items, the trash, and instance settings. */
export function registerContentRoutes(router: Router, services: Services): void {
  router.route(collectionRoutes.tree, async ({ subject }) =>
    collectionTops(services, accessFor(services, subject)),
  );
  router.route(collectionRoutes.children, async ({ subject, params, query }) => {
    const part = await collectionChildren(services, accessFor(services, subject), params.id, query);
    return { collections: part.items, nextCursor: part.nextCursor };
  });
  router.route(collectionRoutes.node, async ({ subject, params }) =>
    collectionNode(services, accessFor(services, subject), params.id),
  );
  router.route(collectionRoutes.get, async ({ subject, params }) =>
    getCollection(services, accessFor(services, subject), params.id),
  );
  router.route(collectionRoutes.items, async ({ subject, params, query }) =>
    collectionItems(services, accessFor(services, subject), params.id, query),
  );
  router.route(collectionRoutes.create, async ({ subject, actor, body }) =>
    createCollection(services, accessFor(services, subject), actor, body),
  );
  router.route(collectionRoutes.update, async ({ subject, actor, params, body }) =>
    updateCollection(services, accessFor(services, subject), actor, params.id, body),
  );
  router.route(collectionRoutes.move, async ({ subject, actor, params, body }) =>
    moveCollection(services, accessFor(services, subject), actor, params.id, body),
  );
  router.route(collectionRoutes.trash, async ({ subject, actor, params, body }) =>
    trashCollection(services, accessFor(services, subject), actor, params.id, body.revision),
  );
  router.route(collectionRoutes.restore, async ({ subject, actor, params, body }) =>
    restoreCollection(services, accessFor(services, subject), actor, params.id, body.revision),
  );
  router.route(trashRoutes.list, async ({ subject, query }) =>
    trashItems(services, accessFor(services, subject), query),
  );

  router.route(historyRoutes.list, ({ subject, params, query }) =>
    listHistory(services, accessFor(services, subject), params, query),
  );
  router.route(historyRoutes.get, ({ subject, params }) =>
    readVersion(services, accessFor(services, subject), params, params.version),
  );
  router.route(questionRoutes.restoreVersion, ({ subject, params, actor, body }) =>
    restoreQuestionVersion(services, accessFor(services, subject), actor, params.id, body),
  );
  router.route(dashboardRoutes.restoreVersion, ({ subject, params, actor, body }) =>
    restoreDashboardVersion(services, accessFor(services, subject), actor, params.id, body),
  );

  // A save from an agent's draft finishes it in the save's transaction (`finishedByPage`).
  router.route(questionRoutes.create, async ({ subject, actor, body: { draftId, ...body } }) =>
    createQuestion(services, accessFor(services, subject), actor, body, {
      draft: finishedByPage(services, subject, "question", draftId),
    }),
  );
  router.route(questionRoutes.get, async ({ subject, params }) =>
    getQuestion(services, accessFor(services, subject), subject, params.id),
  );
  router.route(questionRoutes.read, async ({ subject, body }) => ({
    questions: (await readQuestions(services, accessFor(services, subject), body.ids)).map(
      (read) => ("error" in read ? { id: read.id, ...read.error.toBody() } : read),
    ),
  }));
  router.route(questionRoutes.dependents, async ({ subject, params }) =>
    questionDependents(services, accessFor(services, subject), params.id),
  );
  router.route(
    questionRoutes.update,
    async ({ subject, actor, params, body: { draftId, ...body } }) =>
      updateQuestion(services, accessFor(services, subject), actor, params.id, body, {
        draft: finishedByPage(services, subject, "question", draftId),
      }),
  );
  router.route(questionRoutes.move, async ({ subject, actor, params, body }) =>
    moveQuestion(services, accessFor(services, subject), actor, params.id, body),
  );
  router.route(questionRoutes.trash, async ({ subject, actor, params, body }) =>
    setQuestionTrashed(
      services,
      accessFor(services, subject),
      actor,
      params.id,
      body.revision,
      true,
    ),
  );
  router.route(questionRoutes.restore, async ({ subject, actor, params, body }) =>
    setQuestionTrashed(
      services,
      accessFor(services, subject),
      actor,
      params.id,
      body.revision,
      false,
    ),
  );

  router.route(dashboardRoutes.create, async ({ subject, actor, body }) => {
    const checker = accessFor(services, subject);
    if (!("cards" in body)) return createDashboard(services, checker, actor, body);
    const { draftId, ...document } = body;
    return createDashboardWith(services, checker, actor, document, {
      draft: finishedByPage(services, subject, "dashboard", draftId),
    });
  });
  router.route(dashboardRoutes.get, async ({ subject, params }) =>
    getDashboard(services, accessFor(services, subject), subject, params.id),
  );
  router.route(
    dashboardRoutes.save,
    async ({ subject, actor, params, body: { draftId, ...document } }) =>
      saveDashboard(services, accessFor(services, subject), actor, params.id, document, {
        draft: finishedByPage(services, subject, "dashboard", draftId),
      }),
  );
  router.route(dashboardRoutes.copy, async ({ subject, actor, params, body }) =>
    copyDashboard(services, accessFor(services, subject), actor, params.id, body),
  );
  for (const [kind, routes] of [
    ["collection", collectionRoutes],
    ["question", questionRoutes],
    ["dashboard", dashboardRoutes],
  ] as const) {
    router.route(routes.movePreview, async ({ subject, actor, params, query }) =>
      previewMove(services, accessFor(services, subject), actor, kind, params.id, query.to),
    );
    router.route(routes.deletePreview, async ({ subject, params }) =>
      previewDeletion(services, accessFor(services, subject), kind, params.id),
    );
    router.route(routes.delete, async ({ subject, actor, params, body }) => {
      await deleteForGood(services, accessFor(services, subject), actor, kind, params.id, body);
      return { ok: true as const };
    });
  }
  router.route(dashboardRoutes.move, async ({ subject, actor, params, body }) =>
    moveDashboard(services, accessFor(services, subject), actor, params.id, body),
  );
  router.route(dashboardRoutes.trash, async ({ subject, actor, params, body }) =>
    setDashboardTrashed(
      services,
      accessFor(services, subject),
      actor,
      params.id,
      body.revision,
      true,
    ),
  );
  router.route(dashboardRoutes.restore, async ({ subject, actor, params, body }) =>
    setDashboardTrashed(
      services,
      accessFor(services, subject),
      actor,
      params.id,
      body.revision,
      false,
    ),
  );

  router.route(searchRoutes.home, async ({ subject, c }) => {
    const waited = whileWaited(services, c.req.raw.signal);
    return homeFor(waited, accessFor(waited, subject), subject.userId);
  });
  router.route(searchRoutes.search, async ({ subject, query, c }) => {
    const waited = whileWaited(services, c.req.raw.signal);
    return search(waited, accessFor(waited, subject), query);
  });
  router.route(searchRoutes.collections, async ({ subject, query, c }) => {
    const waited = whileWaited(services, c.req.raw.signal);
    const part = await searchCollections(waited, accessFor(waited, subject), query);
    return { collections: part.items, nextCursor: part.nextCursor };
  });
  router.route(searchRoutes.recents, async ({ subject, query }) => ({
    items: await recentItems(services, accessFor(services, subject), subject.userId, {
      ...query,
      limit: RECENTS,
    }),
  }));

  // The limits a page says, from what this server holds runs to.
  const limits = () => {
    const held = services.pipeline.limits;
    return {
      downloadRows: held.downloadMaxRows,
      downloadBytes: held.downloadMaxBytes,
      downloadRowBytes: held.downloadMaxRowBytes,
      downloadMs: held.downloadTimeoutMs,
      combineValues: held.combineValues,
    };
  };
  router.publicRoute(settingsRoutes.baseMap, async () => ({
    baseMap: await readBaseMap(services.db, services.config),
  }));
  router.route(settingsRoutes.get, async () =>
    settingsForEveryone(await readSettings(services.db, limits())),
  );
  router.route(settingsRoutes.administer, async () => readSettings(services.db, limits()));
  router.route(settingsRoutes.release, async () => ({ release: RELEASE }));
  router.route(settingsRoutes.update, async ({ subject, actor, body, c }) => {
    await transaction(services.db, async (tx) => {
      const at = services.clock.now();
      const changed = await updateSettings(tx, services.config, new URL(c.req.url), body, {
        userId: subject.userId,
        at,
      });
      if (body.reportTimeZone && changed.some((c) => c.setting === "reportTimeZone"))
        await changeReportZone(services, tx);
      await audit(services, tx, actor, {
        action: "settings.update",
        entityType: "settings",
        entityId: null,
        details: { changed },
      });
    });
    return readSettings(services.db, limits());
  });
}
