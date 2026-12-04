import db from "../../../components/db"
import lib from "../../../components/lib"

const { Session } = db
const { error, success, midd } = lib

/**
 * Comprueba la sesión del socio y, si es válida, registra actividad.
 *
 * La app lo llama al volver a la pestaña (para cerrar una sesión que el
 * servidor ya venció) y cada pocos minutos mientras el socio está activo (para
 * que el servidor no la venza por inactividad mientras la usa).
 * La política de 15 min vive en lib/sessionPolicy.js y se aplica en Session.findOne.
 */
export default async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With')
  if (req.method === 'OPTIONS') return res.status(200).end()

  await midd(req, res)

  const value = (req.query && req.query.session) || (req.body && req.body.session)
  if (!value) return res.json(error('invalid session'))

  const session = await Session.findOne({ value: String(value) })
  if (!session) return res.json(error('invalid session'))

  res.setHeader('Cache-Control', 'no-store')
  return res.json(success({ active: true }))
}
