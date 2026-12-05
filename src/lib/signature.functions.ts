import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import type { SignatureSnapshot } from "@/lib/contractPdf";

/**
 * Assinatura pelo celular: funções de servidor da página pública /assinar.
 *
 * O público não tem acesso às tabelas. Estas funções usam a chave de serviço
 * (SUPABASE_SERVICE_ROLE_KEY, só no servidor) e chamam as funções do banco
 * signature_open / signature_complete, que conferem o token e o CPF. O CPF nunca
 * volta para o navegador e nada é gravado sem passar por essa conferência.
 */

export type SignatureErrorCode =
  | "not_found"
  | "cancelled"
  | "already_signed"
  | "expired"
  | "locked"
  | "no_cpf"
  | "cpf_mismatch"
  | "invalid"
  | "company_signature"
  | "outdated_link"
  | "server";

export type OpenSignatureResult =
  | {
      ok: true;
      documentType: "contrato" | "aditivo";
      signerName: string;
      expiresAt: string;
      snapshot: SignatureSnapshot;
      /** A empresa assina digitalmente este mesmo documento quando o envio terminar. */
      companySigns: boolean;
    }
  | { ok: false; code: SignatureErrorCode; message: string; attemptsLeft?: number };

export type SubmitSignatureResult =
  /** `signedPdfBase64` vem quando o servidor montou o documento com a assinatura digital da empresa. */
  | { ok: true; signedPdfBase64?: string }
  | { ok: false; code: SignatureErrorCode; message: string; attemptsLeft?: number };

const MESSAGES: Record<SignatureErrorCode, string> = {
  not_found: "Este link não é válido. Confira se ele foi copiado por inteiro ou peça um novo à clínica.",
  cancelled: "Este link foi cancelado. Peça um novo à clínica.",
  already_signed: "Este documento já foi assinado.",
  expired: "Este link expirou. Peça um novo à clínica.",
  locked: "Houve tentativas demais com o CPF. Por segurança, o link foi bloqueado. Peça um novo à clínica.",
  no_cpf: "O seu cadastro na clínica está sem CPF. Procure a clínica para corrigir e receber um novo link.",
  cpf_mismatch: "O CPF não confere com o cadastro.",
  invalid: "Os dados enviados não são válidos. Recarregue a página e tente de novo.",
  company_signature:
    "A assinatura digital da clínica está indisponível, por isso o documento não foi enviado. Avise a clínica.",
  outdated_link: "Este link foi criado antes da assinatura digital da clínica. Peça um novo link a ela.",
  server: "Não foi possível concluir agora. Tente novamente em instantes.",
};

function failure(code: SignatureErrorCode, attemptsLeft?: number): { ok: false; code: SignatureErrorCode; message: string; attemptsLeft?: number } {
  let message = MESSAGES[code];
  if (code === "cpf_mismatch" && typeof attemptsLeft === "number") {
    message = `${MESSAGES.cpf_mismatch} ${attemptsLeft === 1 ? "Resta 1 tentativa." : `Restam ${attemptsLeft} tentativas.`}`;
  }
  return { ok: false, code, message, attemptsLeft };
}

interface RpcOpen {
  ok?: boolean;
  code?: string;
  attempts_left?: number;
  request_id?: string;
  document_type?: "contrato" | "aditivo";
  professional_id?: string;
  signer_name?: string;
  expires_at?: string;
  snapshot?: SignatureSnapshot;
}

const KNOWN_CODES: SignatureErrorCode[] = [
  "not_found", "cancelled", "already_signed", "expired", "locked", "no_cpf", "cpf_mismatch",
];

/** Há certificado válido cadastrado? Só informa a tela; a conferência de fato é no envio. */
async function companyWillSign(): Promise<boolean> {
  try {
    const { readCertificateInfo } = await import("@/lib/certificateVault");
    const info = await readCertificateInfo();
    return !!info && new Date(info.validTo).getTime() > Date.now();
  } catch {
    return false;
  }
}

function codeOf(res: RpcOpen): SignatureErrorCode {
  const c = res.code as SignatureErrorCode | undefined;
  return c && KNOWN_CODES.includes(c) ? c : "server";
}

async function requestInfo(): Promise<{ ip: string | null; userAgent: string | null }> {
  const { getRequest } = await import("@tanstack/react-start/server");
  const headers = getRequest()?.headers;
  const forwarded = headers?.get("x-forwarded-for")?.split(",")[0]?.trim();
  const ip = headers?.get("cf-connecting-ip") ?? forwarded ?? headers?.get("x-real-ip") ?? null;
  return { ip, userAgent: headers?.get("user-agent") ?? null };
}

const openInput = z.object({
  token: z.string().min(32).max(128),
  cpf: z.string().min(11).max(20),
});

