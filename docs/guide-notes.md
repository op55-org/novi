# Guide notes

Raw material for the documentation site: what an administrator or a
newcomer needs to know that the app does not say on screen. The app shows a
title, labels, controls, and the data ([How much to say](design.md#how-much-to-say));
the explanation lives here until the site is written. Notes are grouped by
the screen they belong to.

- [Home](#home)
- [Browse data](#browse-data)
- [Collections and the trash](#collections-and-the-trash)
- [Questions](#questions)
- [Visualization settings](#visualization-settings)
- [Dashboards](#dashboards)
- [Data sources](#data-sources)
- [Data model](#data-model)
- [Account](#account)
- [Setup and signing in](#setup-and-signing-in)
- [Admin and access](#admin-and-access)
- [People](#people)
- [Groups](#groups)
- [Permissions](#permissions)
- [Sign-in](#sign-in)
- [Settings](#settings)
- [Agents](#agents)
- [Planned screens](#planned-screens)

## Home

- Novi answers questions about the data in your databases. To begin, an
  administrator connects one: they need its address, its database name, and
  an account that can read it.
- Asking a first question: pick a table and Novi shows its rows; then sum,
  group, filter, and chart them without writing SQL.
- Home lists what you opened recently.

## Browse data

- Browse data lists the data you can ask questions about, by data source.
  Opening a table starts a new question on it.
- The row counts are the engine's own estimates, read when the data source
  was synced. Nothing on this page counts rows.
- On a data source you may only view, you can see saved questions built on
  it but not build new ones. An administrator can give one of your groups
  more access.
- While a data source's first sync runs, its tables appear when it ends.

## Collections and the trash

- A collection holds questions, dashboards, and other collections.
- Moving something puts it under the access of the collection it moves to.
  A collection moves with everything in it.
- Moving to the trash: people stop seeing it. A collection takes everything
  in it along. Dashboards that show a question in the trash say it is gone.
- The trash keeps what was moved there until it is restored, which puts it
  back where it was.

## Questions

- A new question starts from its data: pick a table to see its rows. Tables
  used recently are listed first.
- Saved questions can be found, shared, and added to dashboards.
- **How a time is grouped.** A new grouping by time is Automatic: Novi
  takes the finest unit, from Minute to Year, that gives at most 100 points
  for the period you are looking at. A day is by hour, a month by day, a
  year by week. A period of more than a hundred years is by year, and has
  more points than that. Change the period and the unit follows. The
  sentence says "Automatic", and what it came to once the answer is there:
  "Created at: Automatic (Week)".
- To keep one unit, open the grouping in the sentence and choose it, from
  Minute to Year. It then stays, whatever the period. Automatic is a
  choice for grouping only: a filter or a column of your own names a unit.
- With no filter on the time, Novi goes by how far the column's values
  reach if it has read the whole table, and by month if it has not, however
  many months there are. It never asks your database to find out. For a
  finer chart, filter to a period or choose a unit. Someone who may see only
  some of a table's rows is told nothing of the rest, so their chart may be
  by month where a colleague's is by day.
- "This hour" is one point, on any day, where clocks change by an hour: on
  the night they go back it holds 120 minutes, more than a chart takes.
  Choose Minute to see them. Where clocks never change, or change by half
  an hour, it is by minute.
- Clicking a point filters exactly the hour, day, or week it shows. The
  filter keeps that unit even when the chart later changes to another.
- **Bins.** "About 10 bins" divides the range you filter to into bins of a
  round width, so there may be one more or a few less. When Novi has seen
  only a part of a large table, it says there may be many more: filter the
  number to a range. A bin in a filter or a formula goes by the column's
  whole range instead, and so do bins that something reads: a step after
  them, such as a filter on a summary, or another question. What those
  select does not change with other filters.
- **View the SQL** shows the statement a question sends to its data source.
  Values are sent apart from the text, as parameters, never written into it.
- A question written by hand takes variables, `{{name}}`, filled in from
  its filters; `[[ … ]]` around one is kept only when its variables have
  values. Brackets with no variable between them are the query's own (a
  nested list): to put a variable in a nested list, leave a blank between
  its brackets, `[ [{{a}}, 2] ]`. The editor marks the brackets it reads as
  such a clause.
- A result can be cut short at a limit ("Showing the first 2,000 rows").
  Where a table or pivot reads on, scroll for the rest. Click a heading
  to sort every row. Refresh picks up changes, including new columns
  across a pivot. The line under it says when it was opened.
- A pivot that reads on shows up to 64 values across in database order.
  Database order puts capitals before small letters and letters with
  accents after z. Totals include all values, even those left out. They
  appear only when every measure adds up. A cell of another measure (a
  rate, a name, a yes or no) says “Several values” where its records
  differ. A missing text you set, such as “No rate”, appears when the
  cell has records but no rate. A cell without records is blank. Filter
  to see a smaller set.
- A pivot with many values under many headings can be too large for the
  database to read on. It then shows the rows the question returned and
  says so. Choose fewer values, or filter the column across.
- Rows that would make more than 1,024 columns in a pivot are shown as a
  table, and the line under it says so. Choose fewer values, or filter
  the column across.
- Download gives the rows of the question. To copy one pivot cell, focus
  it and press Ctrl+C (Command+C on a Mac).
- Joins, custom columns, and filters written as expressions are read in the
  sentence but cannot yet be changed in it; they can be removed.
- Stopping a run leaves no answer, or keeps the answer from before the last
  change, quieter and not clickable; Run starts it over.
- An unsaved question is kept in its browser tab only, for the person who
  made it: to share a question, save it. Signing out forgets it.
- A run that waits says so: it may queue behind other questions on the same
  data source before it runs in the database.

## Visualization settings

| Setting | What it does |
| --- | --- |
| Split by | Draws a series for each value of another grouping. |
| Missing periods | Periods with no rows along a time axis: leave a gap, show as zero, or connect across them. |
| Axis for a measure | On a Combo or Line chart, choose Left, Right or Its own. A measure on its own gets a separate scale on the right. Choosing any axis puts measures without a choice on the left. Reset all choices to let the chart choose. Measures split by a grouping share one scale. |
| X and Y axis titles | Empty means no title. |
| Y axis scale: Logarithmic | For values that span many powers of ten. |
| Goal line | Draws a line across the chart at this value. |
| Goal for | On a Combo or Line chart with several measures, the measure the goal belongs to. The line reads on that measure’s scale. Left alone, it is the first measure’s. |
| Pivot totals | Only for values that add up, such as sums and counts. |
| Table: Columns, in order | Reorder by dragging or with the arrows. |
| Table: Format and colors | Thresholds color the cells by their values. |
| Table: Totals row | Sums the columns that add up: counts, sums, and amounts. |
| Table: Group rows by | Up to four columns, in order, drawn first while the rows are grouped. Each group's row says its value, how many rows it holds, and, with the totals row on, their totals. Open a group by its arrow or with Enter. |
| Gauge: Bands | Colored ranges of the dial, each up to its end. |
| Pie: Smallest slice | A share of the whole (0.02 is 2%). Smaller slices join "Other". |
| Histogram: Height | Empty counts rows. |
| Map of points · Street map | On by default. Turn it off for country outlines. It says when the points are too near a pole or an administrator needs to [set up street maps](#street-maps). |

On a street map, drag to pan. Hold Control or Command and scroll to
zoom. The wheel alone scrolls the page. Use the map's buttons, or
press + and − to zoom, Shift with the arrows to pan and 0 to reset.
Expand a narrow card for the buttons. Zooming out stops at the whole world.
The credit wraps below the map, clear of its points.

If any point lies more than 80° north or south, the map uses country
outlines so every point stays in view. If tiles fail to load, you see
outlines and a notice. Reopen the view to try that address again.
A different address for the other theme still works. If the credit
needs more room, enlarge the chart. Pictures always use country outlines.

Revenue in millions, orders in thousands and conversion as a percentage
can each have a scale. The chart separates measures automatically where
their largest values are at least ten times apart. If three groups form,
the smallest group of one gets its own scale. When an axis does not fit,
the notice under the chart names it. Point at the series or focus the
chart and press **i** to read the values.

## Dashboards

- A dashboard brings questions together on one page, with filters for all
  of them. It is made empty, in a collection, and filled in its editor.
- Adding a question lists the ones opened recently, then the rest that may
  be seen, most recently changed first; typing searches them by name.
- A text card is written in Markdown: `**bold**`, `_italic_`, `- lists`,
  `[links](https://…)`.
- A filter's settings: its name, how it compares, whether it takes several
  values or must have one, its default, and the column it filters on each
  question ("Not filtered" leaves a question alone). Removing a filter can
  be undone, like every change in the editor, until the dashboard is saved.
- A chart whose times are Automatic follows the dashboard's dates: a wide
  range gives weeks or months where a narrow one gives days or hours.
  Dragging across its time axis sets the dates to what was dragged over. On
  the night clocks go back an hour may come in two parts, which no range of
  dates says; such an hour sets no filter.
- A dashboard or a question shared by a public link says nothing of rows it
  does not show. Its Automatic times go by the dates it is filtered to, or
  by month; bins need a width, or a filter that always gives their range,
  before it can be shared: the question's own, or a required filter of the
  dashboard. The review says which.
- When someone else saves the dashboard while you edit it, nothing of
  yours is lost yet: keep your changes on top of theirs, or discard yours.
- When the run itself fails (Novi's server cannot be reached, or the
  connection closes before the answers arrive), the page says it once
  above the cards, with one Retry for all of them; each card says only
  that it could not run. A question that fails for itself, such as one
  whose data source cannot be reached, says why on its own card.
- A card too small for a whole error says it could not run, with Retry;
  "Why?" shows the reason.
- A dashboard in the trash says so; it is restored from the trash.

## Data sources

**What a data source is.** A database Novi reads: PostgreSQL, MySQL or
MariaDB, ClickHouse, or a DuckDB or SQLite file. Once it is connected,
Novi lists its tables and fields (a sync), and people can ask questions of
them. To add one you need the database's address, its name, and an account
that can only read it.

**Adding one.** Fill in how Novi reaches it, test the connection, then
connect. Saving a connection that changed tests it first. When the test
fails because the database cannot be reached, the source can be saved
anyway, for a database that is not reachable yet; its sync fails until it
is. When a setting is wrong, it cannot be saved.

**The connection form.** What each engine's settings mean, how each engine
keeps Novi to reading, and the account to give it are in
[Connecting data sources](running.md#connecting-data-sources). The form
says one line, "Give Novi an account that can only read.", only for an
engine that cannot be told to only read. *Name* is what people see it
called: "Shop", "Warehouse", "Billing".

**Who may use it** (asked when adding a source; changed later in
Permissions, group by group):

| Choice | Means |
| --- | --- |
| Everyone can build questions | Everyone can explore its tables and build their own questions and dashboards on it. |
| Everyone can see saved questions | Everyone can see questions and dashboards built on it; only administrators can build new ones. |
| Administrators only | Nobody else can use it until their groups are given access in Permissions. |

**Advanced options.**

- *Sample tables after each sync.* After each sync, Novi reads up to 10,000
  rows of each table to learn what its fields hold. That gives filters lists
  of values and charts sensible bins. On an engine that bills by the data a
  statement reads, each sample is a query that reads rows nobody asked for,
  and costs money, so it starts off there.
- *Database time zone.* Dates and times the database stores without a time
  zone are read as this zone's local time. UTC by default.
- *Sync tables and fields.* How often Novi reads the list of tables and
  fields. A sync reads no rows. Novi also syncs after the connection
  changes.

**Sync.** A source's title row says where its sync stands: waiting,
syncing, synced (with how many tables), or failed. A failed sync says why
and when the last one that worked was; check the settings, test the
connection, then sync again.

**An engine this server lacks.** A source whose engine is not on this
server cannot have its settings changed, and its questions do not run.
Whoever runs Novi's server can add the engine back.

**Removing a source** (from its title row's menu): questions built on it
stop working, and dashboards show their cards as unavailable; the questions
themselves stay. Its tables, fields, what was written about them, and every
group's access to it are removed. It cannot be undone, so the source's name
is typed to confirm.

## Data model

**What it is for.** Name tables and fields the way people talk, say what
fields mean, and tidy away what nobody needs. Sync never overwrites what an
administrator changes: a changed value is marked *Edited*, and *Put back*
returns it to what sync found. Every change can be undone from the message
that confirms it.

**Hiding does not restrict access.** Hiding tidies what people see; it does
not protect data. Hidden tables are left out of Browse data and the
question builder, and hidden fields are not offered, but anyone who may
query a table can still read every field of it. To keep data from a group,
use Permissions, or give Novi a view without it. The app says this in a few
words when a table or a field is hidden.

**Where a field is shown.**

| Choice | Means |
| --- | --- |
| Shown | Offered everywhere. |
| Only in details | Offered in the builder, left out of a table's first columns. |
| Hidden | Not offered or shown (see above: not a restriction). |

**Points to.** When a field points to another table's key, people building
a question on its table can use fields such as "Customer → Name" on
Orders without writing a join. Choose a table to see every column whose
stored values can be matched exactly. Choose one with a unique value per
row. If the value repeats, the answer can repeat rows too. For example, a whole number cannot point to a
floating-point number, and a date cannot point to a date and time. Text
matches keep case, accents and trailing spaces.

A working link declared by the database is read-only. For a field marked
**Check link**, open the field to see what it points to and why it cannot
be used. Choose a replacement table and key or use **Clear link**. This
changes the data model only. Putting the property back restores what sync
found. A question using the link can run again once it points to a
compatible key on a table with the fields the question needs. The open
table keeps its **Links to fix** count while you search the table list.

If the field changes while you edit it, your draft stays open beside
the saved values. Choose **Keep what was saved** to drop your edit or
**Save my change** to apply it to the field you just checked.

**How values are written.** A field's number or time format applies
everywhere it appears: tables, charts, and filters. A currency is its
three-letter code, such as USD, EUR, or GBP.

**How times are stored.** Sync reads this from the database; change it only
when the database does not say how its times are kept. A number or text can
hold times; saying so makes Novi group and filter it as a time.

| Kind | Example | Means |
| --- | --- | --- |
| A moment, with its time zone | 2026-03-01 14:30:00+01:00 | The same instant everywhere. |
| A date and time, without a zone | 2026-03-01 14:30:00 | Read as a time in the data source's time zone. |
| A calendar day | 2026-03-01 | No time of day. |
| Text in ISO 8601 form | "2026-03-01T14:30:00Z" | Stored as text. |
| Seconds since 1970 | 1772371800 | A count of seconds since 1 January 1970, UTC. |
| Milliseconds since 1970 | 1772371800000 | A count of milliseconds since 1 January 1970, UTC. |
| It does not hold times | | Novi reads it as it is. |

**Sample.** What Novi learned from up to 10,000 rows read after a sync,
when sampling is on for the data source: how many different values, how
many are missing, the smallest and largest, and the values themselves when
there are few. Taken from a sample, it may differ from the rest of the
table; "All N rows" means the sample was the whole table. A field not
sampled yet is sampled after the next sync, if sampling is on.

## Account

- Your name is shown on what you make and change.
- A password needs at least 8 characters; its length is what makes it
  strong. One of the most used passwords is refused, since it is among
  the first anyone would try. Changing it signs you out everywhere else, and revokes your
  tokens unless you uncheck it.
- The theme applies to this browser. *Same as system* follows the
  computer's light or dark setting.
- *Sign out everywhere* ends your sessions on every device and browser,
  this one included, and revokes your tokens unless you uncheck it. Do it
  after signing in on a computer that is not yours.
- **Tokens** let an agent (an assistant in a chat app or an editor, a
  script) use Novi as you, through the Model Context Protocol. It can do
  nothing you cannot, and only what you allow: reading is every token's;
  running queries, writing SQL, saving drafts, and publishing drafts are
  chosen. Under Advanced options it can be kept to one data source or one
  collection, and given a shorter life. Making one asks for your password,
  or, if you sign in through your organization, for a sign-in in the last
  ten minutes.
- What an agent reads with a token leaves Novi: it goes to the agent and
  to whatever model it uses, and Novi cannot take it back.
- A token is shown once. Keep it as you would a password; if it is lost or
  seen by someone else, revoke it and make another. Revoking ends it at
  the agent's next request.
- *Used … by …* names the client as it names itself.
- A draft an agent saved opens from the link it gives you, as unsaved
  changes; nothing is saved until you save it, and once you save it, it
  is no longer a draft. Your drafts are listed
  under your tokens, newest first, while you have any: each opens from
  there, or is discarded after you confirm. Nobody else sees them, an
  administrator included. A draft nobody opens for 30 days is removed. An
  agent may leave you 100 drafts you have not opened; past that it is
  told to ask you to open or discard some here.
- An agent that may publish its drafts saves them into your own
  collection. To let it publish somewhere others see, make it a token
  limited to that collection.

## Setup and signing in

- A new installation prints a setup link in its server log when it first
  starts; it ends in `#token=`. Opening the whole link creates the first
  administrator. It works once; after that, everyone signs in on the
  sign-in page ([Running Novi](running.md)).
- People sign in with their email address and a password, or with
  "Continue with" a provider their organization set up, which takes them
  to the provider and back to where they were going.
- When a session ends without the person's asking (it expired, or was
  ended elsewhere), the sign-in page says so; when the page they were on
  held unsaved changes, it says those are kept, and signing in again as
  the same person, with a password or through a provider, brings them back
  to those changes. After signing out it says nothing, and the changes are
  gone.
- When single sign-on is required, the sign-in page offers the providers
  only, and invitation and reset links do not work.
- When a sign-in through a provider does not sign someone in, the page
  says why and what to ask for: an account that has the address but is not
  connected to the provider, an address the provider did not say is
  verified, a domain the provider does not take, and so on.
- An invitation link lets the person invited choose a password; they then
  sign in with their email and that password.
- A password reset link sets a new password for one person; their other
  sessions end when they save it, and their tokens for agents are revoked
  unless they uncheck it.
- Someone who forgot their password asks an administrator for a link to
  choose a new one.
- When Novi's server cannot be reached, check the connection; if it is
  fine, the server may be starting or stopped. Tell whoever runs Novi if it
  keeps happening.

## Admin and access

| Area | For |
| --- | --- |
| Data sources | Connect databases, test connections, and choose who may use them. |
| Data model | Name tables and fields the way people talk, and hide what nobody needs. |
| People | Invite people, reset passwords, and deactivate accounts. |
| Groups | Put people in groups, which is how access is given. |
| Permissions | Decide what each group may see and build, written as sentences. |
| Sign-in | Single sign-on and how passwords are used. |
| Settings | The site's name, its time zone, and the day weeks start. |

- Only administrators (and groups given an area) can open admin.
- Access to anything is given to groups. Someone without access to a
  collection, a question, or a data source asks an administrator, saying
  what they need it for.

## People

- **Inviting** someone makes a link that works once, for 7 days. Nobody is
  emailed: copy the link and send it yourself. Until they accept it, they
  are listed as *Invited*; their page makes a new link if it expires.
- **Reset password** makes a link that works once, for 24 hours, and lets
  the person choose a new password. Their current password works until
  they do.
- A link is shown once, to copy. Closing its dialog forgets it, and
  closing it before the link appears stops it being made; make a new one
  if it is lost.
- **Sign out everywhere** ends every session they have; they sign in again
  on each device.
- **Deactivating** someone stops them signing in and ends their sessions.
  What they made stays: questions, dashboards, collections. They can be
  reactivated.
- Nobody can deactivate themselves, and the last administrator who can
  sign in can be neither deactivated nor taken out of Administrators:
  Novi always keeps one. An administrator who has not accepted their
  invitation does not count. The switch and the menu item are not offered
  then.
- **Administrator**: someone in the Administrators group, who can do
  everything and needs no grants.
- **Attributes** are values about a person that row policies read, such as
  their region or the accounts they look after. Each value is entered on
  its own: Enter after one starts the next, and one value and a list of
  several are told apart that way, never by commas (`ACME, Inc.` is one
  value). Values are kept exactly as written, blanks at either end too
  (shown marked, `␣North␣`). A number is kept as a number only when it is
  written as Novi would write it back (`42`, `0.5`); otherwise it stays
  text (`040`, `1.50`, `9007199254740993`), as identifiers do. A value left
  as it was is saved as it came.
- A group marked with a provider's name (*From Okta*) was given by that
  sign-in provider: it is set again each time they sign in through it, so
  it is changed in the provider, not here. *Added, and from Okta* means an
  administrator added them too; removing them here removes only that.
- A person's page saves their name, email, groups, attributes, and whether
  they are an administrator together, with **Save changes**: all of it is
  saved, or none. If someone else changed the person since the page was
  opened, Novi refuses the save and asks: keep yours on top of theirs, or
  discard yours and see theirs.
- Changes a save could not make stay on the page as changes. Leaving a
  page while it saves ends the save.

## Groups

- Access is given to groups, never to one person. Everyone holds every
  active person and has no member list of its own; Administrators can do
  everything. Neither can be renamed or removed.
- Group names are unique, ignoring case.
- Removing a group removes its memberships and every grant it has. Its
  people lose what it gave them, unless another of their groups gives the
  same. Its confirmation says how many people and how many collections and
  data sources that touches.
- Members a sign-in provider gives are marked with its name (*From Okta*)
  and cannot be removed here.

## Permissions

- Each group has one sentence per data source ("Analysts **can build
  questions** on Sales") and one for the top collection. Each grant on a
  schema, table, or collection is listed under it as an exception. One
  that gives the same as the wider grant is marked *Redundant*: it keeps
  its level when the wider grant changes, so remove it if that is not
  wanted. Novi never removes one on its own.
- **Data levels.** *Cannot see anything*. *Can see saved questions*: the
  results of saved questions and dashboards that use the data. *Can build
  questions*: new questions, previews, drilling through, and the values of
  a field. *And write SQL*, on a whole data source only: SQL questions,
  which cannot be limited to tables or rows, so it needs the whole source
  with no narrower lower grant or row policy for that group. Where one of
  those takes SQL away, the sentence does not claim it, and a line under it
  says what does; the choice stays as made, to change or keep.
- **Collection levels.** *Cannot see*, *can see* (open and run what it
  holds), *can edit* (add, rename, move, and trash). A collection follows
  its parent until it has a grant of its own. Personal collections are
  their owner's and take no grants.
- Seeing a question needs both: its collection, and the data it reads.
- Across a person's groups the most permissive grant wins. There is no
  deny: *cannot see* in one group never removes what another gives.
- **Row policies** limit the rows a table's grant shows, with a condition
  on the table's columns, written as a question's filters are. A condition
  may compare a column with the person's attribute ("Region is the person's
  region"). Someone without that attribute sees no rows; one with several
  values sees rows matching any of them with *is*, and none of them with
  *is not*.
- A policy does nothing for someone another of their groups lets see the
  whole table: the rows a person sees are every group's together. The
  screen says so beside the policy, naming the groups; when Everyone sees
  every row, the policy does nothing for anyone.
- Changes are held until **Save changes**, which lists them first.
  **Discard** forgets them, with Undo. If someone else saved in the
  meantime, keep yours on top of theirs, or discard yours and see theirs.
- **One person** shows what one person may do with each table of a data
  source, and the groups behind each part: those that give the level, and
  those that decide the rows (whose policies limit them, or that give every
  row and so lift another group's policy). For someone deactivated it says
  first that what follows is what their groups give, which they can use
  only once reactivated. It reads what is saved, not changes being made.

## Sign-in

- A **provider** is a service people already sign in with at work (Okta,
  Microsoft Entra ID, Google, Keycloak, Auth0) that Novi lets them use.
  Setting one up starts at the provider: register Novi there with the
  **callback address** the page shows first, and enter what it gives back
  ([Running Novi](running.md#single-sign-on) has each provider's steps).
- **Check** reads what the provider publishes about itself and says what
  is wrong; it does not sign anyone in.
- The **client secret** is never shown again once saved. Leave it alone to
  keep it, **Replace** it to change it.
- **Who gets an account.** *No one new*: only people who already sign in
  through the provider, and those it joins. *People with a verified
  address at these domains*: new accounts for addresses at the domains
  named, when the provider says the address is verified. *Anyone it signs
  in*: everyone the provider lets through; limit that at the provider.
- **People who have an account here sign in to it** joins someone to the
  account with their address, the first time they sign in through the
  provider, when the provider says the address is verified, its domain is
  one of those named, and the account is not connected to the provider
  yet. Without it, such a sign-in is refused, so that an address alone
  never opens someone's account. Use it to move people who were invited
  or began with passwords.
- **Require a claim**: only people whose token holds that value sign in
  through the provider, at every sign-in.
- **Groups from claims** put people in a group when a claim holds a value
  (a `groups` claim listing `sales`). Groups a provider gives are set again
  at every sign-in through it and cannot be removed on the person's page;
  groups an administrator gives are kept. The last administrator is never
  taken out of Administrators by a sign-in.
- **Attributes from claims** set a person's attribute from a claim at
  every sign-in, and remove it when the claim is gone. Row policies read
  attributes, so these decide what rows people see.
- **Try it** signs you in at the provider and shows who it said you are,
  every claim it sent, and what Novi would do, without signing you in to
  Novi or changing anything. What it shows is gone when you leave the
  page. Map a claim to a group or an attribute from there, then save.
- A provider starts **off**: **Turn on** offers it on the sign-in page.
  Deleting one disconnects everyone who signs in through it and takes away
  the groups and attributes it gave; the confirmation says how many people.
- **Require single sign-on** stops passwords, invitation links, and reset
  links for everyone. It is offered after you have signed in through a
  provider that is on, in this session, so you know it works, and it
  names who could not sign in first. Whoever runs the server can still
  make a recovery link if the provider stops working.

## Settings

- **Site name**: the name in the browser's title and on the sign-in page.
- **Time zone**: the zone reports are computed in when neither the
  question nor its data source names one.
- **Weeks start on**: the first day of a week, when questions group by
  week.
- **Runs kept (days)**: how long the record of each run of a question is
  kept, 90 days unless changed; **Keep everything** keeps them all.
- **Audit trail kept (days)**: how far back Activity goes, at least 30
  days and 730 unless changed; **Keep everything** keeps all of it.
- If someone else changed the settings since the page was opened, saving
  is refused and asks, as a person's page does.

### Street maps

In **Admin → Settings**, turn on **Use a street map** to offer street
maps under points. It starts off. Use only a service you trust. It sees
each viewer's network address and the area and zoom they look at, which
can reveal where the points are. Anyone who can reach Novi can read the
address, including any key in it. Never put a secret there.

- Give an HTTPS tile address such as
  `https://tiles.example/{z}/{x}/{y}.png`, the credit the licence requires
  and its link. The zoom, column and row can also be in the query.
  `{r}` asks for `@2x` tiles on dense screens.
- **Advanced options** includes a separate address for dark mode, tile
  size (256 or 512 pixels), deepest zoom (0 to 30, default 22), and up
  to eight subdomains for a host like `{s}.tiles.example`, separated by
  commas. Without a dark address both themes use the same tiles.
- Keep **Request tiles with CORS** checked if the service allows it.
  Uncheck it only for a service on a [separate host name](running.md#street-map-services)
  that sends no CORS headers. The page sends no referrer to other
  sites unless you select a policy that shares the site's origin.
- **Fill in OpenStreetMap** sets the credit, link, deepest zoom and
  referrer for [its standard tiles](https://operations.osmfoundation.org/policies/tiles/).
  Use these only for light, interactive viewing of non-sensitive areas.
  Respect the service's policy and keep the credit visible. Use your own
  service for private locations or heavy use.
- **Save changes**, then reload. Each open page keeps its service and
  image policy until reloaded, including when you turn the setting off.

## Agents

- **Agents may connect** turns the agents' endpoint on. Off, it answers as
  if it did not exist, no one can make tokens, and tokens already made wait
  until it is on again.
- **What agents may read**: *names and structure* lets agents find and
  read questions, dashboards, and tables, check queries, and save drafts,
  without anything from inside the data: no rows, no sample values, no
  SQL stored in questions, no values questions filter by, no
  descriptions. *Rows too* lets them run
  queries and read results, within the rows per answer and the budgets.
- Budgets are per day: each token's alone, and each person's for all
  their tokens together. An agent past one is told when it renews.
- *Tokens* lists everyone's live tokens. Revoke one that should not be in
  use: its agent is refused at its next request.

## Activity

- What was done in Novi, newest first: who did what to whom, a sentence
  each, with when. Administrators only.
- **Everyone** or one person: what they did, and what was done to them.
  A kind narrows it to one kind of event, such as *Sign-ins paused*,
  which says from which address the wrong passwords came.
- Names are written as they were typed, with any character that hides or
  reorders text shown as �.

## Planned screens

- **SQL editor**: write SQL against a data source with completion for its
  tables and fields, run it, and chart the result.
