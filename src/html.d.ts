// Imported as text (wrangler bundles .html files that way by default).
declare module "*.html" {
  const content: string;
  export default content;
}
