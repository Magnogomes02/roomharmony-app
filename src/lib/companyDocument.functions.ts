import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { ClinicBranding, SignatureSnapshot } from "@/lib/contractPdf";

/**
 * Contratos e aditivos baixados ou anexados dentro do sistema: entrega o arquivo
 * já assinado pelo profissional ou aplica a assinatura digital da empresa.
 * O certificado nunca sai do servidor, e só o gestor gera um arquivo assinado.
 */

export type StoredDocumentResult =
  | { ok: true; document: { url: string; fileName: string; signedAt: string | null } | null }
  | { ok: false; message: string };

export type UnsignedReason = "not_gestor" | "no_certificate" | "not_active" | "cancelled";

export type CompanySignResult =
  | { ok: true; signed: true; pdfBase64: string; fileName: string }
  /** Documento que não leva a assinatura: o navegador gera o PDF como sempre. */
  | { ok: true; signed: false; reason: UnsignedReason }
  | { ok: false; message: string };

const LOOKUP_FAILED = "Não foi possível verificar se há uma versão já assinada.";
const SIGN_FAILED = "Não foi possível assinar o documento agora.";

const target = { contractId: z.string().uuid(), addendumId: z.string().uuid().nullable() };
const lookupInput = z.object(target);

/** Arquivo assinado pelo profissional no link do celular, se houver. */
export const findSignedDocument = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) => lookupInput.parse(data))
  .handler(async ({ data, context }): Promise<StoredDocumentResult> => {
    try {
      // as regras de acesso do usuário decidem se ele enxerga o contrato
      const contract = await context.supabase.from("contracts").select("id").eq("id", data.contractId).maybeSingle();
      if (contract.error || !contract.data) return { ok: false, message: LOOKUP_FAILED };

      // os pedidos de assinatura só o gestor lê; daqui sai apenas o id do anexo
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const query = supabaseAdmin
        .from("signature_requests")
        .select("signed_attachment_id,signed_at")
        .eq("contract_id", data.contractId)
        .eq("status", "assinado")
        .not("signed_attachment_id", "is", null);
      const request = await (data.addendumId ? query.eq("addendum_id", data.addendumId) : query.is("addendum_id", null))
        .order("signed_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (request.error) {
        console.error("[documento] consulta de assinatura falhou", request.error.message);
        return { ok: false, message: LOOKUP_FAILED };
      }
      if (!request.data?.signed_attachment_id) return { ok: true, document: null };

      // o anexo e o arquivo são lidos com as permissões de quem pediu
      const attachment = await context.supabase
        .from("contract_attachments")
        .select("file_path,file_name")
        .eq("id", request.data.signed_attachment_id)
        .maybeSingle();
      if (attachment.error) return { ok: false, message: LOOKUP_FAILED };
      if (!attachment.data) return { ok: true, document: null };
      const link = await context.supabase.storage
        .from("contract-attachments")
        .createSignedUrl(attachment.data.file_path, 60, { download: attachment.data.file_name });
      if (link.error || !link.data) return { ok: false, message: "Não foi possível abrir o arquivo assinado." };
      return {
        ok: true,
        document: { url: link.data.signedUrl, fileName: attachment.data.file_name, signedAt: request.data.signed_at },
      };
    } catch (err) {
      console.error("[documento] erro ao procurar a versão assinada", err);
      return { ok: false, message: LOOKUP_FAILED };
    }
  });

const run = z.object({
  text: z.string().max(20_000),
  bold: z.boolean(),
  italic: z.boolean(),
  underline: z.boolean(),
});

const block = z.object({
  kind: z.enum(["para", "heading", "list", "hr", "pageBreak", "signatureBlock", "signatureParty"]),
  level: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  align: z.enum(["left", "center", "right", "justify"]).optional(),
  runs: z.array(run).max(1000).optional(),
  listOrdered: z.boolean().optional(),
  items: z.array(z.array(run).max(1000)).max(500).optional(),
  party: z.enum(["locador", "locatario"]).optional(),
});

