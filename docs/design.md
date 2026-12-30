# Design

How Novi looks, reads, and behaves. The tokens are in
`apps/web/src/ui/tokens.css`; this page says what they are for.

- [Who it is for](#who-it-is-for)
- [Principles](#principles)
- [Color](#color)
- [Type](#type)
- [Logo](#logo)
- [Space, shape, and depth](#space-shape-and-depth)
- [Layout](#layout)
- [The question sentence](#the-question-sentence)
- [Dashboards](#dashboards)
- [Words](#words)
- [States](#states)
- [Accessibility](#accessibility)

## Who it is for

Three people use Novi, and the first one sets the bar:

| Person | Wants | Must never need |
| --- | --- | --- |
| Someone in sales, support, or finance | An answer, a chart, a dashboard to check each morning | SQL, a schema diagram, a manual |
| An analyst | Speed: SQL, joins, custom columns, parameters | To fight the builder to do something precise |
| An administrator | To connect data and decide who sees what, with confidence | To guess what a permission does |

## Principles

Novi should feel clutter-free, intuitive, minimal, and modern. When in
doubt, take something away.

1. **The data is the color.** Chrome is quiet: neutral surfaces, one ink,
   hairlines. Charts carry the saturated colors, so a dashboard reads as its
   data, not as its frame.
2. **A question reads as a sentence.** What a question asks is always
   written out in plain words that can be edited in place.
3. **One obvious next step.** Every screen has one primary action. Empty
   screens say what to do and offer it.
4. **Defaults before options.** A new chart is already the right chart for
   its data; settings refine it. Advanced options are one click further,
   never in the way.
5. **Nothing is lost.** Edits can be undone; leaving unsaved work asks
   first; destructive actions say what they destroy and, for questions,
   dashboards, and collections, can be reversed from the trash. What
   cannot be reversed says so ([below](#what-cannot-be-undone)).
6. **Say what will happen.** Buttons name their effect; errors say what
   went wrong and what to do; a destructive action says what it destroys
   when it is confirmed.
7. **Few words.** The app is not its own manual. A screen shows what it is
   for by what is on it: a title, labels, controls, the data. Explanation
   lives in the documentation ([How much to say](#how-much-to-say)).

## Color

Novi is named for a town on the Adriatic; its palette is that coast in
winter: limestone, deep bay water, and the yellow of mimosa in bloom.

| Token | Light | Dark | Used for |
| --- | --- | --- | --- |
| `--stone-0` | `#F2F4F3` | `#0D181B` | The page behind everything |
| `--stone-1` | `#FFFFFF` | `#14232A` | Cards, panels, the editor |
| `--stone-2` | `#E9EDEC` | `#1B2E35` | Wells, hovered rows, chips |
| `--line` | `#D8DFDE` | `#27393F` | Hairlines and control borders |
| `--ink` | `#10262B` | `#E7EEEE` | Text |
| `--ink-2` | `#51666B` | `#9BAEB1` | Secondary text, icons |
| `--ink-3` | `#7F9195` | `#6F8488` | Placeholders, disabled |
| `--bay` | `#0B5C66` | `#62C6D0` | Primary buttons, links, the active item, the step of the [logo](#logo) |
| `--bay-strong` | `#084850` | `#8ADBE3` | Their hover and pressed states |
| `--bay-wash` | `#E2F0F1` | `#143A41` | Selected rows, the active nav item's ground |
| `--mimosa` | `#F2C230` | `#F5CB45` | The marker: what is selected or being edited, focus rings, the ball of the logo |
| `--mimosa-wash` | `#FDF3CF` | `#3A3212` | The marker's ground behind text |
| `--on-ink-accent` | `#F2C230` | `#0B5C66` | What can be pressed on a ground of `--ink` (a toast's action), and its focus ring |
| `--danger` | `#B3261E` | `#FF8A80` | Destructive actions, errors |
| `--success` | `#1F7A4D` | `#6FD3A0` | Confirmations |

- **Bay** is for what can be pressed. **Mimosa** is for where attention is:
  it marks, it never fills a button. Text on mimosa is always `--ink`.
- Dark mode is the same bay at night, not black. It follows the system
  setting unless a user chooses.
- Chart colors are Herceg's categorical, sequential, and diverging
  palettes, which are checked for color-vision deficiencies and contrast.
  Chrome colors are not used as series colors.
- Every text and control color meets WCAG AA contrast on the surface it
  sits on, in both themes.

## Type

One family: **Atkinson Hyperlegible Next**, bundled with the app (no
requests to a font service). It was drawn so that characters cannot be
mistaken for one another, which is what tables of numbers and identifiers
need: `0` and `O`, `1`, `l`, and `I` all differ. Atkinson Hyperlegible Mono
is used for SQL only.

| Role | Size / line | Weight | Used for |
| --- | --- | --- | --- |
| Display | 28 / 34 | 650 | A question's name, or the sentence of one with none; dashboard titles |
| Title | 20 / 28 | 650 | Page titles, dialog titles |
| Heading | 16 / 24 | 650 | Card titles, section headings |
| Sentence | 16 / 26 | 400 | What a question asks, under its name |
| Body | 14 / 20 | 400 | Everything else |
| Small | 12.5 / 18 | 400 | Captions, metadata, axis-adjacent text |
| Code | 13 / 20 | 400 (mono) | SQL |

- Numbers in tables, tiles, and anything that is compared use tabular
  figures (`font-variant-numeric: tabular-nums`).
- Sentence case everywhere. No all-caps labels and no letter-spaced text.
- Line length stays under 75 characters for prose (descriptions, help).
- What a person wrote, shown to be read, breaks anywhere rather than widen
  the page: a name, a description, or a value may be one long run of
  letters. `base.css` says so for every heading and paragraph, and a grid
  that holds such text has columns that may shrink (`minmax(0, 1fr)`).
  The `long-text` walkthrough measures the pages.

## Logo

<img src="../apps/web/public/favicon.svg" width="56" height="56" alt="The Novi mark">

A stair step with a mimosa ball in its notch: Herceg Novi is the city of
stairs, and Novi turns a cell of a table into a point.

**Construction**, on a 16-unit square that the mark fills:

| Part | Drawn as |
| --- | --- |
| Step | The square less its top-left quarter, so each arm is 8 units thick. Outer corners rounded by 1.5 units, the inner corner by 0.75. |
| Ball | A circle 7 units across in the notch, touching the square's top and left edges, 1 unit from the step. |

- **One drawing serves every size.** The step's edges are the square's
  edges and its halves, so they fall on whole pixels at any even size. Show
  the mark at even sizes.
- **Smallest size**: 16 px.
- **Clear space**: a quarter of the mark's width on every side. A tab icon
  fills its square.
- **Beside the name**: the mark at 28 px, the name 8 px to its right.

**Colors**

| Version | Step | Ball | Ground |
| --- | --- | --- | --- |
| In the interface | `--bay` | `--mimosa` | A surface: `--stone-0`, `--stone-1`, `--stone-2` |
| App icon | `#FFFFFF` | `#F2C230` | `#0B5C66`, filling the square |
| One ink | `--ink`, or white on a dark or colored ground | The same ink | Anything the ink contrasts with |

**Files**

| File | Holds |
| --- | --- |
| `apps/web/src/ui/Logo.tsx` | The mark in the interface, colored by the tokens |
| `apps/web/public/favicon.svg` | The tab icon, which follows the system's light or dark setting |
| `apps/web/public/favicon.png` | The tab icon on a tile, for browsers that do not draw the SVG |
| `apps/web/public/apple-touch-icon.png`, `icon-192.png`, `icon-512.png`, `icon-maskable-512.png` | The app icon, named by `manifest.webmanifest` |
| `apps/web/scripts/icons/` | The drawings the PNGs are rendered from: `node apps/web/scripts/icons.mjs` |

**Do not**

- Rotate, mirror, or stretch it: the step rises to the right and the ball
  sits at the top left.
- Recolor it outside the three versions, swap its two colors, or add a
  gradient, a shadow, or an outline.
- Put a tile behind it in the interface, or use the app icon where the mark
  alone fits.
- Use the colored mark on a ground the step does not contrast with, such as
  bay or a photograph: use one ink there.
- Move, resize, or replace the ball, or set a letter in the mark.

## Space, shape, and depth

- **Spacing** is a 4 px scale: 4, 8, 12, 16, 24, 32, 48.
- **Radius** follows size: 4 px for chips and inputs' inner parts, 6 px for
  controls, 10 px for cards and dialogs. Nothing is a pill except a count.
- **Depth** is for what floats. Cards and panels sit flat on the page with
  a hairline; only menus, popovers, dialogs, and a card being dragged cast a
  shadow.
- **Frames are for data.** A frame goes around a result, a list, or
  something that floats. A form sits on the page without a box. Frames are
  never nested, and a thing has a hairline or a tint, never both.
- **One filled button on a screen**: its primary action. Everything else is
  quiet until hovered or focused.
- **Icons name actions.** An icon stands for a thing that can be pressed or
  a kind of thing in a list. None is put beside a heading, a label, or a
  message to dress it: states, notices, toasts, field errors, and badges
  are words alone. A list whose rows are all one kind leaves the kind's
  icon out.
- **Notices** (what needs attention now: a failed sync, something in the
  trash, what a test found) are a tint with no hairline and no icon, a line
  of words, and at most one action.
- **Toasts** confirm an action in its own words ("Saved", "Moved to the
  trash") with at most one action, such as Undo. One confirmation shows at
  a time: a newer one takes the place of the one before it, and ones
  without an action that arrive together are one toast that says each
  ("Renamed. Saved"). A failure stays beside it until it is dismissed or
  its time is up. Only a toast takes clicks, never the space around it;
  toasts sit under a dialog's overlay, and never cover a control: at the
  bottom of the window where that is clear, otherwise in the lowest band
  that holds no control (nor a bar marked `data-toast-clear`), at any size
  and zoom. An action that needs the screen it was offered on goes when
  the person leaves it; what the toast says stays. A toast never says what the page itself shows (no welcome on
  arriving).
- **A name edited in place** reads as a title, at the title's size. A
  question's takes as many lines as it needs, in the field too; any other
  too long for its line ends in an ellipsis, and shows from its start while
  nobody types in it.
- **The line under an answer** says how many rows and when it ran; how
  long it took only when that was a second or more.
- **Density**: controls are 32 px tall (28 px in toolbars and tables);
  table rows 32 px.
- **Motion** answers an action: a popover opening, a card settling after a
  drop, a chart easing to new data. Nothing animates on its own. All motion
  is removed under `prefers-reduced-motion`.

## Layout

```
+-----------+--------------------------------------------------+
| Novi      |  Collection / Sales            [Search  Ctrl K]  |
|           |--------------------------------------------------|
| + New     |                                                  |
|           |   page                                           |
| Home      |                                                  |
| Browse    |                                                  |
| data      |                                                  |
|           |                                                  |
| Collections                                                  |
|  Sales    |                                                  |
|  Finance  |                                                  |
|  My items |                                                  |
|           |                                                  |
| Admin     |                                                  |
| (you)     |                                                  |
+-----------+--------------------------------------------------+
```

- A sidebar 232 px wide with words beside every icon; it collapses to icons
  on narrow windows and hides on phones behind a menu button.
- **New** is the one filled button in the sidebar: a question, a SQL
  query, a dashboard, or a collection. A question is offered, there and
  wherever else one is started, except to someone with no data to ask it
  of: no table and no saved question they may build on, and none to come
  from a first sync. Until the server has said so, or where the latest
  asking failed, it is offered. What is made from a collection's page,
  from there, the sidebar, or the palette, is offered to be saved in it
  when the person may add to it, and in their own collection otherwise.
- The header holds the trail back (breadcrumbs) and search. A trail shows
  only when it has somewhere to go back to: a page one level down shows
  none, since its title already says where you are. A question, a
  dashboard, and a collection have the same trail: the collections they
  are in, from the top, each a link. The sidebar opens down to the
  collection the page is in, and marks it; where its level is longer than
  the part read, it stands after Show more. Above it, more is read only
  when pressed for: a scroll never pushes it away. Where the bar has no
  room for a trail, on a phone above all, it is one link back to the place
  the page is in, "‹ My items", cut short if even that is too long: the
  page's title says the rest. Page actions sit at the right of the page's
  own title row, the primary one last.
- **Home** begins with the dashboards in shared collections, those the
  person opened first; then what else they opened, or, for someone with
  nothing there, the questions changed last. Eight dashboards at most,
  with a quiet "All dashboards" when there are more. A list with nothing
  in it is not shown. With no data but the sample's, whoever may add a
  data source has **Connect your data** above them.
- Search (Ctrl K) finds questions, dashboards, collections, and tables by
  name, beside the places to go and things to create. A table says which
  data source it is in, and choosing it starts a question on it. Names
  that match alike come with dashboards before questions, and what others
  can open before one's own. The two searches answer apart: one that
  failed says so, with Retry, under what the other found.
- Content is left-aligned on a 12-column grid with a 1200 px reading
  measure for lists and forms; dashboards and questions use the full width.
- Every page starts with the same title row: its title, its subject's own
  line under it where it has one (a collection's description, a data
  source's engine), and its actions at the right. A saved question's name
  and description are changed where they are read, by whoever may; where
  there is no description, its menu offers to add one. A question or a
  collection in the trash says so under its title, with Restore for whoever
  may.
- Places to go (the kinds of database, a source's tables, Home's lists)
  are one list in one frame, its rows a table's height and inset. On a
  phone a name there has a line of its own, and shows whole. Things to act
  on are a table.
- **Equal names are told apart by where things are.** In a list of things
  from many places (search, Home, the pickers of questions, of dashboards,
  and of data, the trash) the line under a name is the collection it is in.
  Its description follows only in search, and only where the words were
  found in it alone. A person's own collection is "My items" to them
  wherever it is named.
- Admin is the same shell with its own sidebar, entered and left through
  one link, so people always know which mode they are in. It opens on the
  first area the person may manage: Data sources, for an administrator. On
  a phone the button that opens its sidebar reads "Admin".

## The question sentence

A question is shown, and edited, as a sentence of parts:

```
  Sum of Total  from  Orders  by  Created at: Month  and  Product category
  where  Status is Paid  and  Created at is in the previous 12 months
  sorted by  Sum of Total, largest first                    [ + add ]
```

- Each part (a measure, the table, a grouping, a filter, a sort) is a
  phrase with a mimosa underline. Clicking one opens a popover that edits
  only that part; the rest of the sentence stays put.
- **The list of measures finds columns.** Nothing typed, it lists the
  summaries. A word of a column's name offers the summaries of it whole:
  "total" finds "Sum of Total", "Average of Total", and choosing one adds it
  at once.
- **Amounts first.** Where a column is chosen to add up, average, or group
  by, the keys of a table come after its other columns, so the list never
  starts on one while there is another. To count distinct values, and to
  join, keys keep their place at the top.
- **A question with a name** (a saved one, or a dashboard's own) has it as
  the page's title, its largest text. The sentence reads under it, smaller
  and in regular weight, its parts told by their underline: only what the
  question holds, and Add at its end. The name of a question in SQL is as
  large.
- **A saved question's header** has **Share** and **Add to dashboard**, both
  quiet, before its menu. Under 1240 CSS pixels, where they and the save
  buttons leave a name no room, Add to dashboard is first in the menu
  instead. It is never in both.
- **Subscribe** is in the menu of a question and of a dashboard only where
  Novi can send reports, and not on a question with unsaved changes, which a
  report would not have. Where nothing can be sent yet, an administrator has
  **Set up email** at the end of the menu, which leads there, and nobody
  else sees anything. The page knows before the menu opens (`Me.delivery`).
- **A question with no name yet is its sentence**, set as the title, with
  prompts for the parts that say what a question is: "pick what to
  measure", "group by", "filter" while there is none, and `+` (another
  measure, grouping, or filter) once there is one. Sorts and the row limit
  are offered in Add alone, and show in the sentence once they hold
  something.
- Connecting words (`from`, `by`, `where`, `and`) are plain text, written
  by the app.
- The sentence is the question's default name, so a chart always says
  what it measures. A unit of time left to Novi is not in the name, which
  stays when the period changes: "Count from Orders by Created at".
- A large table opens with a recent period in the sentence
  ([Opening a large table](architecture.md#opening-a-large-table)): a
  phrase like any other, changed and removed as one. No notice explains
  it; an answer it leaves without rows says so.
- **A grouping by time** starts as "Created at: Automatic": Novi takes the
  unit that fits the period shown. Once the question is answered the
  phrase says which, "Created at: Automatic (Week)"; while a change is
  being answered it says "Automatic" alone. Its editor offers Automatic
  first, with the unit it would take now at the end of its row (nothing
  where the page cannot know it before the answer), then every unit it can
  take, by name: from a minute for a time, a day for a date. One a person
  names stays whatever period is shown.
- The result is drawn under the sentence and updates as the sentence
  changes. A visualization is suggested from the result; one written in SQL
  starts as a chart only where that shows every row and column of it.
- **One control says how the answer looks**: first in the bar over it, a
  button with the icon and the name of what is drawn now ("Line", "Table"),
  whether a person chose it or Novi did; with no answer on screen (none yet,
  a failure, a run stopped), the one chosen, or "Automatic". It opens the
  others, best fit first; **Settings**, beside it, opens the settings of the
  one drawn. The two panels open in one place, at the right of the answer,
  one at a time, and closing one gives its button the keyboard back. Under
  1024 CSS pixels a panel floats over the answer: it takes the keyboard as
  it opens, the answer takes nothing until it is closed, and Escape closes
  it.
- **The bar takes one line**: under 640 CSS pixels **Download** is its icon
  alone, under 380 **Settings** is too, and a long name of a visualization
  ends in "…". Where the bar has no room for a run under way, it is said
  over the top of the answer it will replace, so nothing moves as runs come
  and go.
- **Show as table**, beside them while an answer is drawn as anything else,
  shows its rows, and is pressed for as long as it does. It is a way of
  looking, not a change: nothing is saved or undone, and choosing a
  visualization ends it.
- **Add**, at the end, offers every kind of part in one list: filter,
  summary, grouping, sort, row limit, data from another table, a column
  of your own, which columns to show, and, once the question is
  summarized, a filter on the result.
- Under 720 CSS pixels wide or 480 high (a phone, a laptop at 200% zoom)
  the prompts fold into Add, the title (the name, or the sentence that
  stands for one) is set at title size, a sentence under a name at body
  size, and a sentence longer than three lines shows them, fading, with
  **Show all** and Add in a row under it.
- **Data from another table** is a table or a saved question, of the same
  data source or of another
  ([Questions over several data sources](architecture.md#questions-over-several-data-sources)).
  Through a foreign key the pair is the key's and the join
  is added at once; otherwise a column of each is paired, the second
  offered by the first's type. Which rows stay is asked in words: "Every
  row of Orders" (the default), "Only rows that match in both", and
  "Every row of both" where the engine can. It reads "with Products",
  "with matching Products", "with all Products". Where a row can match
  several and that changes a summary, the join carries a warning naming
  those summaries; no summary carries one.
- **A number of bins** is about how many there are, and says so: "About 10
  bins", "Total: about 10 bins". Where only some of the column's values
  have been seen, the grouping carries a warning that there may be many
  more, and what to do: filter it to a range.
- **A column of your own** is a name and a formula; it reads ", adding
  Net". A formula names columns in brackets and calls functions by name:
  `[Total] - coalesce([Discount], 0)`, `sum([Net]) / count()`. Typing
  offers the columns and the functions the engine has; once typing
  stops, each problem is marked where it is and said under the field,
  with the type the formula gives. The same field writes a summary by
  formula (Summary, then Formula).
- **Which columns to show** chooses and orders them; it reads "showing 5
  columns". All columns adds nothing to the question.
- **A filter on the result** filters what a summary returns: ", keeping
  months where Count is more than 10" (the grouping's unit of time, or
  "rows"). The person never hears of steps.
- **Saved questions** are offered beside tables wherever data is chosen.
  One in SQL whose columns are not known until it runs says so, and opens
  to be run first.
- **Clicking a number** offers its rows first: "See these Orders", then the
  same in a smaller period or bin, then "Split by…", then one entry, "Filter
  by this value", which opens the comparisons (is, is not, less than, more
  than) as "Split by…" opens its columns: in a menu beside it, and on a
  phone in its place, with the way back first. A comparison that is the only one
  stands by itself in its own words, and so do all of them where a click
  offers nothing else, as on a cell of a table of rows. The order is the
  query library's, so it is the same wherever a number is clicked. A choice
  that goes to another question leaves the keyboard to its page; one that
  filters the dashboard gives it back to what was clicked.
- **View the SQL** shows what the sentence compiles to. **Edit as SQL**,
  beside it for whoever may write SQL on that data source, opens a new SQL
  question of the statement; it no longer follows the sentence, and the
  dialog says so.

## Dashboards

- **Viewing** is the default. Cards have a title and the chart, at their
  final size before any answer; a card's menu appears on hover or focus,
  and how old a cached answer is shows there too, in the editor as well. An empty dashboard says
  "Nothing here yet." and offers "Add a question".
- **Its description** is on the page, under its name, as it was written.
  In the editor it is a field in the same place, part of the draft as the
  name is; where there is none, **Add** offers one.
- **The page's menu** does what the dashboard's row in its collection
  does: **Move**, **Move to trash** (which goes to its collection, with
  Undo), and **Make a copy**, which asks what a new dashboard asks, with
  the name and description filled in, and opens the copy. Whoever may see
  a dashboard may copy it, into their own items where they may not add to
  its collection. Where cards are left out of a copy
  ([which](architecture.md#dashboards)), one sentence under the dialog's
  title says how many and why ("2 cards will not be copied: you can't see
  them, or they are built on a question that is not copied."), and the
  message that it was made says how many were. A saved question's menu has
  the same **Make a copy** for whoever may build on its data; with unsaved
  changes, "Save as new" beside them does that. Each is asked of the
  dashboard as it was when its dialog opened: when someone else saved it
  since, the dialog says so, names the dashboard as it is now and keeps
  what was typed, the page shows theirs, and pressing again is asked of
  that. An answer that comes after its dialog closed changes nothing in the
  next one.
- **In the trash**, the page says so in one line, with **Restore** for
  whoever may take it out; it is then the page it was.
- **A card without a value its question needs** says so quietly in the
  answer's place, and nothing is asked: "Status needs a value" with
  **Choose a value** where a filter gives it. Where none does, whoever may
  edit the dashboard reads the variable's name and what mends it, and
  anyone else "This question needs a value nobody set here". While it
  waits it offers no file and no picture, on the card or opened large.
- **A card's title and a section's heading can always be read whole**, to
  tell two cards apart. On a phone, where cards stand in one column, they
  take as many lines as they need, and the card grows by those lines: its
  answer is as tall as under a title of one. At wider sizes they stand on
  one line; one cut short there shows its whole text to a pointer over it,
  and a screen reader always reads it whole.
- **Expand**, first in a card's menu, shows the answer on screen at the
  window's size inside the dashboard: with the dashboard's filters (said
  under its title), its rows by **Show as table** as on the question's
  page (the card's menu has the same), with its download (its rows,
  and the chart as a picture) and the drills a click offers, from the same
  reading and answer as the card. A table that reads on opens as the card
  shows it (its sort, its groups open), and the card shows it as it was
  left there; it holds under another value of the dashboard's filters, and
  its file is in the order on screen. A pivot that reads on shares one
  model between the card and Expand. Its headings, totals, sort, rows
  already read and the place it was scrolled to go with it: Expand opens
  where the card was left, and the card comes back where Expand was left.
  Only the top view sets the viewport. Refresh in either reads the card
  again for both. The address names it (`~expand`), so Back closes it as Escape does; on a phone
  it fills the screen. "Open saved question" goes to the saved question as
  saved.
- **Editing** is the same page: nothing moves. The header's actions become
  Undo, Redo, **Add** (a saved question, a new question, text, a heading,
  a link, a tab), **Discard**, and **Save**, and the header that holds
  them stays in view under the top bar however far the page scrolls;
  cards are dragged by their header and resized from a corner or edge,
  with a guide where they land. Nothing changes for other people until
  Save.
- **Adding saved questions** takes several at once: each is checked in
  the list (a click, or Enter on the one the keyboard is on), what is
  checked stays checked across searches, and one "Add 3" places them in
  the order they were checked, as one step of Undo. Replacing a card's
  question takes the one clicked. Until they are on the dashboard, Save
  waits and a line above the cards says so; one that could not be added
  is named there, with Retry and "Leave it out".
- **"Edit question"**, in the menu of a card that shows one of the
  dashboard's own questions, opens it where it was made: the builder, or
  the SQL editor. For someone who may not write SQL on its data source,
  the menu says so in a line in its place; the rest of the menu is as for
  any card. The entry is there only once the page knows they may: until
  then a line says it is being checked, and where it could not be, a line
  says that, with **Check again**. It stays the dashboard's through a drill,
  other data, and SQL, its name still the page's title: it is the one
  "Apply to dashboard" changes. Applying it names the filters that will stop
  filtering it, because the variable or column they were wired to is gone or
  is of another type.
- **A refused save** is said where it is mended: at the filter's setting
  or the name, and otherwise in a line above the cards that names the card
  or question, says why, and leads there.
- **On a phone** a dashboard is edited in the layout a phone shows: cards
  in one column, each moved a step up or down from its menu, what is added
  going last. There is no dragging or resizing there; each card keeps its
  place on the desktop grid, which a step changes as little as it can.
  An empty dashboard offers "Add a question" at every size to whoever may
  edit it.
- **Filters** sit in a bar under the title, each a button that says its
  value; on a phone they are one button that opens a sheet. **A filter is
  a column.** "Add a filter" lists the columns the dashboard's questions
  have, by table, each with how many questions it would filter ("7 of 8"):
  what most questions read first, keys last in their table, then what one
  question alone calculates, and the variables of SQL. Choosing one makes
  the filter in one step of Undo: named after the column, of the kind its
  type gives, and wired to every card that has it. The list says that
  questions are still being read, or could not be, with Retry. A card
  whose question comes later is wired as it comes, in the step that chose
  the column whatever was edited since. Save waits for it, with a line
  above the cards ("Connecting 2 questions to the filters. You can save
  when they are read." and **Don't wait**); one not waited for, or that
  cannot be read, is not connected, unless it was to that column already. Two
  tables of one name say their data source or schema, or, where the person
  knows neither, a question that reads them: "Orders (Shop)".
- **A filter's settings** begin with its name and its **Column**, which
  opens the same list. Another column rewires every card at once, and so
  does its own chosen again. The condition stays where the cards the list
  counts for the column take it; a default and a list of its
  own go, but for periods and days, which mean the same on any date; the
  name follows unless a person gave it. A date is asked for as a period or
  as a day under **Condition**. Where a saved filter may be on a card the
  person cannot see, whose wires a save keeps, **Column** stays shut and
  says so.
- **What it filters card by card** is folded under **Questions**, with how
  many of them it filters. It opens by itself when a card stands out: one
  on another column, which is named with its table; one that reaches the
  column in more than one way, which is not filtered until a way is
  chosen; one that no longer matches; or one that could not be read, which
  is not counted, and whose wire stays and reads "Connected". Each card is
  wired there by hand, to its column, "Not filtered", or "No matching
  column"; one the filter reaches by two columns has a line for each.
  Where no column leads, **Column** says "Several columns".
- **A value its filter cannot take**, as a report's link holds once the
  filter is on another kind of column, is never left out: the cards refuse
  it, and a line above them names the filter and offers to clear it.
- **A filter's choices**, in its settings, come from the values of its
  columns, from a list of its own, or from whatever is typed (any day, any
  period, yes or no, for the kinds that pick rather than type). The
  columns are offered only where the filter's control lists values. A list
  of its own is edited under that choice: a line for each choice, with its
  value, a label beside it, and a menu that moves it or removes it; the
  last line is empty and becomes a choice as it is typed in, and Enter
  goes to the next. A new list starts with the filter's default in it, and
  one left for another source is there again on coming back, for as long
  as the dashboard is being edited. What is wrong
  with a choice is said at its line once the person leaves it; where the
  filter must have a value and its list has none, the last line asks for
  one or another source. A day that is not finished is a choice without a
  value. None of these can be saved. A default
  the list does not hold is said at Default and has to be changed before
  saving; one the columns do not hold now is said there too, and stays.
- **Full screen** shows the dashboard without the app around it, laid out
  as on its page. Everything it opens shows there: its filters, menus,
  drawers, dialogs, and messages. A browser takes Escape for itself to
  leave full screen; what was open is then still open in the page, with
  what was typed in it, and the next Escape closes it.
- **The header's buttons are whole**, in the page and full screen. Where
  they do not fit beside the name they stand on a line under it, and on
  more lines where one is too narrow for them all; a long name wraps
  above them. Their order is one on every page: icons that act at once,
  **Share**, the menu, and the page's main button (Edit) last.
- **Share** is in the header while viewing, as on a saved question's
  page: who can open it, in one sentence, which also says who of them can
  see its data where some cannot ("Everyone can open this question, but
  only Analysts and Sales can see its data"); its link, one field with
  Copy at its end; and, where only its owner and administrators can open it, a move to a collection
  others can open, chosen there. The questions on it that its new readers
  could not open are listed and move with it, in the same act: the
  person's own checked, someone else's unchecked, saying when that person
  would no longer be able to open it. What the server would refuse is
  said under the place chosen, and Move waits. While a shared dashboard
  holds questions its readers cannot open, its editors see it said once,
  above the cards, with Share. Where the person may add to no shared
  collection, Share says to ask an administrator. Move, for one thing,
  says the same of the place chosen: who could see its data there, whose
  items it would leave, and a refusal.
- **The link in Share opens what is on screen.** Where the page shows other
  than its defaults (filters, the tab, the values of a SQL question),
  "Keep the filters" stands above the link, checked, with what they are in
  the controls' own words: "Status is Completed · Tab: Notes". Unchecked,
  the link is the bare address. The link is made from the values, never
  from the page's address, so the auto-refresh, a card expanded, or a
  question being added never goes along. What would make an address too
  long is not cut: the link goes without it, and a line says so.
  "Copied" stands on one Copy at a time, the last pressed: it goes from
  the others at the press, and from this one when the link changes. The
  filled button is Move where there is a move to make, and Done otherwise.
- **A SQL question opened on values in its address keeps it true**: a
  variable changed there is changed in the address, and one back at its
  default leaves it, so a reload shows what was on screen. It adds nothing
  to go Back through. Opened by its bare address, a question keeps that.
- **Clicking a chart** opens a small menu at the point clicked: filter this
  dashboard by the value first, then, under a line, for people who may build
  questions, what opens one: the [drills](#the-question-sentence) in their
  order. There, the filter among them reads "Filter in a new question", so
  it is not taken for one of the dashboard's.
- A card that cannot load says why and offers Retry; it never blanks the
  dashboard. When the run itself failed (the server could not be
  reached, or the connection closed before the answers arrived), the page
  says it once above the cards, with one Retry, and each card says only
  "Could not run". A card that failed for itself says why, even when
  others failed in the same words. A card whose question the person
  may not see says so, without its title.
- One filled button: **Save** while editing. A destructive choice beside
  it (removing a filter, discarding changes) is a plain button.

### Public pages

A visitor sees the title, tabs, filters and cards in the dashboard grid.
A single question uses the page for its answer. The visitor's system
chooses light or dark. On a phone the filters open in a sheet, with cards
in reading order. The grid is as wide as the page and never wider, here
and wherever else it is put, whatever its cards hold. There is no
navigation, sign-in prompt, branding, card menu, download, picture command
or drill. A card that cannot answer says so in one line and offers Retry.
A chart that cannot be drawn says so and what to try, whatever made it
fail, and nothing of what was thrown. A changed page reloads once and
offers Reload if it cannot catch up. A closed link replaces everything with
“This link does not work. Ask whoever sent it for a new one.”

In Share, distinguish access in Novi from an address anyone can use.
Before publishing, say what decides whether to go on, each on a line of its
own and none of it folded, in this order: the item and its card count; the
filters a visitor can change; the cards left out, each with why and what to
do; what changed since the link was published; and what needs care, by the
names of the cards: a dashboard not everyone in Novi can open, a question or
data not everyone can see all of, single rows, SQL, and a question that will not answer. A line that has nothing to say is
not there. Each name stands on a ground of its own, never in a list joined
by commas. Everything else the link shows is one disclosure under them,
closed, in the words a table's headings have ("Created at: Month"), with
SQL's own names where it has no other. The label is filled in once the
links there are have been read, unlike any of theirs, so the
button works at once, and how long answers are reused is an advanced
option. For a dashboard of eight cards the button is in view at 1440 × 900. Making a link closes on its row in the list, with the keyboard on
its **Copy**, which gives the address again whenever it is pressed. An address
is on screen only where the browser refuses to copy it. A link that does not
work, or whose address Novi does not have, offers no Copy. Show its fixed
reference beside the label, preserving blanks. In an item's own list a line
under them has the state, the publisher and the day, the end date where there
is one, and how long answers are reused where it is not the default; the item
is named above the list and not again. Admin's list, which holds many items,
names each.

## Words

- Name things as people do: *data source*, *table*, *question*,
  *dashboard*, *collection*, *group*. Not *card*, *dataset*, *model*,
  *entity*, or *resource* in the interface.
- Buttons say what happens: **Save question**, **Add to dashboard**,
  **Connect**, **Test connection**, **Move to trash**.
- "For good" is kept for what nothing takes back: **Delete for good**,
  **Remove for good**. What goes to the trash is moved, never deleted.
- An action keeps its name through its flow: the button **Save** leads to
  the message "Saved".
- Errors name the problem and the fix: "Novi could not reach the database
  at db.internal:5432. Check the host and port, and that this server may
  connect to it."
- Empty screens invite, in one line with one action: "No dashboards yet."
  and **New dashboard**.
- **Who can open it** is said wherever a collection is offered or shown,
  in a word or two: "You and admins", "Everyone", or the groups' names. A
  picker says it of what is chosen and beside each choice; the sidebar
  beside each collection at the top (the root first, by its name, open to
  what it holds) and where it differs from the collection above; a
  collection's page under its title ("Everyone can open it").
- A dialog that saves is filled once each time it opens. A better name may
  replace a suggested one nobody typed over; once it says where the thing
  goes, only the person changes that. It saves only to a place it shows, by
  its name and who can open it: a list of collections that cannot be read
  stops choosing another, not seeing this one.
- What a group may do is written as a sentence where it is set: "People in
  Sales can see saved questions that use this data, but cannot build new
  ones."
- Inviting someone says, in one line, what they will be able to do in the
  shared collection before any group gives them more, with "Change"
  leading to that permission; no line when they could do nothing there.

### How much to say

A cluttered screen is a failed one. Before adding words, remove some.

| Rule | Means |
| --- | --- |
| A page has a title, not an introduction | No paragraph under a title saying what the page is for or how to use it. |
| A label is enough | A control has a label, and a placeholder where the format helps. If a label needs a sentence to be understood, the label is wrong. Help under a control is the exception: a few words, only where the format cannot be guessed or a wrong value does harm. |
| Space groups, headings do not | No headings inside a form, a panel, or a popover that fits on a screen. A heading is for a section someone would look for by name, one level deep. |
| A callout is for now | Banners and notes are for what needs attention at this moment: an error, a warning about what is about to happen. Never for how the product works. |
| Explain at the moment of need | What a choice means is said when it is being chosen, in a few words beside it or on the confirmation, not in advance for every choice on the screen. |
| Once | A thing is said once per screen. Nothing on screen repeats what a title, a label, or a button already says. |
| Advanced is closed | Options most people never change are behind one disclosure, closed, with a plain name: one per form, at its end ("Advanced options"). |

Explanations, background, and how-to belong in the documentation site,
separate from the app, which is made from [the guide](guide/README.md) and
the documents beside it. Planned: the app
links to it from one Help entry, and from a "Learn more" link only where a
decision has consequences a person cannot undo or see: who can read what,
credentials, deleting.

## States

Every data-bearing view has all of these, designed, not improvised. A
state is words only: a title, a second line where the title cannot say it
alone, and its one action.

| State | Shows |
| --- | --- |
| Loading | A skeleton of the final shape after 200 ms; never a spinner over nothing |
| Empty | What would be here and the action that creates it |
| No results | "No rows match", with the filters that caused it. When a table's recent period is the only one: "No rows from the previous 30 days and today", and Show all dates |
| Error | What failed, why, and Retry; technical detail behind "Show details". In a box too small for that (a small card), the title and Retry on one line, why behind "Why?" |
| No access | What is restricted and who can grant it |
| Truncated | "Showing the first 2,000 rows" with a way to download all. Rows in no particular order say so under the answer, "2,000 of about 1.2 billion rows, in no particular order", or "The first 2,000 rows the database returned" where the count is not known, and a drawing's notice says the same: "Showing 2,000 rows, in no particular order.", "Showing the first 2,000 rows the database returned." |
| A file cut short | Under the answer it was downloaded from, once the file has ended, one line until it is dismissed: "“Orders.csv” has 1,000,000 rows; the answer has more. Narrow it with a filter, or ask an administrator to raise the limit." The file's size and a row too large for it have their own way out: "Narrow it with a filter, or choose fewer columns.", "Leave out its largest column." An Excel file that met Excel's own limit, not one of the server's: "An Excel file cannot hold the next row. Download it as CSV." It leaves with that answer: once the question has run again, or shows another, a toast says it, with "Its download started at 14:02." |
| A download that broke | In the same place, one line until it is dismissed. Nothing is saved, and the line says so, then why, by what the server says happened, after how many rows, and what to do: "“Orders.csv” is incomplete and was not saved. Its download reached the time limit after 1,200 rows. Narrow it with a filter, or ask an administrator to raise the limit." That the server could not be reached is said only of a download that never began. |
| Reading on | A table the row limit cut that reads on from the database ([Large tables](architecture.md#large-tables)) has one line under it in place of Truncated's: how many rows, "300,000 rows" once the last was read or "About 300 thousand rows" by the engine's estimate; "Opened 5:41 PM", or "Data as of 5:41 PM" for a synced source; and Refresh. A reading that ended: "These rows are out of date." and Refresh. A part that failed: "Some rows could not be read." with why, and Retry. A cut table that cannot read on keeps Truncated's words, and its notice adds why. |
| Rows not shown | Under a drawing, the rows it leaves out and why: "3 rows have no Created at and are not shown" |
| Made by a newer version | A chart whose settings a newer version of Novi saved: "This chart was made by a newer version of Novi", "Update Novi to draw it.", and Show as table |

A page that cannot be read again in the background stays on screen,
with what is open or being typed in it: a line above it says "Novi
could not read this page again.", with Retry, and in full screen the
dashboard says it at its top. Only an answer that what
it shows is gone, or not the person's to see, takes the page, which
stays closed until it can be read.

Lists of people, groups, collections, and tables to manage or browse are
searched by one field (`SearchField`). While it holds words it has a
control to clear them, in place of the browser's own, which leaves the
keyboard in the field and is 44 px on a touch screen. Escape clears the
words of a list on a page; in a popover or a dialog it closes that. The
pickers of data, questions, dashboards, and commands are comboboxes with
searches of their own, and the SQL editor's reference and a filter's
values have plain fields: none of these has that control.

While a search waits for its answer, the list withdraws the previous
choices, including from Enter. Each group has its own loading and failure
state. Recently used comes first and names each table’s data source.
Tables with the same display name in one source show their schema, or
their database name if the schema is the same too. New rows keep the active choice in
place, even when a slower group arrives above it. On a touch screen a
choice and its expand button each have at least 44 px to press.

On a form that also accepts typed names, Enter adds exactly what was
typed unless the person moved to a suggestion. A repeated name stays
chosen once. Paste several lines or use Shift and Enter between names.
While words are in Browse data's search, only the data sources with a
table to show for them are listed. A data source whose tables a sync
could not read says that in place of its tables: with a link to its page
for whoever manages data sources, and that an administrator can sync it
again for anyone else. Where it still has tables, they stay usable under
one line, "Its last sync failed, so new tables may be missing.", with the
same link for whoever manages it. A search that finds nothing names the
data sources whose tables were not all read: "The list is incomplete."

When a list fails, Retry returns focus to the search. A changed form says
to reopen it, and a request limit says how long to wait. Names can still
be typed in each case.

A number field takes a plain number: digits, a point, a sign, and an
exponent, where it can be kept as written: not with too many digits, too
large, or too close to zero. One that takes whole numbers takes digits and
a sign, so not `1e3` or `1.5`. Blanks around a number are dropped. Any
other entry changes nothing, `600K`, `$600,000`, and `1 000` included: the
page keeps the value from before the edit, not the part of the entry that
is a number. The entry stays in the field to be mended, also once the
field is left, and a few words under it say what is wrong or what to type:
"Type the number with digits only, like 1000." A form around it is not
sent until it is mended or dropped.
Escape drops the edit, a number or not, and leaves open what the field is
in; the next closes it. What Enter finished is where the next edit begins.
A field whose page saves each value gives it once it is finished, never a
number on the way to it.

Where a number is needed, as in the previous 30 days, a field left empty
is such an entry too, and says "A number is needed." Where nothing means
something, as an automatic number of decimals, it is a value.

A refusal withdraws the table’s fields and any list offering it, including
recent choices, until the server answers again. A result kept on screen
from before the refusal is out of date and cannot be used.

When a saved question supplies columns for another, a failed read says
why and offers Retry in the editor or the affected card’s menu. Other
cards keep their own choices. A lost column reads as missing with its
label when known. If two choices share a label, the editor includes
their positions in the source (“amount, 1st” and “amount, 2nd”). Even
a single matching choice needs the person to select it.

A list read a part at a time is never drawn as empty because a part
failed: a first part that failed is the Error state, and a later one says
"The rest of the list could not be loaded." under what was read, with
Retry, and is not asked for again by scrolling. Every list that can fail
to load offers Retry in its failed state, by one piece (`ListFailure`):
the sidebar's collections at every level, the collection picker, search,
a filter's values. A reading a menu or panel waits for (what a click on a
card offers, what a filter can be wired to) is the same: failed, it says
why with Retry in its place, and the keyboard stays in the menu, on its
first choice once the choices come (`useItemsLoading`).

Beside a drawing, these and the settings it could not use are one line:
the first, by what changes the reading most (rows cut short or not
drawn, then values cut off, then settings not used), and where there are
more, a count ("4 more") that opens them all.

### What cannot be undone

| Done | Way back |
| --- | --- |
| A question, dashboard, or collection moved to the trash | **Undo** on the toast; **Restore** in the trash |
| A saved change to a question or dashboard | A version in its history |
| Someone deactivated | **Reactivate** |
| **Delete for good**, in the trash | None |
| **Remove for good**, for someone deactivated | None |
| A group, a data source, a sign-in provider deleted; a public link or a token stopped | None; it is made again |

- Deleting for good takes two steps apart: the trash first, then the
  trash's own page. No other screen offers it, and no toast offers Undo.
- Its dialog says "This cannot be undone.", then what goes with the thing,
  a line for each kind: counted, and named where the person may see it.
  What they may not see is in the count and never named.
- Where something still needs the thing, the dialog says what and what to
  do about it, and its button stays unavailable. Nobody is told to change
  what they may not see: it is counted, and an administrator can see it.
- The button names the act. Cancel has the focus first, Escape closes
  without deleting, and while the deletion is on its way the dialog stays
  as it was confirmed: nothing in it can be changed.
- Once done, the row goes with the dialog, before the list is read again,
  and the keyboard carries on from the page.
- When what would go changed since it was shown, nothing is deleted, and
  the dialog shows it again before it can be confirmed. When the page read
  the thing before it changed, the dialog reads both again before it asks.
- A setting that will delete things by itself is asked about when it is
  saved, if it deletes sooner than before.

## Accessibility

- Everything works from the keyboard, with a visible focus ring (2 px
  mimosa, or `--on-ink-accent` on a toast, over a 2 px surface gap).
- Going to another page moves focus to its main area, so it is read from
  the start; the first page opened leaves focus alone. An address that
  changes under what a person is on goes nowhere: a search or a tab
  written into it, or the address a first save gives what it made. Focus,
  the caret, and a selection stay, and what is typed goes on in the same
  field. A page that gives the thing on screen its own address says so
  with `ofSameThing` (`app/shell/keyboard.ts`); the shell does the rest.
- Controls are native elements or follow the ARIA Authoring Practices
  patterns; popovers and dialogs return focus to what opened them. When
  that is gone (its row was removed), focus goes to the dialog still open
  over the page, or else to the page's main area.
- Enter applies a value in a control that takes one, of a dashboard's
  filter or a SQL question's variable; where it takes several, Enter adds
  the one typed, and a second Enter applies them.
- A choice in a list that decides which control takes a value (a filter's
  condition), what is already chosen included, puts the keyboard in that
  control: the value is typed at once, and Enter adds it. Where the choice
  needs no value, or none come to choose from, focus returns to the list's
  button.
- A select, and a combobox whose list is searched, are told alike, as the
  practices' select-only combobox: named by their label, their value the
  chosen option's label (the placeholder while nothing is chosen),
  expanded while their popup is open, and naming that popup then. The
  search inside a combobox's popup is a combobox of its own, named apart.
  Holding a select’s scroll arrow only scrolls. Each press ends on its
  own release or cancellation, even outside the list. A key, second touch
  or closing and reopening the list cannot turn the hold into a choice.
- What is focused or scrolled to comes to rest below the top bar and any
  bar that stays in view, never under them; a menu whose control is partly
  out of view brings it into view before it opens.
- A table's heading keeps the focus through the sort it asks for, also
  where the sorted answer is a new run or a table that reads on.
- While an input method composes a letter, its keys (Enter, the arrows,
  Escape) are its own: no field, list, or dialog acts on them
  (`ui/composing.ts`), and what listens for keys need not ask.
- Escape closes what is on top, and that alone, from the moment it is
  shown and whatever opened it: a dialog, a panel, the command palette, a
  popover, a list, a menu. A toast that shows meanwhile stays; Escape puts
  it away once nothing else is open. What floats over the page takes its
  content's ref from `useEscape` for this.
- A tooltip shows on hover, while a finger rests on the control (which that
  press then leaves alone), and on focus the keyboard moved there, not on
  focus a closing menu or dialog hands back, and closes when a menu or
  dialog opens over it. A finger opens a menu as it lifts.
- Color is never the only signal: states also change an icon, a label, or
  a shape.
- Charts are Herceg's: keyboard navigable, with screen-reader descriptions
  and a table view available for every chart.
- Targets are at least 24 px, 44 px on touch screens.
