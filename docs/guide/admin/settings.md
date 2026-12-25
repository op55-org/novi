# Settings

**Admin**, then **Settings**. They hold for everyone, from when you choose
**Save changes**.

| Setting | Means |
| --- | --- |
| **Site name** | The name on the sign-in page and in the browser's tab. |
| **Time zone** | The zone "today" and "by month" are counted in, for every data source that has no **Database time zone** of its own. |
| **Weeks start on** | The first day, when questions group by week. |
| **Runs kept (days)** | How long the record of each question's run is kept. 90 unless changed. |
| **Audit trail kept (days)** | How far back [Activity](activity.md) goes. 730 unless changed, at least 30. |

**Keep everything** keeps either for good.

**A data source's own zone comes first.** Two sources with different zones
can put the same moment on different days, and in different months. Set one
under its [settings](data-sources.md#settings-worth-a-look) only where its
times need it, and expect its reports to be counted in it.

If someone else saved the settings while you had them open, Novi asks which
changes to keep.

What a server is started with, such as limits on rows, memory, and time, is
set by [environment variables](../reference/settings.md). **Values combined
from several data sources** is one of them, shown here to be read.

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
