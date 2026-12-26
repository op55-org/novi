import { emailSchema, NoviError } from "@novi/core";
import { outboundFor, type ProviderConfig, type RedirectProvider, SignInError } from "@novi/server";
import { z } from "zod";

/**
 * A sign-in provider of one's own: a badge desk. The browser is sent to the
 * desk with the attempt's state and comes back with a slip; the server
 * trades the slip and the desk's key for who showed the badge.
 */

const badgeSchema = z.object({
  number: z.string().min(1),
  name: z.string(),
  email: emailSchema.nullable().catch(null),
  checked: z.boolean(),
  state: z.string(),
});

const deskOf = ({ settings }: Pick<ProviderConfig, "settings">) => String(settings.desk);

/** What one request to the desk may take. */
const LIMITS = { timeoutMs: 5_000, maxBytes: 16 * 1024 };

export function badges(): RedirectProvider {
  return {
    shape: "redirect",
    type: "badge",
    displayName: "Badge desk",
    form: {
      sections: [
        {
          controls: [
            { kind: "text", key: "desk", label: "Desk's address", required: true },
            { kind: "secret", key: "key", label: "Key", required: true },
          ],
        },
      ],
    },
    // A badge's number means a person only at the desk that gave it.
    identifies: ["desk"],
    // The key goes to the desk alone: another desk's is entered again.
    resetOn: ["desk"],
    // The desk says of an address whether it was checked.
    verifiesAddresses: true,
    registration: ({ callback }) => [
      { label: "Where the desk sends people back", value: callback },
    ],
    answers: { by: "query" },
    async normalize(services, value, secrets) {
      const desk = String(value.desk ?? "").replace(/\/$/, "");
      const wrong = (field: string, message: string) =>
        new NoviError("invalid-request", message, { details: { field } });
      if (!URL.canParse(desk)) throw wrong("desk", "Enter the desk's address, starting https://.");
      await outboundFor(services, LIMITS)
        .reach(desk)
        .catch(() => {
          throw wrong("desk", "Novi may not reach that address.");
        });
      if (!secrets.key) throw wrong("key", "Enter the desk's key.");
      return { settings: { desk } };
    },
    async check(services, settings) {
      const { ok } = await outboundFor(services, LIMITS)
        .fetch(`${deskOf({ settings })}/open`)
        .catch(() => ({ ok: false }));
      return ok ? { ok } : { ok: false, problem: "The desk did not answer. Check its address." };
    },
    async begin(_services, provider, { state }) {
      const query = new URLSearchParams({ state, back: provider.addresses.callback });
      return { redirectUrl: `${deskOf(provider)}/show?${query}` };
    },
    async complete(services, provider, answered, attempt) {
      const slip = answered.url.searchParams.get("slip") ?? "";
      const answer = await outboundFor(services, LIMITS)
        .fetch(`${deskOf(provider)}/badge?${new URLSearchParams({ slip })}`, {
          headers: { "x-desk-key": provider.secrets.key ?? "" },
        })
        .catch(() => {
          throw new SignInError("unreachable");
        });
      const badge = badgeSchema.safeParse(await answer.json().catch(() => null));
      // The slip must be of this attempt, or one could be handed another's.
      if (!answer.ok || !badge.success || badge.data.state !== attempt?.state) {
        throw new SignInError("invalid-response");
      }
      const { number, name, email, checked } = badge.data;
      return { subject: number, name, email, emailVerified: checked, claims: { number } };
    },
  };
}
