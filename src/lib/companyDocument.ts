import { findSignedDocument, signCompanyDocument, type UnsignedReason } from "@/lib/companyDocument.functions";
import type { SignatureSnapshot } from "@/lib/contractPdf";

/** Lado do navegador dos downloads de contratos e aditivos assinados. */

export type CompanySignature =
  | { kind: "signed"; blob: Blob; fileName: string }
  | { kind: "unsigned"; reason: UnsignedReason }
  /** Havia certificado, mas a assinatura não saiu: quem chamou decide se segue sem ela. */
  | { kind: "failed"; message: string };

/** Baixa um endereço por um link: ao contrário de `window.open`, não é barrado depois de uma espera. */
export function downloadFromUrl(href: string, fileName: string) {
  const a = document.createElement("a");
  a.href = href;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export function saveBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  downloadFromUrl(url, fileName);
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * Baixa o arquivo assinado pelo profissional, se houver. Devolve `null` quando
 * não há; lança erro quando não foi possível consultar.
 */
export async function downloadSignedDocument(
  contractId: string,
  addendumId: string | null,
): Promise<{ signedAt: string | null } | null> {
  const res = await findSignedDocument({ data: { contractId, addendumId } });
  if (!res.ok) throw new Error(res.message);
  if (!res.document) return null;
  downloadFromUrl(res.document.url, res.document.fileName);
  return { signedAt: res.document.signedAt };
}

/** Pede ao servidor o PDF com a assinatura digital da empresa. */
export async function requestCompanySignature(
  contractId: string,
  addendumId: string | null,
  snapshot: SignatureSnapshot,
): Promise<CompanySignature> {
  try {
    if (!snapshot.blocks) return { kind: "failed", message: "Não foi possível preparar o documento para assinar." };
    const res = await signCompanyDocument({
      data: { contractId, addendumId, snapshot: { ...snapshot, blocks: snapshot.blocks } },
    });
    if (!res.ok) return { kind: "failed", message: res.message };
    if (!res.signed) return { kind: "unsigned", reason: res.reason };
    const bytes = Uint8Array.from(atob(res.pdfBase64), (c) => c.charCodeAt(0));
    return { kind: "signed", blob: new Blob([bytes], { type: "application/pdf" }), fileName: res.fileName };
  } catch (err) {
    console.error("[documento] falha ao pedir a assinatura", err);
    return { kind: "failed", message: "Não foi possível assinar o documento agora." };
  }
}
