import { createContext, type ReactNode, useContext } from "react";

const SignedInContext = createContext(false);

/**
 * Says who is looking at everything under it: someone signed in, or a
 * visitor of a published page. Said once, at a page's root, beside the
 * registry. A page that does not say is a visitor's, so one that forgets
 * tells too little and never too much.
 */
export function SignedInProvider({
  signedIn,
  children,
}: {
  signedIn: boolean;
  children: ReactNode;
}) {
  return <SignedInContext.Provider value={signedIn}>{children}</SignedInContext.Provider>;
}

/** Whether whoever is looking is known to be signed in, and may read what an error holds. */
export function useSignedIn(): boolean {
  return useContext(SignedInContext);
}
