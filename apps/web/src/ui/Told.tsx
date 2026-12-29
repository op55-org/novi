import { useEffect, useState } from "react";

/**
 * Text that a screen reader is told once it has stood for 200 ms, by a
 * region that is there before it; what does not last is not said. With a
 * `className` it is shown too, at once, and hidden from the reader, who
 * would else come upon it twice.
 */
export function Told({
  children = "",
  className,
  role = "status",
}: {
  children?: string | undefined;
  className?: string;
  role?: "status" | "alert";
}) {
  const [told, setTold] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setTold(children), 200);
    return () => {
      clearTimeout(timer);
      // Or the same words coming back would be told at once.
      setTold("");
    };
  }, [children]);
  return (
    <>
      {className && children ? (
        <p className={className} aria-hidden>
          {children}
        </p>
      ) : null}
      <span className="visually-hidden" role={role}>
        {told === children ? told : ""}
      </span>
    </>
  );
}
