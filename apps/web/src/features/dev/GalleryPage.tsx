import "./gallery.css";
import "../../app/RouteError.css";
import "../../app/shell/Shell.css";
import { type FormValue, NoviError } from "@novi/core";
import {
  ArchiveRestore,
  ChartColumnBig,
  Copy,
  Database,
  Download,
  Ellipsis,
  FolderInput,
  House,
  LayoutDashboard,
  Pencil,
  Plus,
  Search,
  Settings,
  Share2,
  Trash2,
} from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { UNREACHABLE } from "../../api/client.ts";
import { useDocumentTitle } from "../../app/shell/Page.tsx";
import { themeOptions } from "../../app/shell/UserMenu.tsx";
import type { ThemePreference } from "../../app/theme.ts";
import { useThemePreference } from "../../app/theme.ts";
import { t } from "../../i18n/index.ts";
import {
  Avatar,
  Badge,
  Breadcrumbs,
  Button,
  Card,
  Checkbox,
  Combobox,
  type Command,
  CommandPalette,
  type CommandSearch,
  ConfirmDialog,
  ContextMenu,
  Count,
  Dialog,
  DialogFooter,
  EmptyState,
  ErrorState,
  ExternalLink,
  Field,
  Form,
  formValueToSubmit,
  IconButton,
  InlineTextField,
  initialFormValue,
  Kbd,
  Link,
  LinkButton,
  LoadMore,
  Logo,
  Menu,
  NoAccess,
  Notice,
  NumberField,
  PageHeader,
  PasswordField,
  Phrase,
  PhraseAdd,
  RadioGroup,
  SegmentedControl,
  Select,
  Sentence,
  Skeleton,
  SkeletonText,
  Spinner,
  Switch,
  Tab,
  TabList,
  Table,
  type TableSort,
  TabPanel,
  Tabs,
  TextArea,
  TextField,
  useCommandPaletteShortcut,
  useToast,
  validateForm,
} from "../../ui/index.ts";
import { connectionSpec } from "./samples.ts";

const SECTIONS = [
  ["color", "Color"],
  ["type", "Type"],
  ["buttons", "Buttons"],
  ["fields", "Fields"],
  ["choices", "Choices"],
  ["sentence", "The question sentence"],
  ["form", "Form"],
  ["overlays", "Dialogs, popovers, menus"],
  ["toasts", "Toasts"],
  ["display", "Badges, avatars, cards"],
  ["table", "Table"],
  ["loading", "Loading"],
  ["states", "States"],
  ["shell", "Shell"],
] as const;

function Section({
  id,
  title,
  intro,
  children,
}: {
  id: string;
  title: string;
  intro?: string;
  children: ReactNode;
}) {
  return (
    <section className="gallery__section" id={id} aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>{title}</h2>
      {intro ? <p>{intro}</p> : null}
      {children}
    </section>
  );
}

function Row({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <div className="gallery__row">
      {label ? <span className="gallery__label">{label}</span> : null}
      {children}
    </div>
  );
}

/** Every component in every state, in light and dark. Development builds only. */
export function GalleryPage() {
  useDocumentTitle("Component gallery");
  const [theme, setTheme] = useThemePreference();
  return (
    <main className="gallery">
      <div className="gallery__top">
        <span className="gallery__title">
          <Logo showName={false} />
          Component gallery
        </span>
        <SegmentedControl
          label={t("Theme")}
          size="compact"
          value={theme}
          onValueChange={(value) => setTheme(value as ThemePreference)}
          options={themeOptions()}
        />
      </div>
      <nav className="gallery__toc" aria-label="Sections">
        {SECTIONS.map(([id, title]) => (
          <a key={id} href={`#${id}`} className="ui-link">
            {title}
          </a>
        ))}
      </nav>
      <ColorSection />
      <TypeSection />
      <ButtonSection />
      <FieldSection />
      <ChoiceSection />
      <SentenceSection />
      <FormSection />
      <OverlaySection />
      <ToastSection />
      <DisplaySection />
      <TableSection />
      <LoadingSection />
      <StateSection />
      <ShellSection />
    </main>
  );
}

