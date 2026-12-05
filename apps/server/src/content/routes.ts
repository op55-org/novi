import {
  collectionRoutes,
  dashboardRoutes,
  questionRoutes,
  searchRoutes,
  settingsRoutes,
  trashRoutes,
} from "@novi/core";
import { accessFor } from "../access/checker.ts";
import type { Router } from "../http/router.ts";
import { audit } from "../services/audit.ts";
import { readInstanceSettings, writeInstanceSettings } from "../services/settings.ts";
import type { Services } from "../services.ts";
import {
  collectionItems,
  collectionTree,
  createCollection,
  getCollection,
  moveCollection,
  restoreCollection,
  trashCollection,
  updateCollection,
} from "./collections.ts";
import {
  createDashboard,
  describeDashboard,
  getDashboard,
  moveDashboard,
  saveDashboard,
  setDashboardTrashed,
} from "./dashboards.ts";
import { recentItems, trashItems } from "./items.ts";
import {
  createQuestion,
  describeQuestion,
  getQuestion,
  moveQuestion,
  setQuestionTrashed,
  updateQuestion,
} from "./questions.ts";
import { search } from "./search.ts";

/** Collections, questions, dashboards, search, recent items, the trash, and instance settings. */
export function registerContentRoutes(router: Router, services: Services): void {
  const ok = { ok: true as const };

  router.route(collectionRoutes.tree, async ({ subject }) => ({
    collections: await collectionTree(services, accessFor(services, subject), subject),
  }));
  router.route(collectionRoutes.get, async ({ subject, params }) =>
    getCollection(services, accessFor(services, subject), subject, params.id),
  );
  router.route(collectionRoutes.items, async ({ subject, params }) => ({
    items: await collectionItems(services, accessFor(services, subject), params.id),
  }));
  router.route(collectionRoutes.create, async ({ subject, actor, body }) =>
    createCollection(services, accessFor(services, subject), actor, body),
  );
  router.route(collectionRoutes.update, async ({ subject, actor, params, body }) =>
    updateCollection(services, accessFor(services, subject), actor, params.id, body),
  );
  router.route(collectionRoutes.move, async ({ subject, actor, params, body }) =>
    moveCollection(services, accessFor(services, subject), actor, params.id, body.parentId),
  );
  router.route(collectionRoutes.trash, async ({ subject, actor, params }) => {
    await trashCollection(services, accessFor(services, subject), actor, params.id);
    return ok;
  });
  router.route(collectionRoutes.restore, async ({ subject, actor, params }) =>
    restoreCollection(services, accessFor(services, subject), actor, params.id),
  );
  router.route(trashRoutes.list, async ({ subject }) => ({
    items: await trashItems(services, accessFor(services, subject)),
  }));

  router.route(questionRoutes.create, async ({ subject, actor, body }) =>
    createQuestion(services, accessFor(services, subject), actor, body),
  );
  router.route(questionRoutes.get, async ({ subject, params }) =>
    getQuestion(services, accessFor(services, subject), subject, params.id),
  );
  router.route(questionRoutes.update, async ({ subject, actor, params, body }) =>
    updateQuestion(services, accessFor(services, subject), actor, params.id, body),
  );
  router.route(questionRoutes.move, async ({ subject, actor, params, body }) =>
    moveQuestion(services, accessFor(services, subject), actor, params.id, body.collectionId),
  );
  router.route(questionRoutes.trash, async ({ subject, actor, params }) => {
    await setQuestionTrashed(services, accessFor(services, subject), actor, params.id, true);
    return ok;
  });
  router.route(questionRoutes.restore, async ({ subject, actor, params }) => {
    const row = await setQuestionTrashed(
      services,
      accessFor(services, subject),
      actor,
      params.id,
      false,
    );
    return describeQuestion(services, accessFor(services, subject), row);
  });

  router.route(dashboardRoutes.create, async ({ subject, actor, body }) =>
    createDashboard(services, accessFor(services, subject), actor, body),
  );
  router.route(dashboardRoutes.get, async ({ subject, params }) =>
    getDashboard(services, accessFor(services, subject), subject, params.id),
  );
  router.route(dashboardRoutes.save, async ({ subject, actor, params, body }) =>
    saveDashboard(services, accessFor(services, subject), actor, params.id, body),
  );
  router.route(dashboardRoutes.move, async ({ subject, actor, params, body }) =>
    moveDashboard(services, accessFor(services, subject), actor, params.id, body.collectionId),
  );
  router.route(dashboardRoutes.trash, async ({ subject, actor, params }) => {
    await setDashboardTrashed(services, accessFor(services, subject), actor, params.id, true);
    return ok;
  });
  router.route(dashboardRoutes.restore, async ({ subject, actor, params }) => {
    const row = await setDashboardTrashed(
      services,
      accessFor(services, subject),
      actor,
      params.id,
      false,
    );
    return describeDashboard(services, accessFor(services, subject), row);
  });

  router.route(searchRoutes.search, async ({ subject, query }) => ({
    items: await search(services, accessFor(services, subject), query),
  }));
  router.route(searchRoutes.recents, async ({ subject }) => ({
    items: await recentItems(services, accessFor(services, subject), subject.userId),
  }));

  router.route(settingsRoutes.get, async () => readInstanceSettings(services.db));
  router.route(settingsRoutes.update, async ({ subject, actor, body }) => {
    await services.db.transaction(async (tx) => {
      await writeInstanceSettings(tx, body, { userId: subject.userId, at: services.clock.now() });
      await audit(services, tx, actor, {
        action: "settings.update",
        entityType: "settings",
        entityId: null,
        details: { changed: Object.keys(body) },
      });
    });
    return readInstanceSettings(services.db);
  });
}
