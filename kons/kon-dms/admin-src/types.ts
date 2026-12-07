/** The rows the kon's routes answer with, as far as this view reads them (dms.routes.ts). */

export interface Folder {
  id: string;
  name: string;
  slug?: string;
  description?: string | null;
  icon?: string | null;
  color?: string | null;
  parentId?: string | null;
  documentCount?: number | null;
  children?: Folder[];
}

export interface DocRow {
  id: string;
  code: string;
  title: string;
  slug: string;
  description?: string | null;
  type: string;
  status: string;
  categoryId?: string | null;
  categoryName?: string | null;
  tags?: string[];
  currentVersionNumber?: string | null;
  visibility?: string;
  updatedAt?: string;
  effectiveDate?: string | null;
  reviewDueDate?: string | null;
  expirationDate?: string | null;
  requiresReview?: boolean;
}

export interface Version {
  id: string;
  documentId?: string;
  versionNumber: string;
  changeType?: string;
  status: string;
  changelog?: string | null;
  content?: string | null;
  contentFormat?: string | null;
  createdAt: string;
  createdById?: string | null;
  isLatest?: boolean;
  fileCount?: number | null;
}

/** `GET /documents/:id?versions=true&relations=true`. Readers do not get the ACL fields. */
export interface DocDetail extends DocRow {
  isTemplate?: boolean | null;
  requiresAcknowledgment?: boolean | null;
  allowedUserIds?: string[];
  allowedRoleIds?: string[];
  ownerId?: string;
  category?: { id: string; name: string; slug: string } | null;
  versions?: Version[];
  currentVersion?: Version | null;
}

export interface DocFile {
  id: string;
  versionId: string;
  filename: string;
  originalName?: string;
  mimeType: string;
  sizeBytes: number;
  createdAt?: string;
}

export interface Comment {
  id: string;
  content: string;
  userId: string;
  versionId?: string | null;
  parentId?: string | null;
  resolvedAt?: string | null;
  createdAt: string;
  replies?: Comment[];
}

export interface Diagram {
  id: string;
  name: string;
  sourceXml?: string | null;
  sourceJson?: string | null;
  renderedSvg?: string | null;
}

export interface AuditEntry {
  id: string;
  action: string;
  resourceType?: string;
  userId?: string | null;
  userName?: string | null;
  details?: unknown;
  createdAt: string;
}

export interface Notice {
  id: string;
  documentId: string;
  type: string;
  message: string;
  read: boolean;
  createdAt: string;
}

export interface Backlink {
  id: string;
  code: string;
  title: string;
}

export interface Stats {
  documents?: { total?: number; published?: number; draft?: number; archived?: number };
  byType?: { type: string; count: number }[];
  upcomingReviews?: { id: string; code: string; title: string; reviewDueDate: string }[];
  pendingApprovals?: number;
}

export interface Page {
  total?: number;
  page?: number;
  limit?: number;
  totalPages?: number;
}

export interface List<T> {
  docs?: T[];
  pagination?: Page;
}
