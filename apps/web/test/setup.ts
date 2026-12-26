import { cleanup, configure } from "@testing-library/react";
import { afterEach } from "vitest";

// What a test waits for is found in milliseconds on a quiet machine; the
// wait is long so that a machine busy with other test runs fails nothing.
configure({ asyncUtilTimeout: 30_000 });

afterEach(() => {
  cleanup();
});
