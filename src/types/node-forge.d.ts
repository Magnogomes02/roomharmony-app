// A biblioteca não traz tipos próprios. O uso fica restrito a `src/lib/pdfSigner.ts`,
// que expõe uma interface tipada para o resto do app.
declare module "node-forge" {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const forge: any;
  export default forge;
}
