/** The rows the kon's admin routes return (newsletter.routes.ts), as the view reads them. */

export interface Newsletter {
  id: string;
  name: string;
  slug: string;
}

export interface Campaign {
  id: string;
  newsletterId: string;
  segmentId: string | null;
  subject: string;
  previewText: string | null;
  html: string;
  status: string;
  scheduledAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  stats: Record<string, number> | null;
  postId: string | null;
  createdAt: string;
}

export interface Member {
  id: string;
  email: string;
  name: string | null;
  status: string;
  locale: string;
  consentAt: string | null;
  createdAt: string;
}

export interface Suppression {
  id: string;
  email: string;
  reason: string;
  source: string;
  detail: string | null;
  createdAt: string;
}

export interface CampaignStats {
  status: string;
  stats: Record<string, number> | null;
  breakdown: { status: string; count: number }[];
}

export interface SegmentPreview {
  total: number;
  sample: string[];
}
