# Settings

**Admin**, then **Settings**. They hold for everyone, from when you choose
**Save changes**.

| Setting | Means |
| --- | --- |
| **Site name** | The name on the sign-in page and in the browser's tab. |
| **Time zone** | The zone "today" and "by month" are counted in, where [nothing closer to the question](#which-zone-a-question-is-counted-in) says another. |
| **Weeks start on** | The first day, when questions group by week. |
| **Runs kept (days)** | How long the record of each question's run is kept. 90 unless changed. Runs of Novi's own that sample a data source and go well are kept for 7 at most. |
| **Audit trail kept (days)** | How far back [Activity](activity.md) goes. 730 unless changed, at least 30. |
| **Trash kept (days)** | After how many days in the [trash](../share/collections.md#the-trash) something is deleted for good. Everything is kept unless changed. |
| **Rows of a large table** | From how many rows a table opens [on a recent period](#large-tables). 10 million unless changed. |
| **A large table opens on the previous** | That period. 30 days and today unless changed. |

**Keep everything** keeps any of the three for as long as Novi runs, its own
sampling runs too.

If someone else saved the settings while you had them open, Novi asks which
changes to keep.

What a server is started with, such as limits on rows, memory, and time, is
set by [environment variables](../reference/settings.md). **Values combined
from several data sources** is one of them, shown here to be read.

## Large tables

A question on a table with many rows
[opens on recent ones](../questions/build-a-question.md#a-very-large-table),
so that nobody reads years of data by a click.

- The table needs a [main time](data-model.md#main-time).
- Novi goes by the database's own estimate of its rows and never counts. A
  table without an estimate opens whole.
- The period goes up to 10,000 days, 5,200 weeks, 1,200 months, 400
  quarters, or 100 years.
- Only administrators can read the number of rows. People who may build
  questions on a table, but see only some of its rows, can still tell that
  it is large. To keep that from them, give it
  [no main time](data-model.md#main-time).

## Which zone a question is counted in

The first of these that is set:

1. The question's own. No screen sets one. A question made by an agent, or
   through the API, can have it.
2. The **Database time zone** of its data source.
3. The **Time zone** here.

Near midnight, the same order falls on another day in another zone, and at
the end of a month in another month. So two sources with different zones can
disagree about yesterday, and both be right. Set one on a source only where
its times need it, and expect its reports to be counted in it.

This is apart from how times stored without a zone are read. Those are read
in the source's zone, or as UTC where it has none, whatever is chosen here:
[Settings worth a look](data-sources.md#settings-worth-a-look).

## Street maps

Off, a map of points shows country outlines. On, it shows streets, with
images from a map service you choose.

**The service sees who looks where.** Each viewer's browser asks it for
images, so it learns their network address, and the area and how closely
they look at it, which can show where the points are. For private places,
use a service of your own. Anyone who can open Novi can read its address, so
never put a secret in it.

1. Turn on **Use a street map**.
2. Give the **Tile address**, such as `https://tiles.example/{z}/{x}/{y}.png`,
   and the **Credit** its licence asks for, with its link.
3. **Save changes**, and reload the page.

**Fill in OpenStreetMap** sets these for OpenStreetMap's own service. Its
[policy](https://operations.osmfoundation.org/policies/tiles/) allows light
use only, and asks who is asking: this also sets **Referrer policy** so that
it is told your site's address.

| Under **Advanced options** | Means |
| --- | --- |
| **Tile address for dark mode** | Another address for dark screens. Without one, both use the same. |
| **Tile size** | 256 or 512 pixels. |
| **Deepest zoom** | 0 to 30. 22 unless changed. |
| **Subdomains for {s}** | Up to eight, separated by commas, where the address holds `{s}`. |
| **Request tiles with CORS** | Leave it on. Turn it off only for a service that sends no CORS headers, on [a host name of its own](../../running.md#street-map-services). |
| **Referrer policy** | Whether the service is told your site's address. It is not, unless you or **Fill in OpenStreetMap** choose so. |

The zoom, column, and row may also stand after the `?` of an address. `{r}` asks for sharper images on dense screens. Open pages
keep the old settings until they are reloaded, also when you turn it off.