function ColorSection() {
  const tokens = [
    "stone-0",
    "stone-1",
    "stone-2",
    "line",
    "ink",
    "ink-2",
    "ink-3",
    "bay",
    "bay-strong",
    "bay-wash",
    "mimosa",
    "mimosa-wash",
    "danger",
    "danger-wash",
    "success",
    "success-wash",
  ];
  return (
    <Section
      id="color"
      title="Color"
      intro="Limestone, the bay, and mimosa. Bay is what can be pressed; mimosa marks where attention is."
    >
      <div className="gallery__swatches">
        {tokens.map((token) => (
          <div key={token} className="gallery__swatch">
            <span style={{ background: `var(--${token})` }} />
            <span>--{token}</span>
          </div>
        ))}
      </div>
    </Section>
  );
}

function TypeSection() {
  const roles = [
    ["Display", "var(--text-display)", "Sum of Total from Orders"],
    ["Title", "var(--text-title)", "Sales by region"],
    ["Heading", "var(--text-heading)", "Connection"],
    ["Body", "var(--text-body)", "Novi answers questions about the data in your databases."],
    ["Small", "var(--text-small)", "Changed 5 minutes ago"],
    ["Code", "var(--text-code)", "select sum(total) from orders"],
  ] as const;
  return (
    <Section
      id="type"
      title="Type"
      intro="One family, Atkinson Hyperlegible Next; its mono for SQL. Characters that look alike differ: 0O 1lI."
    >
      <div className="gallery__type">
        {roles.map(([name, font, sample]) => (
          <div key={name}>
            <span className="gallery__label">{name}</span>
            <span style={{ font }}>{sample}</span>
          </div>
        ))}
        <div>
          <span className="gallery__label">Tabular</span>
          <span className="tabular">0O 1lI 5S 8B · 1,234,567.89 · 2,000 rows</span>
        </div>
      </div>
    </Section>
  );
}

function ButtonSection() {
  const variants = ["primary", "secondary", "quiet", "danger"] as const;
  return (
    <Section
      id="buttons"
      title="Buttons"
      intro="Buttons say what happens. One primary per view. Danger only for what destroys."
    >
      {variants.map((variant) => (
        <Row key={variant} label={variant}>
          <Button variant={variant}>
            {variant === "danger" ? "Move to trash" : "Save question"}
          </Button>
          <Button variant={variant} data-force="hover">
            Hover
          </Button>
          <Button variant={variant} data-force="active">
            Pressed
          </Button>
          <Button variant={variant} data-force="focus">
            Focus
          </Button>
          <Button variant={variant} icon={variant === "danger" ? <Trash2 /> : <Plus />}>
            With icon
          </Button>
          <Button variant={variant} loading>
            Loading
          </Button>
          <Button variant={variant} disabled>
            Disabled
          </Button>
          <Button variant={variant} size="compact">
            Compact
          </Button>
        </Row>
      ))}
      <Row label="Icon buttons">
        <IconButton label="Share" icon={<Share2 />} />
        <IconButton label="Download" icon={<Download />} variant="secondary" />
        <IconButton label="More actions" icon={<Ellipsis />} data-force="hover" />
        <IconButton label="Copy" icon={<Copy />} size="compact" />
        <IconButton label="Delete" icon={<Trash2 />} variant="danger" />
        <IconButton label="Search" icon={<Search />} shortcut="Ctrl K" disabled />
        <span className="ui-tooltip gallery__static" role="presentation">
          A tooltip <kbd>Ctrl K</kbd>
        </span>
      </Row>
      <Row label="Links">
        <Link to="/">A link in the app</Link>
        <ExternalLink href="https://example.com/docs">A link out</ExternalLink>
        <ExternalLink href="ftp://files.example.com/report.csv">
          An ftp URL, shown as text
        </ExternalLink>
        <LinkButton onClick={() => undefined}>A button that reads as a link</LinkButton>
        <span>
          Shortcut: <Kbd>Ctrl K</Kbd>
        </span>
      </Row>
    </Section>
  );
}

