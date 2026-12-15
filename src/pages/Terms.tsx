import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, FileText, AlertTriangle, Globe } from 'lucide-react';
import { TERMS_CONTENT_ES_CL } from '../services/legal/termsContent';

/**
 * Página de Términos y Condiciones de Servicio.
 *
 * Renderiza el contenido legal mantenido en `src/services/legal/termsContent.ts`.
 * Mantiene paridad de estilo con `PrivacyPolicy.tsx` para consistencia visual
 * dentro del flujo de listado público (Marketplace / Play Store / web).
 */
export function Terms() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const content = TERMS_CONTENT_ES_CL;

  // Format date-only ISO in UTC so America/Santiago (UTC-3/-4) never shifts
  // '2026-06-21' back to '20 de junio de 2026' (P09-F03).
  const lastUpdatedFormatted = new Date(content.lastUpdatedISO).toLocaleDateString('es-CL', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
  const isSpanishLocale = (i18n.language || 'es-CL').toLowerCase().startsWith('es');

  return (
    <div className="min-h-screen bg-surface text-primary-token font-sans">
      <div className="max-w-3xl mx-auto px-5 sm:px-8 py-12">
        {/* Back */}
        <button
          onClick={() => navigate(-1)}
          className="flex items-center gap-2 text-muted-token hover:text-primary-token text-sm font-bold mb-8 transition-colors"
        >
          <ArrowLeft className="w-4 h-4" />
          {t('common.back', 'Volver')}
        </button>

        {/* Header */}
        <div className="flex items-center gap-3 mb-10">
          <div className="w-10 h-10 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center">
            <FileText className="w-5 h-5 text-emerald-500" />
          </div>
          <div>
            <h1 className="text-2xl font-black tracking-tight">{content.title}</h1>
            <p className="text-xs text-muted-token font-bold uppercase tracking-widest">{content.subtitle}</p>
          </div>
        </div>

        <p className="text-muted-token text-sm mb-6">
          {t('terms.lastUpdated', 'Última actualización')}: {lastUpdatedFormatted} · Versión {content.lastUpdatedISO}
        </p>

        {/* P09-F01: visible draft status banner */}
        <div
          data-testid="terms-draft-banner"
          className="mb-6 p-4 rounded-xl border border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300 text-xs flex items-start gap-3"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <div>
            <p className="font-bold">Documento en borrador — pendiente de certificación legal</p>
            <p className="mt-1 opacity-90">
              Esta página publica el texto de referencia vigente ({content.lastUpdatedISO}) bajo jurisdicción chilena (es-CL) mientras se completa la revisión legal definitiva.
            </p>
          </div>
        </div>

        {/* P09-F02: explicit scope notice for non-Spanish locales */}
        {!isSpanishLocale && (
          <div
            data-testid="terms-locale-notice"
            className="mb-6 p-3 rounded-xl border border-default-token bg-elevated text-secondary-token text-xs flex items-center gap-2.5"
          >
            <Globe className="w-4 h-4 shrink-0 text-emerald-500" />
            <span>
              Este documento se publica actualmente en español (Chile, es-CL) como referencia de la jurisdicción aplicable.
            </span>
          </div>
        )}

        <div className="space-y-8 text-secondary-token text-sm leading-relaxed">
          {content.sections.map((section, idx) => (
            <section key={section.heading}>
              <h2 className="text-primary-token font-black text-lg mb-3">
                {idx + 1}. {section.heading}
              </h2>
              {section.paragraphs.map((paragraph, pIdx) => {
                // Si la sección de privacidad menciona el link a /privacy, lo
                // reemplazamos por un anchor real para cumplir con el requisito
                // del Marketplace de tener navegación clara entre documentos.
                if (section.heading === 'Privacidad de datos' && paragraph.includes('/privacy')) {
                  const parts = paragraph.split('/privacy');
                  return (
                    <p key={pIdx} className={pIdx > 0 ? 'mt-3' : ''}>
                      {parts[0]}
                      <a
                        href="/privacy"
                        className="text-emerald-400 hover:text-emerald-300 underline underline-offset-2"
                      >
                        /privacy
                      </a>
                      {parts[1]}
                    </p>
                  );
                }
                return (
                  <p key={pIdx} className={pIdx > 0 ? 'mt-3' : ''}>
                    {paragraph}
                  </p>
                );
              })}
            </section>
          ))}

          <section>
            <h2 className="text-primary-token font-black text-lg mb-3">
              {content.sections.length + 1}. {t('terms.providerData', 'Datos del proveedor')}
            </h2>
            <p>
              {content.legalEntity} · RUT <strong className="text-primary-token">{content.rut}</strong> ·
              Soporte: <strong className="text-emerald-400">{content.contactEmail}</strong> ·
              Privacidad: <strong className="text-emerald-400">{content.privacyEmail}</strong>
            </p>
          </section>
        </div>

        <div className="mt-12 pt-8 border-t border-default-token text-center text-xs text-muted-token font-bold uppercase tracking-widest">
          © {new Date().getFullYear()} Guardian Praeventio · Chile · {t('common.allRightsReserved', 'Todos los derechos reservados')}
        </div>
      </div>
    </div>
  );
}

export default Terms;
