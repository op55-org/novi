/**
 * The parts of the app each page has its reader use, by the folders of the
 * app's features (`questions`, `admin/people`) and, for words the packages
 * and the server give the app, those (`viz`, `server`). A control a page
 * names is one of theirs, or of what stands around every screen: a real
 * one of another screen is a step that cannot be taken.
 *
 * A page of the guide goes by its address there; `running.md` by its
 * sections, of which those that name no control need no line.
 */
const READING = ["questions", "visualization", "viz"];

export const AREAS: Readonly<Record<string, readonly string[]>> = {
  "guide/README.md": ["auth"],
  "guide/account/agents.md": ["account", "connect"],
  "guide/account/signing-in.md": ["account", "auth"],
  "guide/account/your-account.md": ["account"],
  "guide/admin/access-examples.md": [
    "admin/permissions",
    "admin/people",
    "admin/data-model",
    "admin/datasources",
    "collections",
  ],
  "guide/admin/activity.md": ["admin/activity"],
  "guide/admin/data-model.md": ["admin/data-model"],
  "guide/admin/data-sources.md": ["admin/datasources"],
  "guide/admin/first-steps.md": ["admin/datasources", "admin/permissions"],
  "guide/admin/groups.md": ["admin/groups"],
  "guide/admin/people.md": ["admin/people", "admin/permissions"],
  "guide/admin/permissions.md": ["admin/permissions"],
  "guide/admin/settings.md": ["admin/settings", "admin/datasources"],
  "guide/dashboards/build.md": ["dashboards"],
  "guide/dashboards/filters.md": ["dashboards", "query"],
  "guide/dashboards/read.md": ["dashboards", "visualization", "runs"],
  "guide/dashboards/subscriptions.md": ["subscriptions", "questions", "dashboards"],
  "guide/questions/build-a-question.md": ["questions", "query", "filters"],
  "guide/questions/chart-settings.md": [...READING, "dashboards"],
  "guide/questions/charts.md": READING,
  "guide/questions/download.md": [...READING, "query", "runs"],
  "guide/questions/first-question.md": ["questions", "query", "visualization", "dashboards"],
  "guide/questions/formulas.md": ["questions", "query"],
  "guide/questions/look-into-a-value.md": ["drills"],
  "guide/questions/more-data.md": ["questions"],
  "guide/questions/questions-on-questions.md": ["questions", "query"],
  "guide/questions/read-an-answer.md": [...READING, "runs"],
  "guide/questions/upload-a-file.md": ["uploads", "browse"],
  "guide/share/collections.md": ["collections", "home", "questions"],
  "guide/share/history.md": ["history", "questions", "dashboards"],
  "guide/share/who-sees-what.md": ["collections", "account"],
  "guide/share/with-others.md": ["collections", "questions", "dashboards"],
  "guide/sql/editor.md": ["questions"],
  "guide/sql/reuse.md": ["questions"],
  "guide/sql/variables.md": ["questions"],
  "running.md#with-postgresql": ["account", "admin/datasources"],
  "running.md#what-data-sources-may-reach": ["admin/settings"],
  "running.md#connecting-data-sources": [
    "connectors",
    "uploads",
    "admin/permissions",
    "admin/datasources",
    "questions",
  ],
  "running.md#single-sign-on": [
    "admin/sign-in",
    "server",
    "admin/people",
    "admin/public-links",
    "collections",
  ],
  "running.md#email-and-subscriptions": ["subscriptions", "server", "admin/people"],
  "running.md#public-links": ["collections", "dashboards", "admin/public-links", "public"],
  "running.md#agents": ["account", "connect", "admin/agents", "admin/people"],
  "running.md#new-versions": ["admin/data-model"],
  "running.md#backups": [
    "account",
    "admin/people",
    "admin/agents",
    "admin/public-links",
    "collections",
    "admin/datasources",
  ],
  "running.md#deleting-for-good": ["admin/settings", "admin/people"],
  "running.md#on-aws": ["uploads", "questions"],
};