const signInput = z.object({
  ...target,
  // o documento montado no navegador do gestor; a identidade visual é lida no servidor
  snapshot: z.object({
    version: z.literal(1),
    document_type: z.enum(["contrato", "aditivo"]),
    title: z.string().max(1000),
    body_html: z.string().max(300_000),
    blocks: z.array(block).max(3000),
    data: z.record(z.string(), z.union([z.string().max(30_000), z.number(), z.null()])),
    signature_settings: z.object({
      layout: z.enum(["side_by_side", "stacked"]),
      show_date: z.boolean(),
      reserved_height_mm: z.number().min(25).max(80),
      force_new_page_if_needed: z.boolean(),
      show_qualification: z.boolean(),
      show_party_document: z.boolean(),
    }),
    file_name_base: z.string().regex(/^[A-Za-z0-9_.-]{1,150}$/),
    signer_name: z.string().max(300),
  }),
});

/** Monta o PDF no servidor e aplica o selo e a assinatura digital da empresa. */
export const signCompanyDocument = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) => signInput.parse(data))
  .handler(async ({ data, context }): Promise<CompanySignResult> => {
    const unsigned = (reason: UnsignedReason): CompanySignResult => ({ ok: true, signed: false, reason });
    try {
      const role = await context.supabase.rpc("has_role", { _user_id: context.userId, _role: "gestor" });
      if (role.error) throw new Error(role.error.message);
      if (role.data !== true) return unsigned("not_gestor");

      const vault = await import("@/lib/certificateVault");
      const certificate = await vault.loadActiveCertificate();
      if (!certificate) return unsigned("no_certificate");

      const contract = await context.supabase.from("contracts").select("status").eq("id", data.contractId).single();
      if (contract.error) throw new Error(contract.error.message);
      if (contract.data.status !== "ativo") return unsigned("not_active");
      if (data.addendumId) {
        const addendum = await context.supabase
          .from("contract_addenda").select("status").eq("id", data.addendumId).eq("contract_id", data.contractId).single();
        if (addendum.error) throw new Error(addendum.error.message);
        if (addendum.data.status === "cancelado") return unsigned("cancelled");
      }

      const branding = await context.supabase.from("settings").select("value").eq("key", "clinic_branding").maybeSingle();
      if (branding.error) throw new Error(branding.error.message);
      const snapshot: SignatureSnapshot = {
        ...data.snapshot,
        branding: (branding.data?.value ?? {}) as ClinicBranding,
      };

      const { missingSnapshotFields } = await import("@/lib/contractPdf");
      const missing = missingSnapshotFields(snapshot);
      if (missing.length > 0) {
        return { ok: false, message: `O documento está incompleto. Falta preencher: ${missing.join(", ")}.` };
      }

      const built = await vault.buildCompanySignedPdf(snapshot, certificate);
      const bytes = new Uint8Array(built.bytes);
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const hash = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");

      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const audit = await supabaseAdmin.from("audit_logs").insert({
        actor_id: context.userId,
        action: "certificate.used",
        entity_type: "company_certificate",
        metadata: {
          fingerprint: certificate.info.fingerprint,
          contract_id: data.contractId,
          addendum_id: data.addendumId,
          pdf_hash: hash,
        },
      });
      if (audit.error) console.error("[documento] auditoria do certificado falhou", audit.error.message);

      return {
        ok: true,
        signed: true,
        pdfBase64: vault.bytesToBase64(bytes),
        fileName: `${snapshot.file_name_base}-assinado-empresa.pdf`,
      };
    } catch (err) {
      console.error("[documento] assinatura da empresa falhou", err);
      const known = err instanceof Error && (err.name === "VaultError" || err.name === "CertificateError");
      return { ok: false, message: known ? (err as Error).message : SIGN_FAILED };
    }
  });
