/** One currency of a locked month whose figures aren't what they were when it was locked. */
export type LockedMonthChange = {
  /** YYYY-MM */
  month: string;
  currency: string;
  /** When the figures it is compared with were kept; null when it had none. */
  keptAt: string | null;
  /** What was posted to each account in the month, then and now. */
  figures: Array<{ label: string; before: number; after: number }>;
};
