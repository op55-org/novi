import { linkDestination } from "@novi/core";
import { ExternalLink } from "../../ui/index.ts";

/** Keep the label's writing direction inside the label, including when editing disables the link. */
export function CardLink({
  url,
  title,
  editing = false,
}: {
  url: string;
  title?: string | undefined;
  editing?: boolean;
}) {
  const target = linkDestination(url);
  const label = <bdi dir="auto">{title || target?.href || url}</bdi>;
  return (
    <>
      {editing || !target ? label : <ExternalLink href={target.href}>{label}</ExternalLink>}
      {title && target?.host ? <bdi dir="ltr">({target.host})</bdi> : null}
    </>
  );
}
