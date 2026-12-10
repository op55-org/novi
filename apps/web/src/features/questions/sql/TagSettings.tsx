import {
  type BaseType,
  type Field as FieldMetadata,
  PARAMETER_TYPES,
  type ParameterType,
  type TemplateTag,
} from "@novi/core";
import { hasValue, parameterFits } from "@novi/query";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useId, useState } from "react";
import { t } from "../../../i18n/index.ts";
import {
  Field,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SegmentedControl,
  Select,
  Switch,
  TextField,
} from "../../../ui/index.ts";
import { FilterControl } from "../../dashboards/filterbar/FilterControl.tsx";
import { operatorsOf, valueWords } from "../../dashboards/filterbar/words.ts";
import { fieldValuesSource } from "../../filters/index.ts";
import { TableList } from "./Reference.tsx";
import { useNamedField } from "./source.ts";
import { humanName, tagLabel, tagParameter, typeLabel, VALUE_TYPES } from "./tags.ts";

/**
 * Each tag of the SQL, beside the editor: its label, whether it is a value
 * or a field filter, its type, a field filter's field and how it compares,
 * its default, whether it must have a value, and whether it takes several.
 * One tag's settings are open at a time; the rest say what they are in a
 * line.
 */
export interface TagSettingsProps {
  datasourceId: string;
  tags: readonly TemplateTag[];
  onChange: (tag: TemplateTag) => void;
  /** The report's zone: a default's days and times are its own. */
  timeZone: string;
  /** Whether the person may change them; otherwise they are shown, not offered. */
  editable: boolean;
  /** Whether the language takes field filters (SQL); otherwise every tag is a value. */
  fieldFilters: boolean;
}

export function TagSettings({
  datasourceId,
  tags,
  onChange,
  timeZone,
  editable,
  fieldFilters,
}: TagSettingsProps) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <ul className="sql-tags" aria-label={t("Variables")}>
      {tags.map((tag) => (
        <TagEntry
          key={tag.name}
          datasourceId={datasourceId}
          tag={tag}
          open={open === tag.name}
          onOpen={(next) => setOpen(next ? tag.name : null)}
          onChange={onChange}
          timeZone={timeZone}
          editable={editable}
          fieldFilters={fieldFilters}
        />
      ))}
    </ul>
  );
}

/** What a tag is, in a line: "Text", "Date range of orders.created_at, required". */
function summary(tag: TemplateTag): string {
  const what =
    tag.kind === "field-filter" && tag.field
      ? t("{type} filter on {field}", {
          type: typeLabel(tag.type),
          field: `${tag.field.table}.${tag.field.column}`,
        })
      : tag.kind === "field-filter"
        ? t("Field filter, no field chosen")
        : typeLabel(tag.type);
  return tag.required ? t("{what}, required", { what }) : what;
}

/** The types a field filter on a field of `baseType` may have: a range of dates first for times. */
function typesFor(baseType: BaseType | undefined): ParameterType[] {
  const types = PARAMETER_TYPES.filter(
    (type) => baseType === undefined || parameterFits(type, baseType),
  );
  return types.includes("date-range")
    ? ["date-range", ...types.filter((type) => type !== "date-range")]
    : types;
}

function TagEntry({
  datasourceId,
  tag,
  open,
  onOpen,
  onChange,
  timeZone,
  editable,
  fieldFilters,
}: {
  datasourceId: string;
  tag: TemplateTag;
  open: boolean;
  onOpen: (open: boolean) => void;
  onChange: (tag: TemplateTag) => void;
  timeZone: string;
  editable: boolean;
  fieldFilters: boolean;
}) {
  const panelId = useId();
  return (
    <li className="sql-tags__tag">
      <button
        type="button"
        className="sql-tags__head"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => onOpen(!open)}
      >
        {open ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
        <span className="sql-tags__label">{tagLabel(tag)}</span>
        <code className="sql-tags__name">{`{{${tag.name}}}`}</code>
        <span className="sql-tags__summary">{summary(tag)}</span>
      </button>
      {open ? (
        <div className="sql-tags__panel" id={panelId}>
          <TagForm
            datasourceId={datasourceId}
            tag={tag}
            onChange={onChange}
            timeZone={timeZone}
            editable={editable}
            fieldFilters={fieldFilters}
          />
        </div>
      ) : null}
    </li>
  );
}