function FieldSection() {
  const [text, setText] = useState("Orders by month");
  const [title, setTitle] = useState({ saved: "Weekly sales", draft: "Weekly sales" });
  const [number, setNumber] = useState<number | null>(5432);
  const [select, setSelect] = useState<string | null>("month");
  const [table, setTable] = useState<string | null>("orders");
  const tables = [
    {
      value: "orders",
      label: "Orders",
      group: "public",
      description: "128,400 rows",
      icon: <Database aria-hidden />,
    },
    {
      value: "products",
      label: "Products",
      group: "public",
      description: "1,240 rows",
      icon: <Database aria-hidden />,
    },
    {
      value: "people",
      label: "People",
      group: "public",
      description: "52,011 rows",
      icon: <Database aria-hidden />,
    },
    {
      value: "invoices",
      label: "Invoices",
      group: "billing",
      description: "9,880 rows",
      icon: <Database aria-hidden />,
    },
    {
      value: "plans",
      label: "Plans",
      group: "billing",
      description: "6 rows",
      icon: <Database aria-hidden />,
      disabled: true,
    },
  ];
  return (
    <Section
      id="fields"
      title="Fields"
      intro="A label, the control, and help or an error under it, wired together for assistive technology."
    >
      <div className="gallery__grid">
        <Field label="Name" help="People see it on the dashboard.">
          <TextField value={text} onChange={(event) => setText(event.target.value)} />
        </Field>
        <Field label="Empty" optional>
          <TextField placeholder="db.example.com" />
        </Field>
        <Field label="Hover">
          <TextField placeholder="Hovered" data-force="hover" />
        </Field>
        <Field label="Focus">
          <TextField defaultValue="Focused" data-force="focus" />
        </Field>
        <Field label="Invalid" error="Enter an email address such as name@example.com.">
          <TextField defaultValue="ana@" />
        </Field>
        <Field label="Disabled">
          <TextField defaultValue="Read only here" disabled />
        </Field>
        <Field label="Search">
          <TextField icon={<Search />} placeholder="Search tables" />
        </Field>
        <Field label="Compact">
          <TextField size="compact" defaultValue="28 px tall" />
        </Field>
        <Field label="In place" help="Enter or leaving saves; Escape puts it back.">
          <InlineTextField
            value={title.draft}
            onChange={(draft) => setTitle({ ...title, draft })}
            onSave={(saved) => setTitle({ saved, draft: saved })}
            onDrop={() => setTitle({ ...title, draft: title.saved })}
          />
        </Field>
        <Field label="Password">
          <PasswordField defaultValue="correct horse" />
        </Field>
        <Field label="Port" help="Arrow keys step it.">
          <NumberField value={number} onValueChange={setNumber} min={1} max={65535} integer />
        </Field>
        <Field label="Description" optional>
          <TextArea placeholder="What this question answers" />
        </Field>
        <Field label="SQL">
          <TextArea code defaultValue={"select count(*)\nfrom orders"} />
        </Field>
        <Field label="Group by">
          <Select
            value={select}
            onValueChange={setSelect}
            options={[
              { value: "day", label: "Day" },
              { value: "week", label: "Week" },
              { value: "month", label: "Month", description: "Calendar months" },
              { value: "quarter", label: "Quarter" },
              { value: "year", label: "Year" },
            ]}
          />
        </Field>
        <Field label="Select, nothing chosen" error="Choose a unit.">
          <Select
            value={null}
            onValueChange={() => undefined}
            placeholder="Choose…"
            options={[{ value: "a", label: "A" }]}
          />
        </Field>
        <Field label="Table" help="Search the list: type to narrow it.">
          <Combobox
            value={table}
            onValueChange={setTable}
            options={tables}
            searchLabel="Search tables"
          />
        </Field>
        <Field label="Combobox, disabled">
          <Combobox
            value={null}
            onValueChange={() => undefined}
            options={tables}
            disabled
            placeholder="Pick a table"
          />
        </Field>
      </div>
    </Section>
  );
}

