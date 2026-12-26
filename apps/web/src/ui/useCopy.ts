import { t } from "../i18n/index.ts";
import { useToast } from "./Toast.tsx";

/**
 * Copies text a person passes on, and says so; where the browser refuses,
 * says `failed` and what to do instead.
 */
export function useCopy(): (text: string, failed: string) => Promise<void> {
  const toast = useToast();
  return async (text, failed) => {
    try {
      await navigator.clipboard.writeText(text);
      toast({ tone: "success", title: t("Copied") });
    } catch {
      toast({ tone: "error", title: failed, description: t("Select it and copy it.") });
    }
  };
}
