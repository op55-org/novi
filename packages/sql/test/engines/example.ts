import { example } from "../example/dialect.ts";
import { type EngineDescriptor, isLacking } from "./descriptor.ts";
import { POSTGRES } from "./postgres.ts";

/**
 * The example engine (`test/example/`) as the shared tests run it: on
 * PGlite, as PostgreSQL's first engine, with PostgreSQL's types and
 * answers, since its SQL is PostgreSQL's.
 */
export const EXAMPLE: EngineDescriptor = {
  ...POSTGRES,
  id: "example",
  dialect: example,
  languages: [example],
  instances: [
    {
      name: "example",
      async open() {
        const first = POSTGRES.instances[0];
        if (first === undefined) return { lacking: "PostgreSQL's descriptor names no engine." };
        const opened = await first.open();
        return isLacking(opened)
          ? opened
          : { ...opened, id: "example", name: "example", dialect: example, descriptor: EXAMPLE };
      },
    },
  ],
};
