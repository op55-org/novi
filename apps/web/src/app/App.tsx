import { createNoviApp, NoviApp } from "./create.tsx";

const app = createNoviApp();

/** The app this page runs. */
export function App() {
  return <NoviApp app={app} />;
}
