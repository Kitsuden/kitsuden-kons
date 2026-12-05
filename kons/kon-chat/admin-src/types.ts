/** What the chat routes this panel calls answer, as far as the panel reads them. */

export interface Bot {
  id: string;
  name: string;
  slug: string;
  audience: "team" | "public" | "channel";
  toolset?: string | null;
  greeting?: string | null;
  dailyLimit: number;
  userDailyLimit?: number | null;
  visitorHourlyLimit?: number | null;
  /** Numeric columns may come as strings from Postgres. */
  priceInPerMillion?: number | string | null;
  priceOutPerMillion?: number | string | null;
  dailyBudgetUsd?: number | string | null;
  active: boolean;
}

/** GET /bots/:id/usage. */
export interface Usage {
  days: { day: string; questions: number; tokensIn: number; tokensOut: number; costUsd: number; up: number; down: number; channelQuestions: number }[];
  last24h: { questions: number; costUsd: number; dailyLimit: number; dailyBudgetUsd: number | null };
}

/** GET /bots/:id/feedback: one rated answer. */
export interface Feedback {
  messageId: string;
  conversationId: string;
  question: string | null;
  answer: string;
  rating: 1 | -1;
  comment: string | null;
  at: string | null;
}

export interface KnowledgeDoc {
  id: string;
  title: string;
  chunkCount: number;
  embedded: boolean;
}

export interface Conversation {
  id: string;
  lastAt: string;
  userId?: string | null;
  messageCount: number;
}

export interface Message {
  role: "user" | "assistant" | "system";
  content: string;
  toolCalls?: string[] | null;
}

export interface Reply {
  conversationId: string;
  reply: string;
  sources?: (string | { title: string })[];
  toolCalls?: string[];
}
