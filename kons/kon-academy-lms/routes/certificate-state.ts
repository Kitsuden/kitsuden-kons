/**
 * Certificates: revoking, recertifying, and the signed credential
 * ============================================================================
 *
 *   · revoke: an academy administrator withdraws a certificate; verifying it says so.
 *   · recertify: an expired certificate is earned again. The course's quiz results are set aside
 *     (kept, but no longer passed nor counted as attempts) and the learner answers the quizzes
 *     again; completing the course again issues the certificate anew, with a new code.
 *   · credential: the certificate as an Open Badges 3.0 credential signed with Ed25519, for the
 *     learner to keep and show. Whoever receives it checks the signature with the key inside the
 *     issuer's `did:key`, with no request to this server.
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "@kitsuden/kon-sdk/zod";
import { isSealedSecret } from "@kitsuden/shared";

import {
  certificateTable,
  courseTable,
  issuerKeyTable,
  moduleTable,
  quizResultTable,
  quizTable,
} from "../academy-lms.schema";
import { ACADEMY_EVENTS, type AcademyKit } from "../academy.kit";
import { administersAcademy, managesAcademy } from "../academy.policy";
import { first } from "../academy.queries";
import { ADMINISTER, ANY_ACCOUNT, KON_ID, registry, validatedAsBefore } from "../operations";
import { CodeParam, CourseParam, Obj } from "../schemas";
import {
  didKeyOf,
  generateIssuerKey,
  openBadgeCredential,
  signCredential,
} from "../services/credential";
import { validateCertificateCode } from "../services/pdf.service";

type Registry = ReturnType<typeof registry>;

const RevokeBody = z
  .object({
    reason: z.string().trim().min(1).max(1000).describe("Why it is revoked. Kept for the academy, not shown publicly."),
  })
  .strict();

const RecertifyBody = z
  .object({
    userId: z
      .string()
      .max(64)
      .optional()
      .describe("Whose certificate. Absent: yours. Someone else's needs an academy manager who manages them."),
  })
  .strict()
  .optional();

export function registerCertificateStateRoutes(app: Registry, kit: AcademyKit): void {
  const {
    ctx,
    dbInstance,
    asSystem,
    actorOf,
    withAcademyRole,
    outsideTheirGroups,
    recalculateCourseProgress,
    certificateState,
    emit,
  } = kit;

  app.post(
    "/certificates/:code/revoke",
    {
      id: "revoke-certificate",
      summary: "Revoke a certificate",
      description:
        "Revokes a certificate by its code, with a reason (kept for the academy, not shown when verifying). From then on verifying it answers valid: false, status revoked, and its owner cannot get it again. Academy administrators (or a global admin) only.",
      access: "session",
      permission: ADMINISTER,
      before: [withAcademyRole],
      input: { params: CodeParam, body: RevokeBody, validatesHandler: true },
      output: { schema: z.object({ success: z.literal(true), certificate: Obj }).passthrough() },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
      sensitive: true,
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, RevokeBody, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      const code = c.req.param("code");
      if (!validateCertificateCode(code)) return c.json({ error: "Invalid certificate code" }, 400);

      const cert = await first(dbInstance, certificateTable, eq(certificateTable.code, code));
      if (!cert) return c.json({ error: "Certificate not found" }, 404);
      if (cert.status === "revoked") return c.json({ error: "Already revoked" }, 409);

      const [updated] = await dbInstance
        .update(certificateTable)
        .set({
          status: "revoked",
          revokedAt: new Date(),
          revokedReason: valid.reason,
          revokedBy: actor.id ?? null,
        })
        .where(eq(certificateTable.id, cert.id))
        .returning();
      emit(ACADEMY_EVENTS.certificateRevoked, { courseId: cert.courseId, userId: cert.userId });
      return c.json({
        success: true,
        certificate: { code: updated.code, status: updated.status, revokedAt: updated.revokedAt },
      });
    }
  );

  app.post(
    "/certificates/:courseId/recertify",
    {
      id: "recertify-course",
      summary: "Start a recertification",
      description:
        "For an EXPIRED certificate of a course: sets aside the course's quiz results (kept, but no longer passed nor counted as attempts), so the quizzes are answered again; completing the course again issues the certificate anew with a new code (the old one then verifies as replaced). Your own certificate, or with userId a learner you manage (academy managers). 409 if the certificate is not expired, or if a recertification was already started (once per expiry). Any signed-in account (an agent needs user:act or an academy-lms scope).",
      access: "session",
      permission: ANY_ACCOUNT,
      input: { params: CourseParam, body: RecertifyBody, validatesHandler: true },
      output: { schema: z.object({ success: z.literal(true), setAside: z.number() }).passthrough() },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT"],
    },
    async (c, input) => {
      const valid = await validatedAsBefore(c, RecertifyBody, input.body);
      if (valid instanceof Response) return valid;
      const actor = await actorOf(c);
      const courseId = c.req.param("courseId");
      const userId = valid?.userId ?? actor.id!;

      if (userId !== actor.id) {
        if (!managesAcademy(actor)) return c.json({ error: "Certificate not found" }, 404);
        const reason = await outsideTheirGroups(actor, { userIds: [userId] });
        if (reason) return c.json({ error: reason }, 403);
      }

      const cert = await first(
        dbInstance,
        certificateTable,
        and(eq(certificateTable.userId, userId), eq(certificateTable.courseId, courseId))
      );
      if (!cert) return c.json({ error: "Certificate not found" }, 404);
      const state = certificateState(cert);
      if (state !== "expired") {
        return c.json({ error: `The certificate is ${state}, not expired` }, 409);
      }
      // Only recertify stores "expired" (a certificate past its date keeps
      // "valid"). Stored means a recertification already set the attempts
      // aside: doing it again would reset the attempt window on demand.
      if (cert.status === "expired") {
        return c.json(
          { error: "Recertification already started: pass the course's quizzes again" },
          409
        );
      }

      const quizIds = (
        await dbInstance
          .select({ id: quizTable.id })
          .from(quizTable)
          .innerJoin(moduleTable, eq(moduleTable.id, quizTable.moduleId))
          .where(eq(moduleTable.courseId, courseId))
      ).map((q: { id: string }) => q.id);
      const setAside = quizIds.length
        ? await dbInstance
            .update(quizResultTable)
            .set({ supersededAt: new Date() })
            .where(
              and(
                eq(quizResultTable.userId, userId),
                inArray(quizResultTable.quizId, quizIds),
                isNull(quizResultTable.supersededAt)
              )
            )
            .returning({ id: quizResultTable.id })
        : [];
      // Stored as expired, so it stays expired whatever its date says.
      await dbInstance
        .update(certificateTable)
        .set({ status: "expired" })
        .where(eq(certificateTable.id, cert.id));
      await recalculateCourseProgress(userId, courseId);
      return c.json({ success: true, setAside: setAside.length });
    }
  );

  // ── The signing key ────────────────────────────────────────────────────────

  async function issuerPublicKey(): Promise<string | null> {
    const row = await asSystem(() =>
      first(dbInstance, issuerKeyTable, eq(issuerKeyTable.active, true))
    );
    return row?.publicKeyMultibase ?? null;
  }

  /** The active key, created (and its private half sealed) the first time. */
  async function issuerKey(actorUserId: string, subject: string) {
    const secrets = ctx.secrets;
    if (!secrets) return null;
    return asSystem(async () => {
      await dbInstance.execute(sql`SELECT pg_advisory_xact_lock(hashtext('academy:issuer-key'))`);
      let row = await first(dbInstance, issuerKeyTable, eq(issuerKeyTable.active, true));
      if (!row) {
        const fresh = generateIssuerKey();
        [row] = await dbInstance
          .insert(issuerKeyTable)
          .values({
            publicKeyMultibase: fresh.publicKeyMultibase,
            privateKey: secrets.seal(KON_ID, fresh.privateKeyPkcs8),
          })
          .returning();
      }
      if (!isSealedSecret(row.privateKey)) throw new Error("academy issuer key is not sealed");
      const privateKeyPkcs8 = await secrets.open(KON_ID, row.privateKey, {
        purpose: "sign-certificate-credential",
        subject,
        actorUserId,
      });
      return { publicKeyMultibase: row.publicKeyMultibase, privateKeyPkcs8 };
    });
  }

  app.get(
    "/credentials/issuer",
    {
      id: "get-credential-issuer",
      summary: "The key that signs certificates",
      description:
        "Public: the issuer of this academy's credentials as a did:key and its Ed25519 public key (Multikey). A credential carries the same key in its issuer id, so this only confirms it is this academy's. 404 until the first credential is signed.",
      access: "public",
      output: { schema: z.object({ id: z.string(), publicKeyMultibase: z.string() }).passthrough() },
      errors: ["KITSUDEN_E_NOT_FOUND"],
    },
    async (c) => {
      const multibase = await issuerPublicKey();
      if (!multibase) return c.json({ error: "No credential has been signed yet" }, 404);
      const { did, verificationMethod } = didKeyOf(multibase);
      return c.json({
        id: did,
        verificationMethod,
        type: "Multikey",
        publicKeyMultibase: multibase,
        cryptosuite: "eddsa-jcs-2022",
      });
    }
  );

  app.get(
    "/credentials/:code",
    {
      id: "get-certificate-credential",
      summary: "My certificate as a signed credential",
      description:
        "Your certificate as an Open Badges 3.0 verifiable credential, signed with Ed25519 (eddsa-jcs-2022) by the academy's did:key: download it and share it; anyone checks the signature offline. Only a valid certificate (410 if revoked, expired or replaced). Your own certificates, or a learner's for an academy manager who manages them. 503 when the installation has no secrets key to keep the signing key sealed. Any signed-in account (an agent needs user:act or an academy-lms scope).",
      access: "session",
      permission: ANY_ACCOUNT,
      input: { params: CodeParam },
      output: { schema: Obj },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_UNAVAILABLE"],
    },
    async (c) => {
      const actor = await actorOf(c);
      const code = c.req.param("code");
      if (!validateCertificateCode(code)) return c.json({ error: "Invalid certificate code" }, 400);

      const cert = await first(dbInstance, certificateTable, eq(certificateTable.code, code));
      // Someone else's certificate is a 404, unless you manage its owner.
      let allowed = Boolean(cert && cert.userId === actor.id);
      if (cert && !allowed && managesAcademy(actor)) {
        allowed = administersAcademy(actor) || !(await outsideTheirGroups(actor, { userIds: [cert.userId] }));
      }
      if (!cert || !allowed) return c.json({ error: "Certificate not found" }, 404);
      const state = certificateState(cert);
      if (state !== "valid") return c.json({ error: `The certificate is ${state}` }, 410);
      if (!cert.contentHash || !cert.issuedAt) {
        return c.json(
          { error: "This certificate was issued before signed credentials; get it again once it is renewed" },
          410
        );
      }

      const key = await issuerKey(actor.id!, `certificate:${cert.id}`);
      if (!key) return c.json({ error: "Signed credentials need the installation's secrets key" }, 503);

      const course = await first(dbInstance, courseTable, eq(courseTable.id, cert.courseId));
      const data = (cert.dataJson ?? {}) as {
        userName?: string | null;
        courseName?: string;
        completedAt?: string | null;
      };
      const credential = openBadgeCredential(
        {
          code: cert.code,
          userId: cert.userId,
          userName: data.userName ?? null,
          courseId: cert.courseId,
          courseName: data.courseName ?? course?.title ?? "",
          courseDescription: course?.description ?? null,
          courseVersion: cert.courseVersion,
          completedAt: data.completedAt ? new Date(data.completedAt).toISOString() : null,
          issuedAt: cert.issuedAt.toISOString(),
          expiresAt: cert.expiresAt ? cert.expiresAt.toISOString() : null,
          contentHash: cert.contentHash,
        },
        didKeyOf(key.publicKeyMultibase).did
      );
      return c.json(signCredential(credential, key));
    }
  );
}
