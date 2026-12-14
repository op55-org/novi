import { type BaseMap, baseMapSchema } from "@novi/core";
import { type ChangeEvent, type KeyboardEvent, useEffect, useRef } from "react";
import { t } from "../../../i18n/index.ts";
import { Button, Checkbox, Field, NumberField, Select, TextField } from "../../../ui/index.ts";

/** Keep the addresses while unchecked, and commas as typed while editing the list. */
export interface MapDraft {
  enabled: boolean;
  source: Omit<BaseMap, "subdomains">;
  subdomains: string;
}

/** A preset only fills the form. It neither saves a change nor loads a tile. */
const OPEN_STREET_MAP: BaseMap = {
  version: 1,
  tiles: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
  attribution: {
    text: "© OpenStreetMap contributors",
    url: "https://www.openstreetmap.org/copyright",
  },
  maxZoom: 19,
  referrerPolicy: "origin",
};

/** What the form holds for the saved base map. */
export function mapDraft(map: BaseMap | null): MapDraft {
  const { subdomains, ...source } = map ?? {
    version: 1,
    tiles: "",
    attribution: { text: "", url: "" },
  };
  return { enabled: map !== null, source, subdomains: subdomains?.join(", ") ?? "" };
}

/** The single setting sent to the server, null when turned off. */
export function mapOf({ enabled, source, subdomains }: MapDraft): BaseMap | null {
  if (!enabled) return null;
  if (subdomains.trim() === "") return source;
  return { ...source, subdomains: subdomains.split(",").map((name) => name.trim()) };
}

/** Street map choices, with the service's less common options behind a disclosure. */
export function BaseMapFields({
  draft,
  change,
  attempts,
  errors,
}: {
  draft: MapDraft;
  change: (draft: MapDraft) => void;
  attempts: number;
  errors: Readonly<Record<string, string>>;
}) {
  const { source, enabled } = draft;
  const { attribution } = source;
  const set = (changes: Partial<MapDraft["source"]>) =>
    change({ ...draft, source: { ...source, ...changes } });
  const original = useRef("");
  const cancelEdit = (value: string, write: (text: string) => void) => ({
    onFocus: () => {
      original.current = value;
    },
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
      event.preventDefault();
      write(original.current);
    },
  });
  const edit = (value: string, write: (text: string) => void) => ({
    value,
    onChange: (event: ChangeEvent<HTMLInputElement>) => write(event.target.value),
    ...cancelEdit(value, write),
  });
  const checked = attempts > 0 && enabled ? baseMapSchema.safeParse(mapOf(draft)) : undefined;
  const issues = checked?.error?.issues ?? [];
  const problem = (key: string) =>
    issues.find((issue) => issue.path.join(".").startsWith(key))?.message ?? errors[key];
  const policies = baseMapSchema.shape.referrerPolicy.unwrap().options;
  const advancedError = problem("darkTiles") ?? problem("subdomains") ?? problem("maxZoom");
  // Reveal a hidden error on submit. Let the person keep editing as it clears.
  const advanced = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (attempts > 0 && advancedError && advanced.current) advanced.current.open = true;
  }, [advancedError, attempts]);
  return (
    <>
      <Checkbox
        checked={enabled}
        onCheckedChange={(enabled) => change({ ...draft, enabled })}
        description={t(
          "Maps load images from this service. It sees each viewer’s network address and the areas they look at. Everyone can see any key in the address.",
        )}
      >
        {t("Use a street map")}
      </Checkbox>
      {enabled ? (
        <>
          <div className="settings-form__preset">
            <Button onClick={() => change(mapDraft(OPEN_STREET_MAP))}>
              {t("Fill in OpenStreetMap")}
            </Button>
            <a
              href="https://operations.osmfoundation.org/policies/tiles/"
              target="_blank"
              rel="noreferrer"
            >
              {t("Tile usage policy")}
            </a>
          </div>
          <Field label={t("Tile address")} error={problem("tiles")}>
            <TextField
              {...edit(source.tiles, (tiles) => set({ tiles }))}
              autoComplete="off"
              placeholder="https://tiles.example/{z}/{x}/{y}.png"
            />
          </Field>
          <Field label={t("Credit")} error={problem("attribution.text")}>
            <TextField
              {...edit(attribution.text, (text) => set({ attribution: { ...attribution, text } }))}
              maxLength={255}
            />
          </Field>
          <Field label={t("Credit link")} error={problem("attribution.url")}>
            <TextField
              {...edit(attribution.url, (url) => set({ attribution: { ...attribution, url } }))}
              placeholder="https://"
            />
          </Field>
          <details ref={advanced} className="settings-form__tiles">
            <summary>{t("Advanced options")}</summary>
            <div>
              <Field label={t("Tile address for dark mode")} error={problem("darkTiles")}>
                <TextField
                  {...edit(source.darkTiles ?? "", (text) => set({ darkTiles: text || undefined }))}
                  autoComplete="off"
                  placeholder={source.tiles}
                />
              </Field>
              <Field label={t("Tile size")}>
                <Select
                  value={String(source.tileSize ?? 256)}
                  options={[
                    { value: "256", label: t("256 pixels") },
                    { value: "512", label: t("512 pixels") },
                  ]}
                  onValueChange={(value) => set({ tileSize: value === "512" ? 512 : 256 })}
                />
              </Field>
              <Field label={t("Deepest zoom")} error={problem("maxZoom")}>
                <NumberField
                  {...cancelEdit(String(source.maxZoom ?? ""), (text) =>
                    set({ maxZoom: text === "" ? undefined : Number(text) }),
                  )}
                  integer
                  min={0}
                  max={30}
                  value={source.maxZoom ?? null}
                  placeholder="22"
                  onValueChange={(value) => set({ maxZoom: value ?? undefined })}
                />
              </Field>
              <Field label={t("Subdomains for {s}")} error={problem("subdomains")}>
                <TextField
                  {...edit(draft.subdomains, (subdomains) => change({ ...draft, subdomains }))}
                  placeholder="a, b, c"
                />
              </Field>
              <Checkbox
                checked={source.crossOrigin !== null}
                onCheckedChange={(checked) => set({ crossOrigin: checked ? "anonymous" : null })}
              >
                {t("Request tiles with CORS")}
              </Checkbox>
              <Field label={t("Referrer policy")}>
                <Select
                  value={source.referrerPolicy ?? "page"}
                  options={[
                    { value: "page", label: t("Use the page’s policy (same-origin)") },
                    ...policies.map((value) => ({ value, label: value })),
                  ]}
                  onValueChange={(value) =>
                    set({ referrerPolicy: policies.find((policy) => policy === value) })
                  }
                />
              </Field>
            </div>
          </details>
        </>
      ) : null}
    </>
  );
}
