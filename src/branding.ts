import type { Env } from "./types";
import { ACME_EMAIL, acmeEmail, acmeP, acmeTextFooter, type AcmeEmailInput } from "../frontend/brand/acme/brand/email/layout";

/** Per-deployment product identity, driven entirely by config vars so every
 * CRM ships the same code. A deployment without BRAND_ID keeps Twenty's
 * stock identity (canaries, staging, tests). */
export interface Brand {
  /** Directory under frontend/brand/ holding this deployment's icons. */
  id: string | null;
  name: string;
  organization: string;
  description: string;
  lang: "en" | "es";
  /** Default UI locale for members who have not picked one. */
  locale: string;
  themeColor: string;
  /** True when the icons come from a vendored shared kit at frontend/brand/<id>/brand/ (the acme-brand kit). */
  kit: boolean;
}

const LOCALE = /^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{2,8})*$/;
/** Legacy Initech values map onto the locale Twenty ships. */
// Twenty ships "en" (no regional English); an "en-US" key isn't in its picker and shows as Afrikaans.
const normalizeLocale = (value: unknown) =>
  value === "es" || value === "es-VE" ? "es-ES" : typeof value === "string" && /^en(?:-|$)/i.test(value) ? "en"
    : typeof value === "string" && LOCALE.test(value) ? value : null;

/** A member's UI locale: their saved choice, then their profile, then the deployment default. */
export function memberLocale(env: Env, saved: unknown, profile: unknown): string {
  return normalizeLocale(saved) ?? normalizeLocale(profile) ?? brandFor(env).locale;
}

export function brandFor(env: Env): Brand {
  const name = env.BRAND_NAME?.trim() || "Twenty CRM";
  return {
    id: env.BRAND_ID && /^[a-z0-9-]{1,32}$/.test(env.BRAND_ID) ? env.BRAND_ID : null,
    name,
    organization: env.BRAND_ORGANIZATION?.trim() || name,
    description: env.BRAND_DESCRIPTION?.trim() || "A modern open-source CRM",
    lang: env.BRAND_LANG === "es" ? "es" : "en",
    // Unset keeps the historical es-ES default so unbranded deployments behave as before.
    locale: normalizeLocale(env.BRAND_LOCALE) ?? "es-ES",
    themeColor: /^#[0-9a-f]{6}$/i.test(env.BRAND_THEME_COLOR ?? "") ? env.BRAND_THEME_COLOR! : "#000000",
    kit: env.BRAND_KIT === "true",
  };
}

/** Where a deployment's icon files live: the vendored kit's app-icons/, or the flat per-brand set. */
const iconBase = (brand: Brand) => brand.kit ? `/brand/${brand.id}/brand/app-icons` : `/brand/${brand.id}`;

export const brandLogoUrl = (brand: Brand, origin: string) =>
  brand.id ? `${origin}${iconBase(brand)}/icon-192.png` : null;

const attr = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** Rewrites the compiled SPA shell's identity: language, title, description,
 * social cards, icons and theme color. The title script swaps the "Twenty"
 * suffix that some compiled page titles carry. */