function TagForm({
  datasourceId,
  tag,
  onChange,
  timeZone,
  editable,
  fieldFilters: takesFieldFilters,
}: {
  datasourceId: string;
  tag: TemplateTag;
  onChange: (tag: TemplateTag) => void;
  timeZone: string;
  editable: boolean;
  fieldFilters: boolean;
}) {
  const [defaultOpen, setDefaultOpen] = useState(false);
  const [fieldOpen, setFieldOpen] = useState(false);
  const field = tag.kind === "field-filter" ? tag.field : undefined;
  const named = useNamedField(
    datasourceId,
    field ? { schema: field.schema, table: field.table, column: field.column } : undefined,
  );
  const fieldFilter = tag.kind === "field-filter";
  const types = fieldFilter ? typesFor(named.field?.baseType) : [...VALUE_TYPES];
  const operators = fieldFilter ? operatorsOf(tag.type) : [];
  const operator = tag.operator ?? (tag.type === "date-range" ? "between" : "equals");
  const listed = operator === "equals" || operator === "not-equals";
  const parameter = tagParameter(tag);
  const defaultWords = valueWords(parameter, tag.default ?? null, timeZone);
  // A default made for another kind, type, or condition may not fit: it goes with the change.
  const reset = (next: TemplateTag): TemplateTag => {
    const { default: _default, ...rest } = next;
    return rest;
  };
  const withoutOperator = (next: TemplateTag): TemplateTag => {
    const { operator: _operator, ...rest } = next;
    return rest;
  };

  return (
    <div className="sql-tags__form">
      <Field label={t("Label")}>
        <TextField
          size="compact"
          value={tag.displayName ?? ""}
          placeholder={humanName(tag.name)}
          maxLength={255}
          disabled={!editable}
          onChange={(event) => {
            const label = event.target.value;
            const { displayName: _displayName, ...rest } = tag;
            onChange(label.trim() === "" ? rest : { ...rest, displayName: label });
          }}
        />
      </Field>
      {takesFieldFilters ? (
        <SegmentedControl
          label={t("Kind of variable")}
          size="compact"
          value={tag.kind}
          onValueChange={(value) => {
            if (!editable) return;
            if (value === "field-filter" && tag.kind !== "field-filter") {
              const { multiple: _multiple, ...rest } = reset(tag);
              onChange({ ...rest, kind: "field-filter" });
            } else if (value === "value" && tag.kind !== "value") {
              const { field: _field, ...rest } = withoutOperator(reset(tag));
              onChange({
                ...rest,
                kind: "value",
                type: VALUE_TYPES.includes(tag.type) ? tag.type : "text",
              });
            }
          }}
          options={[
            { value: "value", label: t("Value") },
            { value: "field-filter", label: t("Field filter") },
          ]}
        />
      ) : null}
      {fieldFilter ? (
        <Field label={t("Field")}>
          <Popover open={fieldOpen} onOpenChange={setFieldOpen}>
            <PopoverTrigger asChild>
              <button
                type="button"
                className="dash-filter dash-filter--field"
                data-set={field ? "" : undefined}
                disabled={!editable}
              >
                <span className="dash-filter__value">
                  {field
                    ? `${field.schema ? `${field.schema}.` : ""}${field.table}.${field.column}`
                    : t("Choose a field")}
                </span>
              </button>
            </PopoverTrigger>
            <PopoverContent className="sql-tags__fields" aria-label={t("Field")}>
              <TableList
                datasourceId={datasourceId}
                label={t("Tables")}
                onField={(table, chosen: FieldMetadata) => {
                  setFieldOpen(false);
                  const type = typesFor(chosen.baseType)[0] ?? "text";
                  const alias = tag.field?.alias;
                  onChange({
                    ...withoutOperator(reset(tag)),
                    type,
                    field: {
                      schema: table.schema,
                      table: table.name,
                      column: chosen.name,
                      ...(alias === undefined ? {} : { alias }),
                    },
                  });
                }}
              />
            </PopoverContent>
          </Popover>
        </Field>
      ) : null}
      {field ? (
        <Field label={t("Its table in the SQL")}>
          <TextField
            size="compact"
            value={field.alias ?? ""}
            placeholder={field.table}
            maxLength={255}
            disabled={!editable}
            onChange={(event) => {
              const alias = event.target.value.trim();
              const { alias: _alias, ...rest } = field;
              onChange({ ...tag, field: alias === "" ? rest : { ...rest, alias } });
            }}
          />
        </Field>
      ) : null}
      <Field label={t("Type")}>
        <Select
          size="compact"
          value={tag.type}
          disabled={!editable}
          onValueChange={(value) => {
            const type = types.find((each) => each === value);
            if (type && type !== tag.type) onChange({ ...withoutOperator(reset(tag)), type });
          }}
          options={types.map((type) => ({ value: type, label: typeLabel(type) }))}
        />
      </Field>
      {operators.length > 0 ? (
        <Field label={t("Condition")}>
          <Select
            size="compact"
            value={operator}
            disabled={!editable}
            onValueChange={(next) => {
              const chosen = operators.find((each) => each.value === next)?.value;
              if (!chosen) return;
              const rest = withoutOperator(reset(tag));
              onChange(chosen === "equals" ? rest : { ...rest, operator: chosen });
            }}
            options={operators}
          />
        </Field>
      ) : null}
      {(tag.type === "text" || tag.type === "number") && listed ? (
        <Switch
          checked={tag.multiple === true}
          disabled={!editable}
          onCheckedChange={(multiple) => {
            const { multiple: _multiple, ...rest } = reset(tag);
            onChange(multiple ? { ...rest, multiple } : rest);
          }}
        >
          {t("Several values")}
        </Switch>
      ) : null}
      <Switch
        checked={tag.required === true}
        disabled={!editable}
        onCheckedChange={(required) => {
          const { required: _required, ...rest } = tag;
          onChange(required ? { ...rest, required } : rest);
        }}
      >
        {t("Required")}
      </Switch>
      <Field label={t("Default")}>
        <Popover open={defaultOpen} onOpenChange={setDefaultOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="dash-filter dash-filter--field"
              data-set={defaultWords ? "" : undefined}
              disabled={!editable}
            >
              <span className="dash-filter__value">{defaultWords || t("None")}</span>
            </button>
          </PopoverTrigger>
          <PopoverContent className="dash-filter__popover" aria-label={t("Default")}>
            <FilterControl
              parameter={parameter}
              value={tag.default ?? null}
              timeZone={timeZone}
              source={fieldFilter ? fieldValuesSource(named.field) : null}
              applyLabel={t("Use as default")}
              onApply={(value) => {
                setDefaultOpen(false);
                const rest = reset(tag);
                onChange(hasValue(value) ? { ...rest, default: value } : rest);
              }}
            />
          </PopoverContent>
        </Popover>
      </Field>
    </div>
  );
}
