/**
 * Correos autorizados temporalmente para confirmar recepción de dinero en tesorería
 * (mientras se implementa el módulo completo de Roles y Permisos).
 */
export const TREASURY_CONFIRMER_EMAILS: readonly string[] = [
  "direccion@ordendelascosas.com",
  "administracion@ordendelascosas.com",
];

/**
 * Determina si el usuario tiene permiso de tesorería para confirmar
 * o revertir la confirmación de evidencias de pago.
 */
export function canConfirmPaymentEvidence(email?: string | null): boolean {
  if (!email) return false;
  return TREASURY_CONFIRMER_EMAILS.includes(email.trim().toLowerCase());
}
