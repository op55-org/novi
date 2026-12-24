import { emailSchema, NoviError } from "@novi/core";
import {
  createOutbound,
  type RedirectProvider,
  type RedirectProviderConfig,
  SignInError,
} from "@novi/server";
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

const deskOf = ({ settings }: Pick<RedirectProviderConfig, "settings">) => String(settings.desk);

export function badges(): RedirectProvider {
  /** Requests to the desk, held to the operator's host rules. */
  const outbound = (config: {
    allowedHosts: readonly string[];
    signInLoopbackHttp: boolean;
  }) =>
    createOutbound({
      allowedHosts: config.allowedHosts,
      loopbackHttp: config.signInLoopbackHttp,
      timeoutMs: 5_000,
      maxBytes: 16 * 1024,
    });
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
    async normalize({ config }, value, secrets) {
      const desk = String(value.desk ?? "").replace(/\/$/, "");
      const wrong = (field: string, message: string) =>
        new NoviError("invalid-request", message, { details: { field } });
      if (!URL.canParse(desk)) throw wrong("desk", "Enter the desk's address, starting https://.");
      await outbound(config)
        .reach(desk)
        .catch(() => {
          throw wrong("desk", "Novi may not reach that address.");
        });
      if (!secrets.key) throw wrong("key", "Enter the desk's key.");
      return { desk };
    },
    async check({ config }, settings) {
      const { ok } = await outbound(config)
        .fetch(`${deskOf({ settings })}/open`)
        .catch(() => ({ ok: false }));
      return ok ? { ok } : { ok: false, problem: "The desk did not answer. Check its address." };
    },
    async begin(_services, provider, { state, redirectUri }) {
      const query = new URLSearchParams({ state, back: redirectUri });
      return { redirectUrl: `${deskOf(provider)}/show?${query}` };
    },
    async complete({ config }, provider, { callbackUrl, state }) {
      const slip = callbackUrl.searchParams.get("slip") ?? "";
      const answer = await outbound(config)
        .fetch(`${deskOf(provider)}/badge?${new URLSearchParams({ slip })}`, {
          headers: { "x-desk-key": provider.secrets.key ?? "" },
        })
        .catch(() => {
          throw new SignInError("unreachable");
        });
      const badge = badgeSchema.safeParse(await answer.json().catch(() => null));
      // The slip must be of this attempt, or one could be handed another's.
      if (!answer.ok || !badge.success || badge.data.state !== state) {
        throw new SignInError("invalid-response");
      }
      const { number, name, email, checked } = badge.data;
      return { subject: number, name, email, emailVerified: checked, claims: { number } };
    },
  };
}