function ChoiceSection() {
  const [checked, setChecked] = useState(true);
  const [on, setOn] = useState(true);
  const [radio, setRadio] = useState<string | null>("view");
  const [segment, setSegment] = useState("chart");
  const [tab, setTab] = useState("results");
  return (
    <Section id="choices" title="Choices" intro="Native inputs underneath, drawn in the tokens.">
      <div className="gallery__grid">
        <div style={{ display: "grid", gap: 8 }}>
          <Checkbox checked={checked} onCheckedChange={setChecked}>
            Show totals
          </Checkbox>
          <Checkbox checked={false} onCheckedChange={() => undefined}>
            Unchecked
          </Checkbox>
          <Checkbox checked={false} indeterminate onCheckedChange={() => undefined}>
            Some selected
          </Checkbox>
          <Checkbox checked={false} invalid onCheckedChange={() => undefined}>
            Invalid
          </Checkbox>
          <Checkbox
            checked
            disabled
            onCheckedChange={() => undefined}
            description="A line under the label."
          >
            Disabled
          </Checkbox>
        </div>
        <div style={{ display: "grid", gap: 8 }}>
          <Switch checked={on} onCheckedChange={setOn} description="Every hour, at a quiet time.">
            Sync automatically
          </Switch>
          <Switch checked={false} onCheckedChange={() => undefined}>
            Off
          </Switch>
          <Switch checked disabled onCheckedChange={() => undefined}>
            Disabled
          </Switch>
        </div>
        <RadioGroup
          legend="Who may use this data source"
          value={radio}
          onValueChange={setRadio}
          options={[
            { value: "query", label: "Everyone may build questions" },
            {
              value: "view",
              label: "Everyone may see saved questions",
              description: "But not build new ones.",
            },
            { value: "none", label: "Administrators only" },
          ]}
        />
        <RadioGroup
          legend="Invalid group"
          error="Choose one."
          value={null}
          onValueChange={() => undefined}
          options={[
            { value: "a", label: "First" },
            { value: "b", label: "Second", disabled: true },
          ]}
          orientation="horizontal"
        />
        <div style={{ display: "grid", gap: 8 }}>
          <SegmentedControl
            label="View"
            value={segment}
            onValueChange={setSegment}
            options={[
              { value: "chart", label: "Chart", icon: <ChartColumnBig aria-hidden /> },
              { value: "table", label: "Table" },
              { value: "sql", label: "SQL" },
            ]}
          />
          <SegmentedControl
            label="Size"
            size="compact"
            value="m"
            onValueChange={() => undefined}
            options={[
              { value: "s", label: "Small" },
              { value: "m", label: "Medium" },
              { value: "l", label: "Large", disabled: true },
            ]}
          />
        </div>
      </div>
      <Tabs value={tab} onValueChange={setTab}>
        <TabList label="Question">
          <Tab value="results">Results</Tab>
          <Tab value="settings">Settings</Tab>
          <Tab value="history">History</Tab>
          <Tab value="disabled" disabled>
            Disabled
          </Tab>
        </TabList>
        <TabPanel value="results">The result is drawn here.</TabPanel>
        <TabPanel value="settings">Settings refine the chart.</TabPanel>
        <TabPanel value="history">Every save, with who saved it.</TabPanel>
      </Tabs>
    </Section>
  );
}

const PHRASE_PLACEHOLDER = (what: string) => (
  <p style={{ color: "var(--ink-2)", maxWidth: "36ch" }}>
    The editor for {what} will be here: the builder fills it in.
  </p>
);

function SentenceSection() {
  const [grouping, setGrouping] = useState<string | null>("Created at: Month");
  const [unit, setUnit] = useState<string | null>("month");
  return (
    <Section
      id="sentence"
      title="The question sentence"
      intro="Phrases are the parts of a question: click one, or press Enter on it, to edit only that part. Delete removes it. The sentence wraps like text."
    >
      <div className="gallery__sentence">
        <Sentence>
          <Phrase kind="Measure" editor={PHRASE_PLACEHOLDER("the measure")}>
            Sum of Total
          </Phrase>{" "}
          from{" "}
          <Phrase kind="Table" editor={PHRASE_PLACEHOLDER("the table")}>
            Orders
          </Phrase>
          {grouping ? (
            <>
              {" "}
              by{" "}
              <Phrase
                kind="Grouping"
                onRemove={() => setGrouping(null)}
                editor={
                  <Field label="Created at, by">
                    <Select
                      value={unit}
                      onValueChange={(value) => {
                        setUnit(value);
                        setGrouping(`Created at: ${value[0]?.toUpperCase()}${value.slice(1)}`);
                      }}
                      options={[
                        { value: "day", label: "Day" },
                        { value: "week", label: "Week" },
                        { value: "month", label: "Month" },
                        { value: "year", label: "Year" },
                      ]}
                    />
                  </Field>
                }
              >
                {grouping}
              </Phrase>
            </>
          ) : null}{" "}
          <PhraseAdd
            label="Add a grouping or a filter"
            editor={PHRASE_PLACEHOLDER("adding a part")}
          >
            add
          </PhraseAdd>
        </Sentence>
      </div>
      <div className="gallery__sentence" style={{ maxWidth: 460 }}>
        <Sentence>
          <Phrase kind="Measure" editor={PHRASE_PLACEHOLDER("the measure")} data-force="hover">
            Average of Discount
          </Phrase>{" "}
          from{" "}
          <Phrase kind="Table" editor={PHRASE_PLACEHOLDER("the table")}>
            Orders
          </Phrase>{" "}
          where{" "}
          <Phrase
            kind="Filter"
            editor={PHRASE_PLACEHOLDER("the filter")}
            onRemove={() => undefined}
          >
            Created at is in the last 12 months
          </Phrase>{" "}
          <PhraseAdd label="Add a filter" editor={PHRASE_PLACEHOLDER("adding a filter")} />
        </Sentence>
      </div>
      <div className="gallery__sentence">
        <Sentence size="title">
          <Phrase kind="Measure" editor={PHRASE_PLACEHOLDER("the measure")}>
            Count of rows
          </Phrase>{" "}
          from{" "}
          <Phrase kind="Table" placeholder editor={PHRASE_PLACEHOLDER("the table")}>
            pick a table
          </Phrase>
        </Sentence>
      </div>
    </Section>
  );
}

