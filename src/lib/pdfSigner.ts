/**
 * Assinatura digital de PDF com certificado A1 (.pfx / .p12).
 *
 * Aplica uma assinatura CMS destacada (adbe.pkcs7.detached, SHA-256) em uma
 * atualização incremental do PDF. Serve para os PDFs gerados pelo jsPDF (tabela
 * xref clássica). Deve ser a ÚLTIMA operação sobre o arquivo: qualquer byte
 * alterado depois invalida a assinatura.
 *
 * Usado só no servidor.
 */
import forge from "node-forge";

export type CertificateErrorCode = "invalid_file" | "wrong_password" | "no_key" | "unsupported_pdf";

export class CertificateError extends Error {
  constructor(public code: CertificateErrorCode, message: string) {
    super(message);
    this.name = "CertificateError";
  }
}

export interface CertificateInfo {
  /** Nome do titular (sem o documento). */
  holder: string;
  /** CNPJ ou CPF presente no nome do certificado (padrão ICP-Brasil "NOME:00000000000000"). */
  document: string | null;
  issuer: string;
  icpBrasil: boolean;
  serialNumber: string;
  validFrom: string;
  validTo: string;
  /** SHA-256 do certificado do titular. */
  fingerprint: string;
}

export interface LoadedCertificate {
  info: CertificateInfo;
  privateKey: unknown;
  certificate: unknown;
  chain: unknown[];
}

/** Espaço reservado para a assinatura (certificado + cadeia), em bytes. */
const SIGNATURE_BYTES = 16384;

function toBinary(bytes: Uint8Array): string {
  let out = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    out += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return out;
}

function fromBinary(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function attr(subject: any, name: string): string {
  const field = subject.getField(name);
  if (!field?.value) return "";
  const raw = String(field.value);
  try {
    return forge.util.decodeUtf8(raw);
  } catch {
    return raw;
  }
}

/** Abre o .pfx com a senha e devolve a chave, o certificado do titular e a cadeia. */
export function loadPkcs12(bytes: Uint8Array, password: string): LoadedCertificate {
  let asn1;
  try {
    asn1 = forge.asn1.fromDer(forge.util.createBuffer(toBinary(bytes)), false);
  } catch {
    throw new CertificateError("invalid_file", "O arquivo não é um certificado .pfx ou .p12 válido.");
  }
  let p12;
  try {
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, false, password);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/password|mac/i.test(msg)) {
      throw new CertificateError("wrong_password", "A senha do certificado não confere.");
    }
    throw new CertificateError("invalid_file", "Não foi possível ler o certificado. Confira se é um arquivo A1 (.pfx).");
  }

  const bagsOf = (type: string) => p12.getBags({ bagType: type })[type] ?? [];
  const keyBag = [...bagsOf(forge.pki.oids.pkcs8ShroudedKeyBag), ...bagsOf(forge.pki.oids.keyBag)]
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .find((b: any) => b.key);
  if (!keyBag) {
    throw new CertificateError("no_key", "O arquivo não contém a chave privada. Exporte o certificado A1 completo.");
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const certs: any[] = bagsOf(forge.pki.oids.certBag).map((b: any) => b.cert).filter(Boolean);
  const privateKey = keyBag.key;
  const leaf = certs.find((c) => c.publicKey?.n && c.publicKey.n.compareTo(privateKey.n) === 0);
  if (!leaf) {
    throw new CertificateError("no_key", "O certificado do titular não foi encontrado no arquivo.");
  }

  const commonName = attr(leaf.subject, "CN");
  const match = commonName.match(/^(.*?):(\d{11}|\d{14})$/);
  const issuerOrg = attr(leaf.issuer, "O");
  const der = forge.asn1.toDer(forge.pki.certificateToAsn1(leaf)).getBytes();
  const md = forge.md.sha256.create();
  md.update(der);

  return {
    privateKey,
    certificate: leaf,
    chain: certs.filter((c) => c !== leaf),
    info: {
      holder: (match ? match[1] : commonName).trim(),
      document: match ? match[2] : null,
      issuer: attr(leaf.issuer, "CN") || issuerOrg,
      icpBrasil: /icp-?brasil/i.test(`${issuerOrg} ${attr(leaf.subject, "O")}`),
      serialNumber: String(leaf.serialNumber),
      validFrom: leaf.validity.notBefore.toISOString(),
      validTo: leaf.validity.notAfter.toISOString(),
      fingerprint: md.digest().toHex(),
    },
  };
}

