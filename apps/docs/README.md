# The documentation site

Makes a site of the documents in [`docs/`](../../docs/guide/README.md), with
[Rspress](https://rspress.rs).

```sh
pnpm docs:dev      # follow the documents while writing them
pnpm docs:build    # into apps/docs/dist/site
```

| Path | Holds |
| --- | --- |
| `src/map.ts`, `src/pages.ts` | The site's pages, their order in the sidebar, and what each is made of: a file, or one section of a long one. |
| `src/stage.ts` | Makes the pages: raises a section's headings and writes each link for where its target went. |
| `src/built.ts` | Reads the built site for dead links and anchors, requests to other hosts, and pictures without words. |
| `screens.json`, `src/help.ts` | The page of each screen of the app. The site answers `help/<name>.html` by sending the reader there. |
| `theme/` | Novi's type and colors on the generator's theme, and the controls it makes of plain boxes made of buttons. |
| `test/` | What holds the documents to the repository. |

**Sections, not files.** `running.md` and `extending.md` stay whole in the
repository, where the code, the tests, and the other documents link to
their headings. The site cuts them at each `##`, and "Connecting data
sources" at each `###`, so every topic has an address.

| Added | On the site |
| --- | --- |
| A `###` under "Connecting data sources" | At once, beside the others, at the address its heading makes: `connect/clickhouse`. A line in the map only moves it or renames it. |
| Any other `###` | At once, on the page of its section. |
| A `##`, or a page of the guide | With a line in the map. Until then the build, or a test for the guide, fails and says so. |
| A page of the guide that names controls | With a line in `test/support/areas.ts` too: the parts of the app whose controls it may name. |
| A route of the app for one of the things a screen lists: `/admin/groups/$id` | Explained by the list's page. A line in `screens.json` gives it a page or a heading of its own. |
| Any other route | With a line in `screens.json`. Until then a test fails. |

`pnpm docs:dev` reads the sidebar once: start it again to see a new page
there.

| Environment variable | Unset | Means |
| --- | --- | --- |
| `NOVI_DOCS_BASE` | `/` | The path the site is served under: `/novi/`. |
| `NOVI_DOCS_REPOSITORY` | None | The repository's address on the web, for links to files the site does not publish. Without it, such a link is written as its words and the file's path. |
| `NOVI_DOCS_BRANCH` | `main` | The branch those links name. |

Links in the site leave out `.html`, so its host must answer `run/backups`
with `run/backups.html`, as GitHub Pages does.

## Publishing

`.github/workflows/docs.yaml` checks and builds the site when the documents
or the site change on `main`. It publishes nothing until it is switched on.
Before that, in the repository on GitHub, under **Settings**:

1. **Pages**: set the source to GitHub Actions.
2. **Environments**, then `github-pages`: let only the branch `main` deploy
   to it. The workflow publishes `main` alone, also when it is started by
   hand; the environment holds that whatever a branch's own copy of the
   workflow says.
3. **Secrets and variables**, **Actions**, **Variables**: add
   `DOCS_PUBLISH` with the value `true`. Remove it to stop publishing; what
   is published stays until Pages is turned off.

The site is then at the address the **Pages** settings show. Take it for
public, also where the repository is private.
