// FreshBooks calls Estimates "Quotes" when the account language is English (UK) (#514). The app's
// own text goes through this; documents, emails and the portal use the document translator
// (src/shared/document-i18n.ts: usesQuotes, quoteWording). Routes and API names stay "estimates".
import { quoteWording, usesQuotes } from "../../shared/document-i18n";
import { useBusinessProfile } from "./business";

const asIs = (text: string) => text;

/** Says Quote(s) for Estimate(s) in the app's text when the account language is English (UK). */
export function useEstimateWording(): (text: string) => string {
  const { locale } = useBusinessProfile();
  return usesQuotes(locale) ? quoteWording : asIs;
}