/** Texto PDF em UTF-16BE (aceita acentos). */
function pdfText(value: string): string {
  let hex = "FEFF";
  for (let i = 0; i < value.length; i++) hex += value.charCodeAt(i).toString(16).padStart(4, "0");
  return `<${hex.toUpperCase()}>`;
}

function pdfDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `(D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`
    + `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}+00'00')`;
}

interface PdfIndex {
  xrefOffset: number;
  offsets: Map<number, number>;
  size: number;
  root: number;
  info: string | null;
  id: string | null;
}

function unsupported(): never {
  throw new CertificateError("unsupported_pdf", "Este PDF não está no formato que o sistema sabe assinar.");
}

function indexPdf(pdf: string): PdfIndex {
  const tail = pdf.match(/startxref\s+(\d+)\s+%%EOF\s*$/);
  if (!tail) unsupported();
  const xrefOffset = Number(tail[1]);
  const table = pdf.slice(xrefOffset);
  if (!table.startsWith("xref")) unsupported();
  const trailerAt = table.indexOf("trailer");
  if (trailerAt < 0) unsupported();

  const offsets = new Map<number, number>();
  const lines = table.slice(4, trailerAt).trim().split(/\r?\n|\r/);
  let next = 0;
  for (const line of lines) {
    const header = line.trim().match(/^(\d+) (\d+)$/);
    if (header) { next = Number(header[1]); continue; }
    const entry = line.trim().match(/^(\d{10}) \d{5} ([nf])$/);
    if (!entry) continue;
    if (entry[2] === "n") offsets.set(next, Number(entry[1]));
    next++;
  }

  const trailer = table.slice(trailerAt);
  const size = trailer.match(/\/Size\s+(\d+)/);
  const root = trailer.match(/\/Root\s+(\d+)\s+0\s+R/);
  if (!size || !root) unsupported();
  return {
    xrefOffset,
    offsets,
    size: Number(size[1]),
    root: Number(root[1]),
    info: trailer.match(/\/Info\s+\d+\s+0\s+R/)?.[0] ?? null,
    id: trailer.match(/\/ID\s*\[[^\]]*\]/)?.[0] ?? null,
  };
}

/** Dicionário de um objeto (sem stream), do primeiro `<<` ao último `>>`. */
function objectDict(pdf: string, index: PdfIndex, num: number): string {
  const at = index.offsets.get(num);
  if (at === undefined) unsupported();
  const end = pdf.indexOf("endobj", at);
  const body = pdf.slice(at, end);
  const from = body.indexOf("<<");
  const to = body.lastIndexOf(">>");
  if (end < 0 || from < 0 || to < 0) unsupported();
  return body.slice(from, to + 2);
}

function addToDict(dict: string, entry: string): string {
  return `${dict.slice(0, dict.lastIndexOf(">>"))}${entry}\n>>`;
}

export interface SignOptions {
  /** Nome exibido pelos leitores de PDF. */
  name: string;
  reason: string;
  date: Date;
}

