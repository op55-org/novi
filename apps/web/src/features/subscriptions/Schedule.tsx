import type { Schedule } from "@novi/core";
import { locale, t } from "../../i18n/index.ts";
import { Checkbox, Field, Select, TextField } from "../../ui/index.ts";

const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const pad = (n: number) => String(n).padStart(2, "0");
const time = (s: Schedule) => `${pad("hour" in s ? s.hour : 9)}:${pad(s.minute)}`;

/** A short repeat rule for the account and administration list. */
export function scheduleWords(s: Schedule) {
  switch (s.frequency) {
    case "hourly":
      return t("Hourly at minute {minute}", { minute: pad(s.minute) });
    case "daily":
      return t("Daily at {time}", { time: time(s) });
    case "weekly":
      return `${s.days.map((d) => days[d]).join(", ")} · ${time(s)}`;
    case "monthly":
      return `${s.day === "last" ? t("Last day") : t("Day {day}", { day: s.day })} · ${time(s)}`;
  }
}

/** Preview the same instant the server queues, in the installation's own zone. */
export function When({
  schedule: s,
  zone,
  preview,
  change,
}: {
  schedule: Schedule;
  zone: string;
  preview?: { nextAt: string; zone: string; due: boolean };
  change: (s: Schedule) => void;
}) {
  const hour = "hour" in s ? s.hour : 9;
  const next =
    preview &&
    new Date(preview.nextAt).toLocaleString(locale(), {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZone: preview.zone,
    });
  return (
    <>
      <div className="reports__when">
        <Field label={t("Repeat")}>
          <Select
            value={s.frequency}
            options={["Hourly", "Daily", "Weekly", "Monthly"].map((label) => ({
              label,
              value: label.toLowerCase(),
            }))}
            onValueChange={(v) => {
              const at = { hour, minute: s.minute };
              if (v === "weekly") change({ ...at, frequency: v, days: [1] });
              if (v === "monthly") change({ ...at, frequency: v, day: 1 });
              if (v === "daily") change({ ...at, frequency: v });
              if (v === "hourly") change({ minute: s.minute, frequency: v });
            }}
          />
        </Field>
        {s.frequency === "monthly" ? (
          <Field label={t("Day")}>
            <Select
              value={String(s.day)}
              options={[
                ...Array.from({ length: 31 }, (_, i) => ({
                  value: String(i + 1),
                  label: i ? String(i + 1) : t("First day"),
                })),
                { value: "last", label: t("Last day") },
              ]}
              onValueChange={(day) => change({ ...s, day: day === "last" ? day : Number(day) })}
            />
          </Field>
        ) : null}
        {s.frequency === "hourly" ? (
          <Field label={t("Minute")}>
            <Select
              value={pad(s.minute)}
              options={Array.from({ length: 60 }, (_, i) => ({ label: pad(i), value: pad(i) }))}
              onValueChange={(v) => change({ ...s, minute: Number(v) })}
            />
          </Field>
        ) : (
          <Field label={t("Time")}>
            <TextField
              type="time"
              value={time(s)}
              onChange={(e) => {
                const v = e.currentTarget.value;
                if (v) change({ ...s, hour: Number(v.slice(0, 2)), minute: Number(v.slice(3, 5)) });
              }}
            />
          </Field>
        )}
      </div>
      {s.frequency === "weekly" ? (
        <div className="reports__actions">
          {days.map((day, i) => (
            <Checkbox
              key={day}
              checked={s.days.includes(i)}
              disabled={s.days.length === 1 && s.days[0] === i}
              onCheckedChange={(yes) =>
                change({ ...s, days: yes ? [...s.days, i].sort() : s.days.filter((d) => d !== i) })
              }
            >
              {day}
            </Checkbox>
          ))}
        </div>
      ) : null}
      <span className="reports__detail">
        {preview?.due ? `${t("A report is due now and goes with the saved changes.")} ` : null}
        {next ? t("Next delivery {next}", { next }) : t("Checking next delivery…")}
        {t(" · Schedule time zone · {zone}", { zone: preview?.zone ?? zone })}
      </span>
    </>
  );
}
