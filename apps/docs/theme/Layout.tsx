import { type LayoutProps, Link, Layout as Original } from "@rspress/core/theme-original";

/** What the site answers an address it does not have with. */
function NotFound() {
  return (
    <main className="docs-missing" id="content" tabIndex={-1}>
      <h1>There is no page here</h1>
      <p>It may have moved. Search for it above, or start from the beginning.</p>
      <p>
        <Link href="/">What Novi is</Link>
      </p>
    </main>
  );
}

/** The generator's layout, with a way past the sidebar for the keyboard, and Novi's own missing page. */
export function Layout(props: LayoutProps) {
  return (
    <Original
      {...props}
      top={
        <a className="docs-skip" href="#content">
          Skip to content
        </a>
      }
      beforeDocContent={<div id="content" tabIndex={-1} />}
      NotFoundLayout={NotFound}
    />
  );
}