function FormSection() {
  const [saved, setSaved] = useState(true);
  const [value, setValue] = useState<FormValue>(() =>
    initialFormValue(connectionSpec, {
      host: "db.internal",
      database: "analytics",
      user: "novi_reader",
    }),
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const secrets = { password: { set: saved }, sshKey: { set: false } };
  return (
    <Section
      id="form"
      title="Form"
      intro="One component renders every driver's connection form and every sign-in provider's settings, from a FormSpec."
    >
      <div className="gallery__grid gallery__grid--wide">
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            setErrors(validateForm(connectionSpec, value, secrets));
          }}
          style={{ display: "grid", gap: 24 }}
        >
          <Form
            spec={connectionSpec}
            value={value}
            onChange={setValue}
            secrets={secrets}
            errors={errors}
          />
          <div className="gallery__row">
            <Button onClick={() => setSaved((current) => !current)}>
              {saved ? "Show as new" : "Show as saved"}
            </Button>
            <Button type="submit" variant="primary">
              Check
            </Button>
          </div>
        </form>
        <div style={{ display: "grid", gap: 8, alignContent: "start" }}>
          <span className="gallery__label">What would be sent</span>
          <pre className="gallery__value">
            {JSON.stringify(formValueToSubmit(connectionSpec, value), null, 2)}
          </pre>
        </div>
      </div>
    </Section>
  );
}

