/** What a pull request card in the chat shows (routes-github-pr.ts answers it, web's PrCard.tsx draws it). */
export interface PrSummary {
  title: string;
  status: 'open' | 'draft' | 'merged' | 'closed';
  /** GitHub login, or null when the account is gone. */
  author: string | null;
  /** Branch the changes come from, and the one they go to. */
  head: string;
  base: string;
  additions: number;
  deletions: number;
}
