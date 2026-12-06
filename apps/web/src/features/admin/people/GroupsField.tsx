import { ADMIN_GROUP_ID, EVERYONE_GROUP_ID, type GroupDetail } from "@novi/core";
import { X } from "lucide-react";
import { useId } from "react";
import { t } from "../../../i18n/index.ts";
import { Combobox, IconButton } from "../../../ui/index.ts";
import { type Membership, membershipSource } from "./memberships.ts";

export interface GroupsFieldProps {
  /** Every group; the built-in ones are not offered (Administrators has its own switch). */
  groups: readonly GroupDetail[];
  /** The groups an administrator put the person in, by id, which can be removed here. */
  chosen: readonly string[];
  /** Memberships a sign-in provider gives, shown with where they come from and not removable. */
  given?: readonly Membership[];
  onChange: (chosen: string[]) => void;
  /** Says why a group could not be added or removed. */
  error?: string | undefined;
}

/** A person's groups: each one removable where an administrator added it, and a way to add another. */
export function GroupsField({ groups, chosen, given = [], onChange, error }: GroupsFieldProps) {
  const labelId = useId();
  const errorId = useId();
  const byId = new Map(groups.map((group) => [group.id, group]));
  const custom = groups.filter(
    (group) => group.id !== EVERYONE_GROUP_ID && group.id !== ADMIN_GROUP_ID,
  );
  const shownGiven = given.filter(
    (membership) => !chosen.includes(membership.group.id) && membership.group.id !== ADMIN_GROUP_ID,
  );
  const options = custom
    .filter((group) => !chosen.includes(group.id))
    .map((group) => ({ value: group.id, label: group.name }));
  return (
    <div className="ui-field people-groups">
      <span className="ui-field__label" id={labelId}>
        {t("Groups")}
      </span>
      {chosen.length > 0 || shownGiven.length > 0 ? (
        <ul className="people-groups__list" aria-labelledby={labelId}>
          {chosen.map((id) => {
            const name = byId.get(id)?.name ?? t("A removed group");
            const source = membershipSource(
              given.find((membership) => membership.group.id === id) ?? {
                byPerson: true,
                byProvider: false,
                providers: [],
              },
            );
            return (
              <li key={id} className="people-chip">
                <span>{name}</span>
                {source ? <span className="people-chip__source">{source}</span> : null}
                <IconButton
                  size="compact"
                  label={t("Remove from {group}", { group: name })}
                  icon={<X />}
                  onClick={() => onChange(chosen.filter((each) => each !== id))}
                />
              </li>
            );
          })}
          {shownGiven.map((membership) => (
            <li key={membership.group.id} className="people-chip" data-given="">
              <span>{membership.group.name}</span>
              <span className="people-chip__source">{membershipSource(membership)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {options.length > 0 ? (
        <Combobox
          className="people-groups__add"
          value={null}
          onValueChange={(id) => onChange([...chosen, id])}
          options={options}
          placeholder={t("Add to a group")}
          aria-label={t("Add to a group")}
          searchLabel={t("Search groups")}
          invalid={error !== undefined}
        />
      ) : null}
      {error ? (
        <p className="ui-field__error" id={errorId}>
          {error}
        </p>
      ) : null}
    </div>
  );
}