function OverlaySection() {
  const [dialog, setDialog] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [palette, setPalette] = useState(false);
  useCommandPaletteShortcut(setPalette);
  const commands = useMemo<Command[]>(
    () => [
      {
        id: "home",
        group: "Go to",
        label: "Home",
        icon: <House aria-hidden />,
        run: () => undefined,
      },
      {
        id: "browse",
        group: "Go to",
        label: "Browse data",
        icon: <Database aria-hidden />,
        run: () => undefined,
      },
      {
        id: "admin",
        group: "Go to",
        label: "Admin",
        icon: <Settings aria-hidden />,
        run: () => undefined,
      },
      {
        id: "question",
        group: "Create",
        label: "New question",
        icon: <ChartColumnBig aria-hidden />,
        run: () => undefined,
      },
      {
        id: "dashboard",
        group: "Create",
        label: "New dashboard",
        icon: <LayoutDashboard aria-hidden />,
        run: () => undefined,
      },
    ],
    [],
  );
  const searches = useMemo<CommandSearch[]>(
    () => [
      async (text, signal) => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        if (signal.aborted) return [];
        return ["Revenue by month", "Revenue by region", "Weekly revenue"]
          .filter((name) => name.toLowerCase().includes(text.toLowerCase()))
          .map((name) => ({
            id: name,
            group: "Found",
            label: name,
            description: "Question",
            icon: <ChartColumnBig aria-hidden />,
            run: () => undefined,
          }));
      },
    ],
    [],
  );
  const menuEntries = [
    { label: "Rename", icon: <Pencil aria-hidden />, onSelect: () => undefined },
    { label: "Move", icon: <FolderInput aria-hidden />, onSelect: () => undefined, shortcut: "M" },
    { label: "Duplicate", icon: <Copy aria-hidden />, onSelect: () => undefined, disabled: true },
    { kind: "separator" as const },
    {
      label: "Move to trash",
      icon: <Trash2 aria-hidden />,
      danger: true,
      onSelect: () => undefined,
    },
  ];
  return (
    <Section
      id="overlays"
      title="Dialogs, popovers, menus"
      intro="Drawn in place to show their look; the buttons open the real ones."
    >
      <Row>
        <Button onClick={() => setDialog(true)}>Open a dialog</Button>
        <Button variant="danger" onClick={() => setConfirm(true)}>
          Open a confirmation
        </Button>
        <Menu
          trigger={<Button iconAfter={<Ellipsis />}>Open a menu</Button>}
          entries={menuEntries}
        />
        <Button icon={<Search />} onClick={() => setPalette(true)}>
          Open the command palette <Kbd>Ctrl K</Kbd>
        </Button>
      </Row>
      <ContextMenu entries={menuEntries}>
        <div className="gallery__context">Right-click here for a context menu</div>
      </ContextMenu>
      <div className="gallery__grid gallery__grid--wide">
        <div className="ui-dialog gallery__static" role="presentation">
          <div className="ui-dialog__header">
            <div className="ui-dialog__titles">
              <div className="ui-dialog__title">New collection</div>
              <p className="ui-dialog__description">
                A collection holds questions, dashboards, and other collections.
              </p>
            </div>
          </div>
          <div className="ui-dialog__body">
            <Field label="Name">
              <TextField defaultValue="Finance" />
            </Field>
            <DialogFooter>
              <Button>Cancel</Button>
              <Button variant="primary">Create collection</Button>
            </DialogFooter>
          </div>
        </div>
        <div style={{ display: "grid", gap: 16, alignContent: "start" }}>
          <div
            className="ui-floating gallery__static"
            role="presentation"
            style={{ maxWidth: 240 }}
          >
            <div className="ui-item">
              <Pencil aria-hidden />
              <span className="ui-item__label">Rename</span>
            </div>
            <div className="ui-item" data-highlighted="">
              <FolderInput aria-hidden />
              <span className="ui-item__label">Move</span>
              <span className="ui-item__end">M</span>
            </div>
            <div className="ui-item" data-disabled="">
              <Copy aria-hidden />
              <span className="ui-item__label">Duplicate</span>
            </div>
            <div className="ui-floating__separator" />
            <div className="ui-item" data-tone="danger">
              <Trash2 aria-hidden />
              <span className="ui-item__label">Move to trash</span>
            </div>
          </div>
          <div
            className="ui-floating ui-popover gallery__static"
            role="presentation"
            style={{ maxWidth: 320 }}
          >
            <h3 className="ui-popover__title">Filter</h3>
            <p style={{ color: "var(--ink-2)" }}>
              A popover edits one thing in place, anchored to what opened it.
            </p>
          </div>
        </div>
      </div>
      <Dialog
        open={dialog}
        onOpenChange={setDialog}
        title="Rename collection"
        description="People see the new name everywhere the collection appears."
      >
        <Field label="Name">
          <TextField defaultValue="Finance" autoFocus />
        </Field>
        <DialogFooter>
          <Button onClick={() => setDialog(false)}>Cancel</Button>
          <Button variant="primary" onClick={() => setDialog(false)}>
            Save
          </Button>
        </DialogFooter>
      </Dialog>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        tone="danger"
        title="Move “Finance” to the trash?"
        description="It and everything in it move to the trash, and people stop seeing them. You can restore them from the trash."
        confirmLabel="Move to trash"
        onConfirm={() => new Promise((resolve) => setTimeout(resolve, 600))}
      />
      <CommandPalette
        open={palette}
        onOpenChange={setPalette}
        commands={commands}
        searches={searches}
      />
    </Section>
  );
}