/** Devolve uma cópia do PDF com a assinatura digital do certificado. */
export function signPdf(bytes: Uint8Array, cert: LoadedCertificate, opts: SignOptions): Uint8Array {
  let pdf = toBinary(bytes);
  const index = indexPdf(pdf);
  if (!pdf.endsWith("\n")) pdf += "\n";

  const catalog = objectDict(pdf, index, index.root);
  if (catalog.includes("/AcroForm")) unsupported();
  const pagesRef = catalog.match(/\/Pages\s+(\d+)\s+0\s+R/);
  if (!pagesRef) unsupported();
  const kids = objectDict(pdf, index, Number(pagesRef[1])).match(/\/Kids\s*\[\s*(\d+)\s+0\s+R/);
  if (!kids) unsupported();
  const pageNum = Number(kids[1]);
  const page = objectDict(pdf, index, pageNum);

  const sigNum = index.size;
  const widgetNum = index.size + 1;
  let newPage: string;
  if (/\/Annots\s*\[/.test(page)) {
    newPage = page.replace(/\/Annots\s*\[/, `/Annots [${widgetNum} 0 R `);
  } else if (page.includes("/Annots")) {
    unsupported();
  } else {
    newPage = addToDict(page, `/Annots [${widgetNum} 0 R]`);
  }

  const byteRangeSlot = "/ByteRange [0 ********** ********** **********]";
  const contentsSlot = `<${"0".repeat(SIGNATURE_BYTES * 2)}>`;

  const objects: [number, string][] = [
    [index.root, addToDict(catalog, `/AcroForm << /Fields [${widgetNum} 0 R] /SigFlags 3 >>`)],
    [pageNum, newPage],
    [sigNum, [
      "<<",
      "/Type /Sig",
      "/Filter /Adobe.PPKLite",
      "/SubFilter /adbe.pkcs7.detached",
      byteRangeSlot,
      `/Contents ${contentsSlot}`,
      `/Name ${pdfText(opts.name)}`,
      `/Reason ${pdfText(opts.reason)}`,
      `/M ${pdfDate(opts.date)}`,
      ">>",
    ].join("\n")],
    [widgetNum, [
      "<<",
      "/Type /Annot",
      "/Subtype /Widget",
      "/FT /Sig",
      "/Rect [0 0 0 0]",
      `/V ${sigNum} 0 R`,
      `/T ${pdfText("Assinatura digital da empresa")}`,
      "/F 132",
      `/P ${pageNum} 0 R`,
      ">>",
    ].join("\n")],
  ];

  const offsets: [number, number][] = [];
  for (const [num, dict] of objects) {
    offsets.push([num, pdf.length]);
    pdf += `${num} 0 obj\n${dict}\nendobj\n`;
  }

  const xrefAt = pdf.length;
  pdf += "xref\n0 1\n0000000000 65535 f \n";
  for (const [num, off] of [...offsets].sort((a, b) => a[0] - b[0])) {
    pdf += `${num} 1\n${String(off).padStart(10, "0")} 00000 n \n`;
  }
  pdf += [
    "trailer",
    "<<",
    `/Size ${index.size + 2}`,
    `/Root ${index.root} 0 R`,
    index.info,
    index.id,
    `/Prev ${index.xrefOffset}`,
    ">>",
    "startxref",
    String(xrefAt),
    "%%EOF",
    "",
  ].filter((l) => l !== null).join("\n");

  // intervalo assinado: tudo menos o valor de /Contents
  const contentsAt = pdf.lastIndexOf(contentsSlot);
  const afterContents = contentsAt + contentsSlot.length;
  const range = `/ByteRange [0 ${contentsAt} ${afterContents} ${pdf.length - afterContents}]`;
  if (range.length > byteRangeSlot.length) unsupported();
  pdf = pdf.replace(byteRangeSlot, range.padEnd(byteRangeSlot.length, " "));

  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(pdf.slice(0, contentsAt) + pdf.slice(afterContents));
  p7.addCertificate(cert.certificate);
  for (const c of cert.chain) p7.addCertificate(c);
  p7.addSigner({
    key: cert.privateKey,
    certificate: cert.certificate,
    digestAlgorithm: forge.pki.oids.sha256,
    // A ordem importa: validadores (como o do ITI) reordenam os atributos pela codificação
    // DER antes de conferir a assinatura, e o node-forge assina na ordem informada.
    // contentType, signingTime e messageDigest já é a ordem DER; fora dela, a assinatura reprova.
    authenticatedAttributes: [
      { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
      { type: forge.pki.oids.signingTime, value: opts.date },
      { type: forge.pki.oids.messageDigest },
    ],
  });
  p7.sign({ detached: true });
  const hex = forge.util.bytesToHex(forge.asn1.toDer(p7.toAsn1()).getBytes());
  if (hex.length > SIGNATURE_BYTES * 2) {
    throw new CertificateError("unsupported_pdf", "A cadeia do certificado é grande demais para o espaço reservado.");
  }

  pdf = pdf.slice(0, contentsAt + 1) + hex.padEnd(SIGNATURE_BYTES * 2, "0") + pdf.slice(afterContents - 1);
  return fromBinary(pdf);
}
