# The documentation site

Makes a site of the documents in [`docs/`](../../docs/guide/README.md), with
[Rspress](https://rspress.rs).

```sh
pnpm docs:dev      # follow the documents while writing them
pnpm docs:build    # into apps/docs/dist/site
```

| Path | Holds |
| --- | --- |
| `src/map.ts` | The site's pages, their order in the sidebar, and what each is made of: a file, or one section of a long one. |
| `src/stage.ts` | Makes the pages: raises a section's headings and writes each link for where its target went. |
| `src/built.ts` | Reads the built site for dead links and anchors, requests to other hosts, and pictures without words. |
| `screens.json`, `src/help.ts` | The page of each screen of the app. The site answers `help/<name>.html` by sending the reader there. |
| `theme/` | Novi's type and colors on the generator's theme, and the controls it makes of plain boxes made of buttons. |
| `test/` | What holds the documents to the repository. |

**Sections, not files.** `running.md` and `extending.md` stay whole in the
repository, where the code, the tests, and the other documents link to
their headings. The site cuts them at each `##`, and "Connecting data
sources" at each `###`, so every topic has an address. A build fails when a
section is on no page, or on two.

| Environment variable | Unset | Means |
| --- | --- | --- |
| `NOVI_DOCS_BASE` | `/` | The path the site is served under: `/novi/`. |
| `NOVI_DOCS_REPOSITORY` | None | The repository's address on the web, for links to files the site does not publish. Without it, such a link is written as its words and the file's path. |
| `NOVI_DOCS_BRANCH` | `main` | The branch those links name. |

`.github/workflows/docs.yaml` publishes the site to the repository's own
GitHub Pages when the documents or the site change on `main`, once Pages is
set to deploy from GitHub Actions.
