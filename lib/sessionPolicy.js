/**
 * Política de sesiones de socios (app de CBM), aplicada en el servidor.
 *
 * Antes la sesión de un socio no vencía nunca en el servidor: una pestaña
 * olvidada o un token copiado seguían sirviendo para siempre.
 *
 * Una sesión de socio deja de ser válida cuando pasan más de 15 minutos sin
 * actividad (last_seen_at; si falta, created_at). Las sesiones antiguas sin
 * ninguna marca de tiempo no se pueden evaluar y se tratan como vencidas.
 *
 * Las sesiones del panel de administración viven en otra colección
 * (admin_sessions) y no se ven afectadas.
 */

const SESSION_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
// Para no escribir en cada petición: la marca de actividad se refresca como máximo cada minuto.
const SESSION_TOUCH_INTERVAL_MS = 60 * 1000;

function toDate(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Última actividad conocida de la sesión. */
function lastActivityOf(session) {
  return toDate(session.last_seen_at) || toDate(session.created_at);
}

/**
 * Decide si una sesión de socio sigue siendo válida.
 * Devuelve { valid, reason, touch }: touch indica que conviene actualizar last_seen_at.
 */
function evaluateSession(session, now = new Date()) {
  if (!session) return { valid: false, reason: "missing", touch: false };

  const last = lastActivityOf(session);
  if (!last) return { valid: false, reason: "no_activity_record", touch: false };

  const idle = now.getTime() - last.getTime();
  if (idle > SESSION_IDLE_TIMEOUT_MS) return { valid: false, reason: "idle", touch: false };

  return { valid: true, reason: "ok", touch: idle > SESSION_TOUCH_INTERVAL_MS };
}

module.exports = {
  SESSION_IDLE_TIMEOUT_MS,
  SESSION_TOUCH_INTERVAL_MS,
  evaluateSession,
  lastActivityOf,
};
