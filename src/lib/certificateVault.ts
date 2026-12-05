/**
 * Cofre do certificado digital da empresa. SOMENTE SERVIDOR: importe com
 * `await import(...)` dentro de funções de servidor.
 *
 * O .pfx e a senha ficam no banco cifrados (AES-256-GCM) com uma chave que só
 * existe no segredo CERT_ENCRYPTION_KEY do servidor. O banco sozinho não abre o
 * certificado, e nada disso volta para o navegador.
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { renderSnapshotPdf, type SignatureImage, type SignatureSnapshot } from "@/lib/contractPdf";
// a biblioteca de assinatura só é carregada quando há certificado: sem ele, nada muda no fluxo
import type { CertificateInfo, LoadedCertificate } from "@/lib/pdfSigner";

export class VaultError extends Error {
  constructor(public code: "no_key" | "no_table" | "expired" | "unreadable" | "database", message: string) {
    super(message);
    this.name = "VaultError";
  }
}

export function encryptionKeyConfigured(): boolean {
  return (process.env.CERT_ENCRYPTION_KEY ?? "").trim().length >= 32;
}

async function vaultKey(): Promise<CryptoKey> {
  if (!encryptionKeyConfigured()) {
    throw new VaultError("no_key", "Falta o segredo CERT_ENCRYPTION_KEY (pelo menos 32 caracteres) no servidor.");
  }
  const secret = new TextEncoder().encode(process.env.CERT_ENCRYPTION_KEY!.trim());
  const digest = await crypto.subtle.digest("SHA-256", secret);
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** `purpose` amarra cada texto cifrado ao seu campo (um não pode ser usado no lugar do outro). */
async function encrypt(bytes: Uint8Array<ArrayBuffer>, purpose: "pfx" | "password"): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(purpose) },
    await vaultKey(),
    bytes,
  );
  return `${bytesToBase64(iv)}.${bytesToBase64(new Uint8Array(data))}`;
}

async function decrypt(value: string, purpose: "pfx" | "password"): Promise<Uint8Array> {
  const [iv, data] = value.split(".");
  const key = await vaultKey();
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64ToBytes(iv), additionalData: new TextEncoder().encode(purpose) },
      key,
      base64ToBytes(data),
    );
    return new Uint8Array(plain);
  } catch {
    throw new VaultError(
      "unreadable",
      "Não foi possível abrir o certificado guardado. A chave do servidor mudou? Envie o certificado novamente.",
    );
  }
}

function missingTable(code?: string): boolean {
  return code === "42P01" || code === "PGRST205";
}

export interface StoredCertificateInfo extends CertificateInfo {
  authorizedAt: string;
}

/** Dados públicos do certificado cadastrado (sem o arquivo nem a senha). */
export async function readCertificateInfo(): Promise<StoredCertificateInfo | null> {
  const { data, error } = await supabaseAdmin
    .from("company_certificate")
    .select("holder_name,holder_document,issuer_name,icp_brasil,serial_number,valid_from,valid_to,fingerprint,authorized_at")
    .eq("id", 1)
    .maybeSingle();
  if (error) {
    if (missingTable(error.code)) throw new VaultError("no_table", "A tabela do certificado ainda não existe no banco.");
    throw new VaultError("database", error.message);
  }
  if (!data) return null;
  return {
    holder: data.holder_name,
    document: data.holder_document,
    issuer: data.issuer_name,
    icpBrasil: data.icp_brasil,
    serialNumber: data.serial_number,
    validFrom: data.valid_from,
    validTo: data.valid_to,
    fingerprint: data.fingerprint,
    authorizedAt: data.authorized_at,
  };
}

export async function storeCertificate(
  pfx: Uint8Array<ArrayBuffer>,
  password: string,
  info: CertificateInfo,
  userId: string,
): Promise<void> {
  const row = {
    id: 1,
    pfx_encrypted: await encrypt(pfx, "pfx"),
    password_encrypted: await encrypt(new TextEncoder().encode(password), "password"),
    holder_name: info.holder,
    holder_document: info.document,
    issuer_name: info.issuer,
    icp_brasil: info.icpBrasil,
    serial_number: info.serialNumber,
    valid_from: info.validFrom,
    valid_to: info.validTo,
    fingerprint: info.fingerprint,
    authorized_by: userId,
    authorized_at: new Date().toISOString(),
  };
  const { error } = await supabaseAdmin.from("company_certificate").upsert(row, { onConflict: "id" });
  if (error) {
    if (missingTable(error.code)) throw new VaultError("no_table", "A tabela do certificado ainda não existe no banco.");
    throw new VaultError("database", error.message);
  }
}

export async function deleteCertificate(): Promise<void> {
  const { error } = await supabaseAdmin.from("company_certificate").delete().eq("id", 1);
  if (error) throw new VaultError("database", error.message);
}

/**
 * Certificado pronto para assinar, ou `null` quando não há nenhum cadastrado
 * (inclusive se a tabela ainda não foi criada). Cadastrado mas inutilizável gera erro.
 */
export async function loadActiveCertificate(): Promise<LoadedCertificate | null> {
  const { data, error } = await supabaseAdmin
    .from("company_certificate")
    .select("pfx_encrypted,password_encrypted,valid_to")
    .eq("id", 1)
    .maybeSingle();
  if (error) {
    if (missingTable(error.code)) return null;
    throw new VaultError("database", error.message);
  }
  if (!data) return null;
  if (new Date(data.valid_to).getTime() < Date.now()) {
    throw new VaultError("expired", "O certificado digital da empresa venceu.");
  }
  const pfx = await decrypt(data.pfx_encrypted, "pfx");
  const password = new TextDecoder().decode(await decrypt(data.password_encrypted, "password"));
  const { loadPkcs12 } = await import("@/lib/pdfSigner");
  return loadPkcs12(pfx, password);
}

function formatDocument(doc: string | null): string | null {
  if (!doc) return null;
  if (doc.length === 14) return `CNPJ ${doc.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, "$1.$2.$3/$4-$5")}`;
  return `CPF ***.${doc.slice(3, 6)}.${doc.slice(6, 9)}-**`;
}

/**
 * Monta o PDF no servidor a partir do documento congelado e aplica o selo e a
 * assinatura digital da empresa. O arquivo enviado pelo celular não é usado.
 */
export async function buildCompanySignedPdf(
  snapshot: SignatureSnapshot,
  cert: LoadedCertificate,
  professionalSignature?: SignatureImage,
): Promise<{ bytes: Uint8Array; fileName: string }> {
  const { signPdf } = await import("@/lib/pdfSigner");
  const date = new Date();
  const zone = { timeZone: "America/Recife" } as const;
  const day = date.toLocaleDateString("pt-BR", zone);
  const time = date.toLocaleTimeString("pt-BR", { ...zone, hour: "2-digit", minute: "2-digit" });
  const seal = [
    "Assinado digitalmente por",
    cert.info.holder,
    formatDocument(cert.info.document),
    `em ${day} às ${time}`,
    cert.info.icpBrasil ? "Certificado ICP-Brasil" : "Certificado digital",
  ].filter((l): l is string => !!l);

  const { blob, fileName } = await renderSnapshotPdf(snapshot, {
    locatarioSignature: professionalSignature,
    companyStamp: seal,
    signedDate: day,
  });
  const bytes = signPdf(new Uint8Array(await blob.arrayBuffer()), cert, {
    name: cert.info.holder,
    reason: "Assinatura da empresa",
    date,
  });
  return { bytes, fileName };
}
