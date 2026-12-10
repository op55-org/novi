import { EVERYONE_GROUP_ID, type GroupSummary } from "@novi/core";
import { Plus, X } from "lucide-react";
import { useId } from "react";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  Entries,
  Field,
  FieldSet,
  IconButton,
  RadioGroup,
  Select,
  Switch,
  TextField,
} from "../../../ui/index.ts";
import { type ProviderDraft, type RuleErrors, rowKey } from "./draft.ts";

export interface RulesProps {
  draft: ProviderDraft;
  change: (patch: Partial<ProviderDraft>) => void;
  /** The provider's name, as the choices say it. */
  providerName: string;
  /** The groups a claim can put people in. */
  groups: readonly GroupSummary[];
  errors: RuleErrors;
}

/**
 * Who gets in through a provider, and what it gives them: who gets a new
 * account, the domains, whether people with an account join it, and,
 * out of the way until they are used, a required claim and the claims
 * that give groups and attributes.
 */
export function Rules({ draft, change, providerName, groups, errors }: RulesProps) {
  const domainsShown = draft.newPeople === "domains" || draft.existingAccounts || draft.vouches;
  return (
    <div className="signin-rules">
      <RadioGroup
        legend={t("Who gets an account")}
        value={draft.newPeople}
        onValueChange={(value) =>
          change({ newPeople: value === "anyone" || value === "domains" ? value : "none" })
        }
        options={[
          { value: "none", label: t("No one new") },
          { value: "domains", label: t("People with a verified address at these domains") },
          { value: "anyone", label: t("Anyone {provider} signs in", { provider: providerName }) },
        ]}
      />
      <Switch
        checked={draft.existingAccounts}
        onCheckedChange={(existingAccounts) => change({ existingAccounts })}
        description={t("By a verified address at one of the domains")}
      >
        {t("People who have an account here sign in to it")}
      </Switch>
      <Switch
        checked={draft.vouches}
        onCheckedChange={(vouches) => change({ vouches })}
        description={t("Taken as verified when {provider} does not say", {
          provider: providerName,
        })}
      >
        {t("Addresses at these domains are {provider}'s own", { provider: providerName })}
      </Switch>
      {domainsShown ? (
        <Field label={t("Domains")} help={t("Enter adds another domain.")} error={errors.domains}>
          <Entries
            entries={draft.domains.map((text, index) => ({ key: String(index), text }))}
            typing={draft.domainTyping}
            onTyping={(domainTyping) => change({ domainTyping })}
            onAdd={() =>
              change({ domains: [...draft.domains, draft.domainTyping.trim()], domainTyping: "" })
            }
            onRemove={(key) =>
              change({ domains: draft.domains.filter((_, index) => String(index) !== key) })
            }
            listLabel={t("Domains")}
            removeLabel={(domain) => t("Remove {domain}", { domain })}
            field={{
              placeholder: draft.domains.length > 0 ? t("Another domain") : "example.com",
              invalid: errors.domains !== undefined,
            }}
          />
        </Field>
      ) : null}
      {draft.requiredClaim ? (
        <RequiredClaim draft={draft} change={change} error={errors.requiredClaim} />
      ) : null}
      {draft.groupMappings.length > 0 ? (
        <GroupMappings draft={draft} change={change} groups={groups} errors={errors.groups} />
      ) : null}
      {draft.attributeMappings.length > 0 ? (
        <AttributeMappings draft={draft} change={change} errors={errors.attributes} />
      ) : null}
      <Field label={t("Sign in again after")}>
        <Select
          value={String(draft.sessionHours)}
          onValueChange={(value) => change({ sessionHours: Number(value) })}
          options={lifetimeOptions(draft.sessionHours)}
        />
      </Field>
      <div className="signin-rules__more">
        {draft.requiredClaim ? null : (
          <Button
            variant="quiet"
            size="compact"
            icon={<Plus />}
            onClick={() => change({ requiredClaim: { claim: "", value: "" } })}
          >
            {t("Require a claim")}
          </Button>
        )}
        {draft.groupMappings.length > 0 ? null : (
          <Button
            variant="quiet"
            size="compact"
            icon={<Plus />}
            onClick={() =>
              change({ groupMappings: [{ key: rowKey(), claim: "", value: "", groupId: "" }] })
            }
          >
            {t("Put people in groups by a claim")}
          </Button>
        )}
        {draft.attributeMappings.length > 0 ? null : (
          <Button
            variant="quiet"
            size="compact"
            icon={<Plus />}
            onClick={() =>
              change({ attributeMappings: [{ key: rowKey(), claim: "", attribute: "" }] })
            }
          >
            {t("Give people attributes from claims")}
          </Button>
        )}
      </div>
    </div>
  );
}

/** The lifetimes offered, in hours, with `current` when it is another. */
function lifetimeOptions(current: number) {
  const offered: [number, string][] = [
    [1, t("An hour")],
    [8, t("8 hours")],
    [24, t("A day")],
    [168, t("A week")],
    [720, t("30 days")],
  ];
  if (!offered.some(([hours]) => hours === current)) {
    offered.push([current, t("{count} hours", { count: current })]);
    offered.sort(([a], [b]) => a - b);
  }
  return offered.map(([hours, label]) => ({ value: String(hours), label }));
}

