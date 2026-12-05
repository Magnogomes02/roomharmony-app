import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { StoredCertificateInfo } from "@/lib/certificateVault";
import type { SignatureSnapshot } from "@/lib/contractPdf";

/**
 * Certificado digital da empresa (A1). Só o gestor cadastra, testa e remove.
 * O arquivo e a senha entram por aqui e nunca são devolvidos.
 */

export type CertificateStatus =
  | { ok: true; keyConfigured: boolean; certificate: StoredCertificateInfo | null }
  | { ok: false; message: string };

export type CertificateActionResult = { ok: true } | { ok: false; message: string };

export type CertificateTestResult =
  | { ok: true; pdfBase64: string; fileName: string }
  | { ok: false; message: string };

interface AuthContext {
  userId: string;
  supabase: { rpc: (fn: "has_role", args: { _user_id: string; _role: "gestor" }) => PromiseLike<{ data: unknown }> };
}

async function requireGestor(context: AuthContext): Promise<void> {
  const { data } = await context.supabase.rpc("has_role", { _user_id: context.userId, _role: "gestor" });
  if (data !== true) throw new Error("Apenas o gestor pode gerenciar o certificado.");
}

/** Mensagens dos erros conhecidos; o resto vira aviso genérico (detalhe só no log). */
function messageOf(err: unknown): string {
  if (err instanceof Error && (err.name === "VaultError" || err.name === "CertificateError")) return err.message;
  if (err instanceof Error && err.message.startsWith("Apenas o gestor")) return err.message;
  console.error("[certificado]", err);
  return "Não foi possível concluir agora. Tente novamente em instantes.";
}

async function audit(userId: string, action: string, metadata: Record<string, string>): Promise<void> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { error } = await supabaseAdmin
    .from("audit_logs")
    .insert({ actor_id: userId, action, entity_type: "company_certificate", metadata });
  if (error) console.error("[certificado] auditoria falhou", error.message);
}

export const getCertificateStatus = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<CertificateStatus> => {
    try {
      await requireGestor(context as unknown as AuthContext);
      const vault = await import("@/lib/certificateVault");
      return { ok: true, keyConfigured: vault.encryptionKeyConfigured(), certificate: await vault.readCertificateInfo() };
    } catch (err) {
      return { ok: false, message: messageOf(err) };
    }
  });

const saveInput = z.object({
  // .pfx em base64 (certificados A1 têm poucos KB)
  pfxBase64: z.string().min(100).max(200_000),
  password: z.string().min(1).max(200),
  authorized: z.literal(true),
});

export const saveCertificate = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) => saveInput.parse(data))
  .handler(async ({ data, context }): Promise<CertificateActionResult> => {
    try {
      const auth = context as unknown as AuthContext;
      await requireGestor(auth);
      const vault = await import("@/lib/certificateVault");
      const { loadPkcs12 } = await import("@/lib/pdfSigner");
      const bytes = vault.base64ToBytes(data.pfxBase64);
      const { info } = loadPkcs12(bytes, data.password);
      if (new Date(info.validTo).getTime() < Date.now()) {
        return { ok: false, message: "Este certificado está vencido. Envie um certificado válido." };
      }
      await vault.storeCertificate(bytes, data.password, info, auth.userId);
      await audit(auth.userId, "certificate.saved", { fingerprint: info.fingerprint, valid_to: info.validTo });
      return { ok: true };
    } catch (err) {
      return { ok: false, message: messageOf(err) };
    }
  });

export const removeCertificate = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<CertificateActionResult> => {
    try {
      const auth = context as unknown as AuthContext;
      await requireGestor(auth);
      const vault = await import("@/lib/certificateVault");
      await vault.deleteCertificate();
      await audit(auth.userId, "certificate.removed", {});
      return { ok: true };
    } catch (err) {
      return { ok: false, message: messageOf(err) };
    }
  });

/** Gera um PDF de exemplo assinado, para conferir no validador do ITI. */
export const testCertificate = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<CertificateTestResult> => {
    try {
      const auth = context as unknown as AuthContext;
      await requireGestor(auth);
      const vault = await import("@/lib/certificateVault");
      const cert = await vault.loadActiveCertificate();
      if (!cert) return { ok: false, message: "Nenhum certificado cadastrado." };
      const { DEFAULT_SIGNATURE_SETTINGS } = await import("@/lib/contractTemplates");
      const snapshot: SignatureSnapshot = {
        version: 1,
        document_type: "contrato",
        title: "DOCUMENTO DE TESTE DA ASSINATURA DIGITAL",
        body_html: "",
        blocks: [
          {
            kind: "para",
            runs: [{
              text: "Este arquivo serve apenas para conferir a assinatura digital da empresa. Não tem valor contratual.",
              bold: false, italic: false, underline: false,
            }],
          },
          { kind: "signatureParty", party: "locador" },
        ],
        data: { LOCADOR_NOME: cert.info.holder, LOCADOR_ASSINANTE: cert.info.holder },
        signature_settings: { ...DEFAULT_SIGNATURE_SETTINGS, show_party_document: false },
        branding: { clinic_name: cert.info.holder },
        file_name_base: "teste-assinatura-digital",
        signer_name: cert.info.holder,
      };
      const signed = await vault.buildCompanySignedPdf(snapshot, cert);
      await audit(auth.userId, "certificate.tested", { fingerprint: cert.info.fingerprint });
      return { ok: true, pdfBase64: vault.bytesToBase64(signed.bytes), fileName: "teste-assinatura-digital.pdf" };
    } catch (err) {
      return { ok: false, message: messageOf(err) };
    }
  });
