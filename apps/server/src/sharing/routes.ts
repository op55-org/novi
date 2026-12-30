import { publicLinkRoutes as links, visitorRoutes } from "@novi/core";
import {
  checkPublicLink,
  mayManageLinks,
  openPublicLink,
  publicSettings,
  requireLinks,
} from "../access/public-links.ts";
import type { PublicHandlerContext, Router } from "../http/router.ts";
import type { Services } from "../services.ts";
import { configure, linkAddress, listLinks, preview, publish, stop } from "./manage.ts";
import { publicPage, publicRun, publicValues } from "./visit.ts";

/** The two surfaces use separate credentials. A visitor request has no session, even when sent with a cookie. */
export function registerSharing(router: Router, services: Services) {
  router.route(links.allowed, async ({ subject }) => ({
    allowed: mayManageLinks(subject, "make", (await publicSettings(services.db)).enabled),
  }));
  router.route(links.settings, ({ subject }) => requireLinks(services.db, subject, "switch"));
  router.route(links.configure, ({ actor, body }) => configure(services, actor, body));
  router.route(links.list, ({ subject, query }) =>
    listLinks(services, subject, query.kind ? { kind: query.kind, id: query.id } : undefined),
  );
  router.route(links.preview, ({ c, subject, body }) =>
    preview(services, subject, body, c.req.raw.signal, body.linkId, body.reviewValues),
  );
  router.route(links.make, async ({ c, actor, body }) => {
    const { id, reference } = await publish(services, actor, c.req.raw.signal, {
      action: "make",
      input: body,
    });
    return { id, reference };
  });
  router.route(links.address, ({ subject, params }) => linkAddress(services, subject, params.id));
  for (const action of ["publish", "take-over"] as const) {
    router.route(
      action === "publish" ? links.publish : links.takeOver,
      async ({ c, actor, params, body }) => {
        await publish(services, actor, c.req.raw.signal, { action, id: params.id, input: body });
        return { ok: true as const };
      },
    );
  }
  router.route(links.stop, ({ actor, body, params }) =>
    stop(services, actor, params.id, body.linkRevision),
  );
  const visit = ({
    c,
    request,
  }: Pick<PublicHandlerContext<typeof visitorRoutes.page>, "c" | "request">) =>
    openPublicLink(services, c.req.header("x-novi-link") ?? "", request.ipAddress);
  router.publicRoute(visitorRoutes.page, async (ctx) => publicPage(services, await visit(ctx)), {
    session: false,
  });
  const beforeBody = async (c: PublicHandlerContext<typeof visitorRoutes.run>["c"]) => {
    await checkPublicLink(services, c.req.header("x-novi-link") ?? "", c.get("request").ipAddress);
  };
  router.publicRoute(
    visitorRoutes.run,
    async (ctx) => publicRun(services, await visit(ctx), ctx.body, ctx.c.req.raw.signal),
    { session: false, beforeBody },
  );
  router.publicRoute(
    visitorRoutes.values,
    async (ctx) => publicValues(services, await visit(ctx), ctx.body, ctx.c.req.raw.signal),
    { session: false, beforeBody },
  );
}