function ToastSection() {
  const toast = useToast();
  return (
    <Section
      id="toasts"
      title="Toasts"
      intro="Confirm an action in its own words, or say it failed. One action, such as Undo."
    >
      <Row>
        <Button
          onClick={() =>
            toast({
              tone: "success",
              title: "Moved “Finance” to the trash",
              action: {
                label: "Undo",
                onAction: () => toast({ title: "Restored “Finance”", tone: "success" }),
              },
            })
          }
        >
          Show a confirmation
        </Button>
        <Button
          onClick={() =>
            toast({
              tone: "error",
              title: "Novi could not save the question",
              description: "Someone saved it since you opened it. Reload to see their changes.",
            })
          }
        >
          Show an error
        </Button>
        <Button onClick={() => toast({ title: "Copied the link" })}>Show a note</Button>
      </Row>
      <div style={{ display: "grid", gap: 8, maxWidth: 420 }}>
        <div className="ui-toast" data-tone="success" role="presentation">
          <div className="ui-toast__text">
            <span className="ui-toast__title">Moved “Finance” to the trash</span>
          </div>
          <div className="ui-toast__actions">
            <button type="button" className="ui-toast__action">
              Undo
            </button>
          </div>
        </div>
      </div>
    </Section>
  );
}

function DisplaySection() {
  return (
    <Section id="display" title="Badges, avatars, cards">
      <Row label="Badges">
        <Badge>Native</Badge>
        <Badge tone="bay">Admin</Badge>
        <Badge tone="success">Synced</Badge>
        <Badge tone="danger">Failed</Badge>
        <Badge tone="mimosa">Editing</Badge>
      </Row>
      <Row label="Counts">
        <Count value={3} />
        <Count value={12} tone="bay" label="12 filters" />
        <Count value={2400} max={999} tone="mimosa" />
      </Row>
      <Row label="Avatars">
        <Avatar name="Ana Kovač" size="small" />
        <Avatar name="Ana Kovač" />
        <Avatar name="marko@example.com" size="large" />
      </Row>
      <Row label="Breadcrumbs">
        <Breadcrumbs>
          <a href="#display">Our analytics</a>
          <a href="#display">Sales</a>
          Revenue by region
        </Breadcrumbs>
      </Row>
      <div className="gallery__grid">
        <Card
          title="Revenue"
          actions={<IconButton label="More actions" icon={<Ellipsis />} size="compact" />}
        >
          <Skeleton height={120} radius="control" />
        </Card>
        <Card>
          <p>A card without a title: a flat panel with a hairline.</p>
        </Card>
      </div>
      <PageHeader
        title="Sales"
        description="Questions and dashboards about what we sell."
        actions={
          <>
            <IconButton variant="secondary" label="Collection actions" icon={<Ellipsis />} />
            <Button variant="primary" icon={<Plus />}>
              New
            </Button>
          </>
        }
      />
    </Section>
  );
}

interface Row {
  id: string;
  name: string;
  owner: string;
  rows: number;
}

function TableSection() {
  const data: Row[] = [
    { id: "1", name: "Orders", owner: "Ana Kovač", rows: 128_400 },
    { id: "2", name: "Products", owner: "Marko Horvat", rows: 1_240 },
    { id: "3", name: "People", owner: "Iva Babić", rows: 52_011 },
    { id: "4", name: "Invoices", owner: "Ana Kovač", rows: 9_880 },
  ];
  const [sort, setSort] = useState<TableSort>({ key: "name", direction: "ascending" });
  const [selection, setSelection] = useState<Set<string>>(new Set(["2"]));
  const rows = [...data].sort((a, b) => {
    const sign = sort.direction === "ascending" ? 1 : -1;
    if (sort.key === "rows") return sign * (a.rows - b.rows);
    return (
      sign *
      String(a[sort.key as "name" | "owner"]).localeCompare(String(b[sort.key as "name" | "owner"]))
    );
  });
  return (
    <Section
      id="table"
      title="Table"
      intro="For lists of things: sortable headers, selected rows, and each row's actions at its end and on right-click."
    >
      <Table
        caption="Tables"
        columns={[
          {
            key: "name",
            header: "Name",
            sortable: true,
            rowHeader: true,
            cell: (row) => <strong>{row.name}</strong>,
          },
          { key: "owner", header: "Owner", sortable: true, cell: (row) => row.owner },
          {
            key: "rows",
            header: "Rows",
            sortable: true,
            align: "end",
            cell: (row) => row.rows.toLocaleString("en"),
          },
        ]}
        rows={rows}
        rowKey={(row) => row.id}
        rowLabel={(row) => row.name}
        sort={sort}
        onSortChange={setSort}
        selection={selection}
        onSelectionChange={setSelection}
        rowActions={() => [
          { label: "Rename", icon: <Pencil aria-hidden />, onSelect: () => undefined },
          {
            label: "Move to trash",
            icon: <Trash2 aria-hidden />,
            danger: true,
            onSelect: () => undefined,
          },
        ]}
      />
      <Row label="The end of a long list, which asks for more as it scrolls into view">
        <LoadMore hasMore onMore={() => undefined} status="Showing 50 of 1,200" />
        <LoadMore hasMore loading onMore={() => undefined} />
      </Row>
    </Section>
  );
}

