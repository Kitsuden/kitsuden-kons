/** The rows the conta views read from kon-conta's REST routes (only the fields they use). */

export interface Account {
  id: string;
  code: string;
  name: string;
  type?: string;
}

export interface Counterparty {
  id: string;
  name: string;
  type: string;
}

export interface Currency {
  code: string;
  name?: string;
}

export interface Project {
  id: string;
  number: string;
  name: string;
}

export interface Disbursement {
  id: string;
  projectId: string;
  projectNumber?: string;
  description: string;
  amount: string;
  paidFromAccountId?: string | null;
  status: "pending" | "billed" | "paid" | string;
}

export interface TemplateRule {
  accountCode: string;
  side: "debit" | "credit";
  amountFormula: string;
  description?: string;
}

export interface JournalTemplate {
  id: string;
  name: string;
  description?: string | null;
  templateType: string;
  rules?: TemplateRule[];
  requiredMetadata?: string[];
}

/** A list route: `{ data, hasMore }` (paged) or `{ data }`. */
export interface Rows<T> {
  data?: T[];
  hasMore?: boolean;
}

export interface One<T> {
  data?: T;
}

export interface ReportLine {
  account: { id?: string; code?: string; name?: string };
  balance: string;
}

export interface TrialBalanceRow extends ReportLine {
  totalDebit: string;
  totalCredit: string;
}

export interface BalanceSheet {
  totalAssets: string;
  totalLiabilities: string;
  totalEquity: string;
  assets: ReportLine[];
  liabilities: ReportLine[];
  equity: ReportLine[];
}

export interface ProfitLoss {
  totalRevenue: string;
  totalExpenses: string;
  netIncome: string;
  revenue: ReportLine[];
  expenses: ReportLine[];
}