export function brandedShell(html: string, brand: Brand, origin: string): string {
  if (!brand.id) return html;
  const base = `/brand/${brand.id}`;
  const icons = iconBase(brand);
  const meta = (key: string, value: string) => (source: string) =>
    source.replace(new RegExp(`(<meta\\s+(?:name|property)="${key}"\\s+content=")[^"]*(")`), `$1${attr(value)}$2`);
  const steps = [
    meta("description", brand.description),
    meta("og:description", brand.description),
    meta("twitter:description", brand.description),
    meta("og:title", brand.name),
    meta("twitter:title", brand.name),
    meta("og:image", `${origin}${base}/og.png`),
    meta("twitter:image", `${origin}${base}/og.png`),
    meta("theme-color", brand.themeColor),
    (source: string) => source.replace(/<html lang="[^"]*"/, `<html lang="${brand.lang}"`),
    (source: string) => source.replace(/<title>[^<]*<\/title>/, `<title>${attr(brand.name)}</title>`),
    (source: string) => source.replace(/(<link\s+rel="icon"\s+type=")[^"]*("\s+href=")[^"]*(")/, `$1image/x-icon$2${icons}/favicon.ico$3`),
    (source: string) => source.replace(/(<link rel="apple-touch-icon" href=")[^"]*(")/, `$1${icons}/apple-touch-icon.png$2`),
    // The kit's tokens and SVG favicon load first; they only define --acme-* names and .acme-* classes, so Twenty's own UI is untouched.
    (source: string) => brand.kit ? source.replace("<head>", `<head>\n    <link rel="stylesheet" href="/brand/tokens.css" />\n    <link rel="icon" href="/brand/app-icons/favicon.svg" type="image/svg+xml" />`) : source,
    (source: string) => source.replace("</head>", `    <meta name="application-name" content="${attr(brand.name)}" />\n    <script src="/brand/title.js" defer></script>\n  </head>`),
  ];
  return steps.reduce((source, step) => step(source), html);
}

export function brandManifest(brand: Brand): Response {
  const base = iconBase(brand);
  return Response.json({
    short_name: brand.name,
    name: brand.organization === brand.name ? brand.name : `${brand.name} · ${brand.organization}`,
    description: brand.description,
    lang: brand.lang,
    start_url: "/",
    display: "standalone",
    theme_color: brand.themeColor,
    background_color: "#ffffff",
    icons: [
      { src: `${base}/icon-192.png`, sizes: "192x192", type: "image/png" },
      { src: `${base}/icon-512.png`, sizes: "512x512", type: "image/png" },
      ...(brand.kit ? [{ src: `${base}/icon-maskable-512.png`, sizes: "512x512", type: "image/png", purpose: "maskable" }] : []),
    ],
  }, { headers: { "content-type": "application/manifest+json", "cache-control": "public, max-age=300" } });
}

/** Branded replacements for root identity files, and a hard 404 for another
 * deployment's brand directory so one company's marks never serve on another's host. */
export async function brandAssetResponse(request: Request, env: Env): Promise<Response | null> {
  const brand = brandFor(env);
  if (!brand.id || !env.ASSETS || request.method !== "GET") return null;
  const url = new URL(request.url);
  if (url.pathname === "/manifest.json") return brandManifest(brand);
  const asset = (path: string) => env.ASSETS!.fetch(new Request(new URL(path, url), request));
  if (url.pathname === "/favicon.ico") return asset(`${iconBase(brand)}/favicon.ico`);
  // The compiled sign-in Logo hard-codes this Twenty icon as its primary image.
  if (url.pathname === "/images/icons/android/android-launchericon-192-192.png") return asset(`${iconBase(brand)}/icon-192.png`);
  // The kit's documented URLs (/brand/tokens.css, /brand/icons.svg, /brand/logo/…, /brand/app-icons/…) resolve to this deployment's vendored copy.
  const kitFile = brand.kit && url.pathname.match(/^\/brand\/(tokens\.css|icons\.svg|VERSION|(?:logo|app-icons)\/[\w.-]+)$/);
  if (kitFile) return asset(`/brand/${brand.id}/brand/${kitFile[1]}`);
  const scoped = url.pathname.match(/^\/brand\/([^/]+)\//);
  if (scoped && scoped[1] !== brand.id) return new Response("not found", { status: 404 });
  return null;
}

/** System email for a deployment: kit deployments (ACME) get the shared house layout and legal footer;
 * everyone else keeps their existing markup. Text parts keep their content and gain the kit footer. */
export function brandEmail(brand: Brand, layout: AcmeEmailInput, fallback: { html: string; text: string }) {
  if (!brand.kit) return fallback;
  return { html: acmeEmail(layout), text: `${fallback.text}${acmeTextFooter()}` };
}

export const brandParagraphs = (lines: string[]) => lines.map(acmeP).join("");

/** Free-form HTML (a composed CRM email) in the house body type, so unstyled paragraphs don't fall back to serif. */
export const brandBody = (html: string) =>
  `<div style="font-family:${ACME_EMAIL.font};font-size:15px;line-height:1.5;color:${ACME_EMAIL.ink}">${html}</div>`;

export function passwordResetEmail(brand: Brand, link: string) {
  if (brand.lang === "es") {
    const subject = `Restablece tu contraseña de ${brand.name}`;
    const body = "El enlace vence en 30 minutos. Si no lo solicitaste, puedes ignorar este correo.";
    return {
      subject,
      html: `<p>Recibimos una solicitud para restablecer tu contraseña de ${attr(brand.name)}.</p><p><a href="${link}">Restablecer contraseña</a></p><p>${body}</p>`,
      text: `${subject}: ${link}\n\n${body}`,
    };
  }
  const subject = `Reset your ${brand.name} password`;
  const body = "This link expires in 30 minutes. If you did not request it, you can ignore this email.";
  const intro = `We received a request to reset your ${brand.name} password.`;
  return {
    subject,
    ...brandEmail(brand, { title: "Reset your password", preheader: intro, bodyHtml: brandParagraphs([intro]), cta: { label: "Reset your password", url: link }, footerNote: body }, {
      html: `<p>We received a request to reset your ${attr(brand.name)} password.</p><p><a href="${link}">Reset your password</a></p><p>${body}</p>`,
      text: `${subject}: ${link}\n\n${body}`,
    }),
  };
}