/** Confere token e CPF e devolve o documento para leitura. */
export const openSignatureSession = createServerFn({ method: "POST" })
  .validator((data: unknown) => openInput.parse(data))
  .handler(async ({ data }): Promise<OpenSignatureResult> => {
    try {
      const { ip, userAgent } = await requestInfo();
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const { data: res, error } = await supabaseAdmin.rpc("signature_open", {
        _token: data.token,
        _cpf: data.cpf,
        _ip: ip ?? undefined,
        _user_agent: userAgent ?? undefined,
      });
      if (error) {
        console.error("[assinatura] signature_open falhou", error.message);
        return failure("server");
      }
      const r = (res ?? {}) as RpcOpen;
      if (!r.ok || !r.snapshot || !r.document_type) return failure(codeOf(r), r.attempts_left);
      return {
        ok: true,
        documentType: r.document_type,
        signerName: r.signer_name ?? "",
        expiresAt: r.expires_at ?? "",
        snapshot: r.snapshot,
        companySigns: !!r.snapshot.blocks && (await companyWillSign()),
      };
    } catch (err) {
      console.error("[assinatura] erro ao abrir", err);
      return failure("server");
    }
  });

const submitInput = z.object({
  token: z.string().min(32).max(128),
  cpf: z.string().min(11).max(20),
  // PDF final em base64 (limite de ~6 MB de arquivo)
  pdfBase64: z.string().min(100).max(8_500_000),
  // o desenho da assinatura: usado quando o servidor monta o PDF (certificado da empresa)
  signatureImage: z.object({
    data: z.string().startsWith("data:image/png;base64,").max(1_500_000),
    w: z.number().positive().max(10_000),
    h: z.number().positive().max(10_000),
  }),
});

function safeName(base: string): string {
  const cleaned = base.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 100) || "documento";
  return `${cleaned}-assinado.pdf`;
}

/** Recebe o PDF assinado, guarda no storage e registra a assinatura. */
export const submitSignature = createServerFn({ method: "POST" })
  .validator((data: unknown) => submitInput.parse(data))
  .handler(async ({ data }): Promise<SubmitSignatureResult> => {
    let uploadedPath: string | null = null;
    try {
      const { ip, userAgent } = await requestInfo();
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

      // 1) confere token e CPF (conta tentativa) e descobre os ids
      const opened = await supabaseAdmin.rpc("signature_open", {
        _token: data.token, _cpf: data.cpf, _ip: ip ?? undefined, _user_agent: userAgent ?? undefined,
      });
      if (opened.error) {
        console.error("[assinatura] signature_open falhou", opened.error.message);
        return failure("server");
      }
      const o = (opened.data ?? {}) as RpcOpen;
      if (!o.ok || !o.request_id || !o.professional_id) return failure(codeOf(o), o.attempts_left);

      // 2) com certificado da empresa, o servidor monta o PDF a partir do documento guardado
      //    e assina: nunca assinamos um arquivo vindo do celular
      const vault = await import("@/lib/certificateVault");
      let bytes: Uint8Array<ArrayBuffer>;
      let companyFingerprint: string | null = null;
      try {
        const certificate = await vault.loadActiveCertificate();
        if (certificate) {
          if (!o.snapshot?.blocks) return failure("outdated_link");
          const built = await vault.buildCompanySignedPdf(o.snapshot, certificate, data.signatureImage);
          bytes = new Uint8Array(built.bytes);
          companyFingerprint = certificate.info.fingerprint;
        } else {
          bytes = vault.base64ToBytes(data.pdfBase64);
        }
      } catch (err) {
        console.error("[assinatura] assinatura da empresa falhou", err);
        return failure("company_signature");
      }

      // 3) valida o PDF e calcula o hash
      const isPdf = bytes.length > 1000 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
      if (!isPdf) return failure("invalid");
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const hash = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");

      // 4) guarda o arquivo (caminho por pedido: repetir a chamada não duplica)
      const path = `${o.professional_id}/${o.request_id}-assinado.pdf`;
      const up = await supabaseAdmin.storage
        .from("contract-attachments")
        .upload(path, bytes, { contentType: "application/pdf", upsert: true });
      if (up.error) {
        console.error("[assinatura] upload falhou", up.error.message);
        return failure("server");
      }
      uploadedPath = path;

      // 5) registra a assinatura (reconfere token e CPF dentro da mesma função)
      const done = await supabaseAdmin.rpc("signature_complete", {
        _token: data.token,
        _cpf: data.cpf,
        _file_path: path,
        _file_name: safeName(o.snapshot?.file_name_base ?? "documento"),
        _file_size: bytes.length,
        _pdf_hash: hash,
        _ip: ip ?? undefined,
        _user_agent: userAgent ?? undefined,
      });
      const d = (done.data ?? {}) as RpcOpen;
      if (done.error || !d.ok) {
        if (done.error) console.error("[assinatura] signature_complete falhou", done.error.message);
        await supabaseAdmin.storage.from("contract-attachments").remove([path]);
        uploadedPath = null;
        return failure(done.error ? "server" : codeOf(d), d.attempts_left);
      }
      if (!companyFingerprint) return { ok: true };
      const audit = await supabaseAdmin.from("audit_logs").insert({
        action: "certificate.used",
        entity_type: "company_certificate",
        metadata: { fingerprint: companyFingerprint, request_id: o.request_id, pdf_hash: hash },
      });
      if (audit.error) console.error("[assinatura] auditoria do certificado falhou", audit.error.message);
      return { ok: true, signedPdfBase64: vault.bytesToBase64(bytes) };
    } catch (err) {
      console.error("[assinatura] erro ao assinar", err);
      if (uploadedPath) {
        try {
          const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
          await supabaseAdmin.storage.from("contract-attachments").remove([uploadedPath]);
        } catch { /* melhor esforço */ }
      }
      return failure("server");
    }
  });
