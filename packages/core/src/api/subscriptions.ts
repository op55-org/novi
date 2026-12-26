import { z } from "zod";
import { formSpecSchema, formValueSchema, secretStateSchema } from "../form.ts";
import { idSchema } from "../ids.ts";
import { parameterValuesSchema } from "../query.ts";
import { defineRoute } from "../route.ts";
import { scheduleSchema } from "../schedule.ts";
import { idParamsSchema, instantSchema, okSchema, partQueryShape, partShape } from "./common.ts";
import { historyTargetSchema } from "./history.ts";

/** Installation limits, shared by the editor, scheduler and delivery worker. */
export const REPORT_LIMITS = {
  recipients: 100,
  subscriptions: 25,
  cards: 20,
  perMinute: 120,
  /** Reports one person may send by hand in an hour, across every subscription. */
  byHandPerHour: 10,
  durationMs: 15 * 60_000,
  lateMs: 6 * 60 * 60_000,
  tableRows: 10,
  csvBytes: 5 * 1024 * 1024,
  messageBytes: 10 * 1024 * 1024,
  failures: 5,
} as const;
const revision = z.int().nonnegative();
const channel = z.string().min(1).max(64);
const label = z.strictObject({ id: z.string(), name: z.string() });
const channelSettings = label.extend({
  form: formSpecSchema,
  revision,
  value: formValueSchema,
  /** Whether each saved secret can be read, by its setting's key. */
  secrets: z.record(z.string(), secretStateSchema),
  resetOn: z.array(z.string()),
  /** Whether reports can go out by it: tested settings are saved, and this server can read them all. */
  ready: z.boolean(),
});
/** Public settings and names alone of secrets that have been set. */
export type ChannelSettings = z.infer<typeof channelSettings>;
/** Stored settings hold only encrypted secret values. */
export const channelDocument = z.strictObject({
  version: z.literal(1),
  value: formValueSchema,
  secrets: z.record(z.string(), z.string()),
});
/** The item is always read live. Groups are expanded for each sending. */
export const subscriptionSpec = z.strictObject({
  version: z.literal(1),
  channel,
  item: historyTargetSchema,
  tabId: idSchema.nullable(),
  parameters: parameterValuesSchema,
  schedule: scheduleSchema,
  people: z.array(idSchema).max(REPORT_LIMITS.recipients),
  groups: z.array(idSchema).max(REPORT_LIMITS.recipients),
  csv: z.boolean(),
});
/** A subscription as chosen by its owner. */
export type SubscriptionSpec = z.infer<typeof subscriptionSpec>;
const row = z.strictObject({
  id: idSchema,
  revision,
  item: historyTargetSchema,
  name: z.string(),
  /** The dashboard's tab it sends, where the reader may open the dashboard and it still has the tab. */
  tab: z.string().nullable(),
  owner: label,
  schedule: scheduleSchema,
  recipients: z.int(),
  lastAt: instantSchema.nullable(),
  result: z.string().nullable(),
  paused: z.string().nullable(),
  canResume: z.boolean(),
  running: z.boolean(),
  manage: z.boolean(),
  receiving: z.boolean(),
  stopped: z.boolean(),
  editable: z.boolean(),
  ready: z.boolean(),
});
/** An account or administration row. Only managers can receive the definition. */
export type SubscriptionRow = z.infer<typeof row>;
/** What saving a schedule leads to. `due` says that a report goes at once, before the one at `nextAt`. */
const foreseen = z.strictObject({ nextAt: instantSchema, zone: z.string(), due: z.boolean() });
const options = z.strictObject({
  channels: z.array(label),
  others: z.boolean(),
  zone: z.string(),
  failure: z.string().nullable(),
});
/** Choices offered when subscribing to one item. */
export type SubscriptionOptions = z.infer<typeof options>;
/** Commands act on exactly one revision. */
export const subscriptionCommand = z.enum(["send", "pause", "resume", "stop", "leave", "join"]);
/** Operations on channels, schedules and individual recipients. */
export const subscriptionRoutes = {
  channels: defineRoute({
    method: "GET",
    path: "/api/v1/channels",
    access: "admin",
    response: z.array(channelSettings),
    summary: "Delivery settings, without their secrets.",
  }),
  test: defineRoute({
    method: "POST",
    path: "/api/v1/channels/test",
    access: "admin",
    body: z.strictObject({ id: channel, revision, value: formValueSchema }),
    response: channelSettings,
    summary: "Send a test to yourself and save the settings if it passes.",
  }),
  status: defineRoute({
    method: "GET",
    path: "/api/v1/subscriptions/status",
    response: z.strictObject({ ready: z.boolean(), failed: z.array(historyTargetSchema) }),
    summary: "Whether delivery is ready and which of your items failed to send.",
  }),
  options: defineRoute({
    method: "POST",
    path: "/api/v1/subscriptions/options",
    body: historyTargetSchema,
    response: options,
    summary: "Choices for a subscription to this item.",
  }),
  choices: defineRoute({
    method: "POST",
    path: "/api/v1/subscriptions/choices",
    body: z.strictObject({
      item: historyTargetSchema,
      type: z.enum(["people", "groups"]),
      q: z.string().trim().min(1).max(255),
      ...partQueryShape,
    }),
    response: z.strictObject({ items: z.array(label), ...partShape }),
    summary: "Find people or groups by the start of a name.",
  }),
  definition: defineRoute({
    method: "GET",
    path: "/api/v1/subscriptions/:id/edit",
    params: idParamsSchema,
    response: z.strictObject({
      spec: subscriptionSpec,
      revision,
      people: z.array(label),
      groups: z.array(label),
    }),
    summary: "Read a subscription for editing.",
  }),
  preview: defineRoute({
    method: "POST",
    path: "/api/v1/subscriptions/preview",
    /** `edit` is the subscription whose schedule is being edited, null for a new one. */
    body: z.strictObject({ schedule: scheduleSchema, edit: idSchema.nullable() }),
    response: foreseen,
    summary: "What saving a schedule now leads to, in the installation's time zone.",
  }),
  save: defineRoute({
    method: "POST",
    path: "/api/v1/subscriptions",
    body: z.strictObject({
      edit: idParamsSchema.extend({ revision }).nullable(),
      spec: subscriptionSpec,
      /**
       * What the preview said saving leads to, as the person saw it. When
       * that is no longer so nothing is saved, and the `conflict` holds what
       * a preview says now in its `details`.
       */
      expected: foreseen.omit({ zone: true }),
    }),
    response: idParamsSchema,
    summary: "Create or edit a subscription, as its preview said.",
  }),
  list: defineRoute({
    method: "GET",
    path: "/api/v1/subscriptions",
    query: z.strictObject(partQueryShape),
    response: z.strictObject({ subscriptions: z.array(row), ...partShape }),
    summary: "Subscriptions you own or receive.",
  }),
  all: defineRoute({
    method: "GET",
    path: "/api/v1/subscriptions/all",
    access: "admin",
    query: z.strictObject(partQueryShape),
    response: z.strictObject({ subscriptions: z.array(row), ...partShape }),
    summary: "All subscriptions.",
  }),
  change: defineRoute({
    method: "POST",
    path: "/api/v1/subscriptions/:id/change",
    params: idParamsSchema,
    body: z.strictObject({ revision, action: subscriptionCommand }),
    response: okSchema,
    summary: "Manage one subscription or your own receiving.",
  }),
  unsubscribe: defineRoute({
    method: "POST",
    path: "/api/v1/unsubscribe",
    access: "public",
    body: z.strictObject({ token: z.string().length(43), undo: z.boolean() }),
    response: z.strictObject({ name: z.string(), canUndo: z.boolean() }),
    summary: "Stop one recipient by a secret link. Undo requires their session.",
  }),
};