function LoadingSection() {
  return (
    <Section
      id="loading"
      title="Loading"
      intro="A skeleton of the final shape after 200 ms; a spinner only inside what is busy."
    >
      <div className="gallery__grid">
        <Card title="Skeleton">
          <div style={{ display: "grid", gap: 12 }}>
            <Skeleton width="50%" height={20} />
            <SkeletonText lines={3} />
          </div>
        </Card>
        <Card title="Spinner">
          <Row>
            <Spinner label="Loading" />
            <Spinner size={24} label="Loading" />
            <Button loading>Saving</Button>
          </Row>
        </Card>
      </div>
    </Section>
  );
}

function StateSection() {
  const failure = new NoviError(
    "datasource-unavailable",
    "Novi could not reach the database at db.internal:5432. Check the host and port, and that this server may connect to it.",
    {
      details: { host: "db.internal", port: 5432 },
    },
  );
  return (
    <Section
      id="states"
      title="States"
      intro="Every view that shows data has these, designed rather than improvised."
    >
      <div className="gallery__grid gallery__grid--wide">
        <Card>
          <EmptyState
            title="No dashboards yet"
            action={
              <Button variant="primary" icon={<Plus />}>
                New dashboard
              </Button>
            }
            size="compact"
          />
        </Card>
        <Card>
          <ErrorState
            title="This card could not load"
            error={failure}
            onRetry={() => undefined}
            size="compact"
          />
        </Card>
        <Card>
          <ErrorState
            title="Could not run"
            error={failure}
            onRetry={() => undefined}
            size="small"
            align="center"
          />
        </Card>
        <Card>
          <NoAccess what="this collection" size="compact" />
        </Card>
        <Card>
          <EmptyState
            title="No rows match"
            description="Status is Paid, and Created at is in the last 7 days."
            size="compact"
          />
        </Card>
      </div>
      <Row label="Notices">
        <Notice
          role="note"
          action={
            <Button size="compact" icon={<ArchiveRestore />}>
              Restore
            </Button>
          }
        >
          This collection is in the trash, so people do not see it.
        </Notice>
        <Notice tone="success" title="Connected">
          PostgreSQL 16.4
        </Notice>
        <Notice tone="danger" title="Sync failed">
          The database refused the user name or password.
        </Notice>
      </Row>
    </Section>
  );
}

function ShellSection() {
  const unreachable = new NoviError(
    "unavailable",
    "Novi's server could not be reached. Check your connection, then try again.",
    {
      details: { reason: UNREACHABLE },
    },
  );
  return (
    <Section id="shell" title="Shell" intro="States of the frame around every page.">
      <div className="gallery__frame">
        <div className="gallery__frame-label">The server is not reachable</div>
        <div className="app-standalone">
          <div className="app-standalone__inner">
            <Logo />
            <ErrorState
              title="Novi's server is not reachable"
              error={unreachable}
              onRetry={() => undefined}
              align="center"
            />
          </div>
        </div>
      </div>
      <div className="gallery__frame">
        <div className="gallery__frame-label">Sidebar items: active, normal</div>
        <div style={{ padding: 12, maxWidth: 260, background: "var(--stone-1)" }}>
          <nav className="app-nav" aria-label="Sample">
            <a className="app-nav__item" aria-current="page" href="#shell">
              <House aria-hidden />
              <span className="app-nav__text">Home</span>
            </a>
            <a className="app-nav__item" href="#shell">
              <Database aria-hidden />
              <span className="app-nav__text">Browse data</span>
            </a>
          </nav>
        </div>
      </div>
    </Section>
  );
}