function RequiredClaim({
  draft,
  change,
  error,
}: {
  draft: ProviderDraft;
  change: (patch: Partial<ProviderDraft>) => void;
  error: string | undefined;
}) {
  const claim = draft.requiredClaim ?? { claim: "", value: "" };
  return (
    <FieldSet legend={t("Required claim")} error={error}>
      <div className="signin-row">
        <TextField
          aria-label={t("Claim")}
          placeholder={t("Claim")}
          value={claim.claim}
          onChange={(event) => change({ requiredClaim: { ...claim, claim: event.target.value } })}
          spellCheck={false}
          autoComplete="off"
          invalid={error !== undefined}
        />
        <TextField
          aria-label={t("Value")}
          placeholder={t("Value")}
          value={claim.value}
          onChange={(event) => change({ requiredClaim: { ...claim, value: event.target.value } })}
          spellCheck={false}
          autoComplete="off"
          invalid={error !== undefined}
        />
        <IconButton
          label={t("Require no claim")}
          icon={<X />}
          onClick={() => change({ requiredClaim: null })}
        />
      </div>
    </FieldSet>
  );
}

function GroupMappings({
  draft,
  change,
  groups,
  errors,
}: {
  draft: ProviderDraft;
  change: (patch: Partial<ProviderDraft>) => void;
  groups: readonly GroupSummary[];
  errors: ReadonlyMap<string, string>;
}) {
  const labelId = useId();
  const options = groups
    .filter((group) => group.id !== EVERYONE_GROUP_ID)
    .map((group) => ({ value: group.id, label: group.name }));
  const update = (key: string, patch: Partial<ProviderDraft["groupMappings"][number]>) =>
    change({
      groupMappings: draft.groupMappings.map((row) =>
        row.key === key ? { ...row, ...patch } : row,
      ),
    });
  return (
    <div className="ui-field">
      <span className="ui-field__label" id={labelId}>
        {t("Groups from claims")}
      </span>
      <ul className="signin-rows" aria-labelledby={labelId}>
        {draft.groupMappings.map((row, index) => {
          const error = errors.get(row.key);
          const label = row.claim.trim() || t("mapping {number}", { number: index + 1 });
          const known = options.some((option) => option.value === row.groupId);
          return (
            <li key={row.key}>
              <div className="signin-row">
                <TextField
                  aria-label={t("Claim of {mapping}", { mapping: label })}
                  placeholder={t("Claim")}
                  value={row.claim}
                  onChange={(event) => update(row.key, { claim: event.target.value })}
                  spellCheck={false}
                  autoComplete="off"
                />
                <TextField
                  aria-label={t("Value of {mapping}", { mapping: label })}
                  placeholder={t("Value")}
                  value={row.value}
                  onChange={(event) => update(row.key, { value: event.target.value })}
                  spellCheck={false}
                  autoComplete="off"
                />
                <Select
                  aria-label={t("Group of {mapping}", { mapping: label })}
                  value={known ? row.groupId : null}
                  placeholder={row.groupId === "" ? t("Group") : t("A group that no longer exists")}
                  onValueChange={(groupId) => update(row.key, { groupId })}
                  options={options}
                  invalid={error !== undefined && !known}
                />
                <IconButton
                  label={t("Remove {mapping}", { mapping: label })}
                  icon={<X />}
                  onClick={() =>
                    change({
                      groupMappings: draft.groupMappings.filter((each) => each.key !== row.key),
                    })
                  }
                />
              </div>
              {error ? <p className="ui-field__error">{error}</p> : null}
            </li>
          );
        })}
      </ul>
      <Button
        className="signin-rows__add"
        variant="quiet"
        size="compact"
        icon={<Plus />}
        onClick={() =>
          change({
            groupMappings: [
              ...draft.groupMappings,
              {
                key: rowKey(),
                claim: draft.groupMappings.at(-1)?.claim ?? "",
                value: "",
                groupId: "",
              },
            ],
          })
        }
      >
        {t("Map another value")}
      </Button>
    </div>
  );
}

function AttributeMappings({
  draft,
  change,
  errors,
}: {
  draft: ProviderDraft;
  change: (patch: Partial<ProviderDraft>) => void;
  errors: ReadonlyMap<string, string>;
}) {
  const labelId = useId();
  const update = (key: string, patch: Partial<ProviderDraft["attributeMappings"][number]>) =>
    change({
      attributeMappings: draft.attributeMappings.map((row) =>
        row.key === key ? { ...row, ...patch } : row,
      ),
    });
  return (
    <div className="ui-field">
      <span className="ui-field__label" id={labelId}>
        {t("Attributes from claims")}
      </span>
      <ul className="signin-rows" aria-labelledby={labelId}>
        {draft.attributeMappings.map((row, index) => {
          const error = errors.get(row.key);
          const label = row.attribute.trim() || t("attribute {number}", { number: index + 1 });
          return (
            <li key={row.key}>
              <div className="signin-row">
                <TextField
                  aria-label={t("Claim of {attribute}", { attribute: label })}
                  placeholder={t("Claim")}
                  value={row.claim}
                  onChange={(event) => update(row.key, { claim: event.target.value })}
                  spellCheck={false}
                  autoComplete="off"
                />
                <TextField
                  aria-label={t("Name of {attribute}", { attribute: label })}
                  placeholder={t("Attribute")}
                  value={row.attribute}
                  onChange={(event) => update(row.key, { attribute: event.target.value })}
                  spellCheck={false}
                  autoComplete="off"
                  maxLength={128}
                />
                <IconButton
                  label={t("Remove {attribute}", { attribute: label })}
                  icon={<X />}
                  onClick={() =>
                    change({
                      attributeMappings: draft.attributeMappings.filter(
                        (each) => each.key !== row.key,
                      ),
                    })
                  }
                />
              </div>
              {error ? <p className="ui-field__error">{error}</p> : null}
            </li>
          );
        })}
      </ul>
      <Button
        className="signin-rows__add"
        variant="quiet"
        size="compact"
        icon={<Plus />}
        onClick={() =>
          change({
            attributeMappings: [
              ...draft.attributeMappings,
              { key: rowKey(), claim: "", attribute: "" },
            ],
          })
        }
      >
        {t("Map another claim")}
      </Button>
    </div>
  );
}
