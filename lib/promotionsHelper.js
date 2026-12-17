import { connectToDatabase } from './mongodb.js'

/**
 * Obtiene la fecha del último cierre quincenal registrado.
 * Si no existen cierres previos, toma una fecha muy antigua (inicio).
 */
export async function getLatestClosedDate(dbInstance) {
  const db = dbInstance || (await connectToDatabase()).db
  const lastClosed = await db
    .collection('closeds')
    .find({}, { projection: { date: 1 } })
    .sort({ date: -1 })
    .limit(1)
    .toArray()

  if (lastClosed && lastClosed.length > 0 && lastClosed[0].date) {
    return new Date(lastClosed[0].date)
  }
  return new Date(0)
}

/**
 * Obtiene la configuración global de promociones en tienda.
 */
export async function getStorePromotionSettings(dbInstance) {
  const db = dbInstance || (await connectToDatabase()).db
  const doc = await db.collection('store_settings').findOne({ id: 'store_promotions' })
  return {
    allow_one_each_per_100: Boolean(doc && doc.allow_one_each_per_100),
  }
}

/**
 * Obtiene el estado actual de compras elegibles y cupos de promociones para un usuario.
 * @param {string} userId - ID del usuario
 */
export async function getUserPromotionState(userId, dbInstance) {
  const db = dbInstance || (await connectToDatabase()).db
  const lastClosedDate = await getLatestClosedDate(db)

  // 1. Compras previas válidas aprobadas en la quincena actual.
  // Regla: Usar compras aprobadas. Excluir pendientes, rechazadas, anuladas y las propias promociones.
  const approvedActivations = await db
    .collection('activations')
    .find({
      userId,
      status: 'approved',
      closed: { $ne: true },
      date: { $gt: lastClosedDate },
    })
    .toArray()

  let previousEligibleAmount = 0
  for (const act of approvedActivations) {
    if (Array.isArray(act.products)) {
      for (const p of act.products) {
        if (!p.is_promo) {
          const itemPrice = Number(p.price) || 0
          const itemQty = Number(p.total) || 0
          previousEligibleAmount += itemPrice * itemQty
        }
      }
    }
  }

  // Redondear a 2 decimales para evitar artefactos de coma flotante
  previousEligibleAmount = Math.round(previousEligibleAmount * 100) / 100

  // 2. Unidades de promoción ya usadas o reservadas en la quincena actual.
  // Regla: Incluye compras aprobadas y pendientes con voucher para reservar el cupo.
  const activeQuincenaOrders = await db
    .collection('activations')
    .find({
      userId,
      status: { $in: ['approved', 'pending'] },
      closed: { $ne: true },
      date: { $gt: lastClosedDate },
    })
    .toArray()

  const usedUnitsByPromo = {}
  for (const act of activeQuincenaOrders) {
    if (Array.isArray(act.products)) {
      for (const p of act.products) {
        if (p.is_promo) {
          const promoId = String(p.promo_id || p.id)
          usedUnitsByPromo[promoId] = (usedUnitsByPromo[promoId] || 0) + (Number(p.total) || 0)
        }
      }
    }
  }

  // 3. Obtener todas las promociones activas y la configuración del modo
  const [rawPromotions, settings] = await Promise.all([
    db.collection('store_promotions').find({ active: true }).toArray(),
    getStorePromotionSettings(db),
  ])

  const allowOneEachPer100 = Boolean(settings.allow_one_each_per_100)
  const previousTramos = Math.floor(previousEligibleAmount / 100)
  const totalUsedUnits = Object.values(usedUnitsByPromo).reduce((a, b) => a + b, 0)

  const promotions = rawPromotions.map((p) => {
    const promoId = String(p.id)
    const usedUnits = usedUnitsByPromo[promoId] || 0
    const maxPerUser = Math.max(1, parseInt(p.units_per_100, 10) || 1)
    const individualAllowed = Math.min(previousTramos, maxPerUser)
    const individualAvailable = Math.max(0, individualAllowed - usedUnits)
    const globalAvailable = Math.max(0, previousTramos - totalUsedUnits)
    const availableWithoutCart = allowOneEachPer100
      ? individualAvailable
      : Math.min(individualAvailable, globalAvailable)

    return {
      id: p.id,
      name: p.name,
      img: p.img || '',
      price: Number(p.price) || 0,
      val: Number(p.val) || 0,
      units_per_100: maxPerUser,
      max_per_user: maxPerUser,
      active: p.active !== false,
      used_units: usedUnits,
      available_without_cart: availableWithoutCart,
    }
  })

  return {
    lastClosedDate,
    previousEligibleAmount,
    usedUnitsByPromo,
    totalUsedUnits,
    allowOneEachPer100,
    promotions,
  }
}

/**
 * Valida los productos de una orden que incluya promociones.
 * Asegura atomicidad, cupos válidos y asigna precios y valores a comisionar oficiales.
 */
export async function validateOrderPromotions({ userId, products, dbInstance }) {
  const db = dbInstance || (await connectToDatabase()).db

  const regularProducts = []
  const promoProducts = []

  // No confiar en la marca is_promo del cliente: identificar promociones por su id en la BD
  const promoIds = new Set(
    (await db.collection('store_promotions').find({}, { projection: { id: 1 } }).toArray())
      .map(d => String(d.id))
  )

  for (const p of products) {
    if ((Number(p.total) || 0) > 0) {
      const isPromo = p.is_promo || promoIds.has(String(p.promo_id || p.id))
      if (isPromo) {
        p.is_promo = true
        promoProducts.push(p)
      } else {
        regularProducts.push(p)
      }
    }
  }

  // Si no hay promociones, todo válido
  if (promoProducts.length === 0) {
    return { valid: true, sanitizedProducts: products }
  }

  // Obtener estado de la quincena, cupos y modo activo
  const state = await getUserPromotionState(userId, db)
  const { previousEligibleAmount, usedUnitsByPromo, totalUsedUnits, allowOneEachPer100 } = state

  // Calcular importe elegible de productos regulares del carrito actual
  let cartEligibleAmount = 0
  for (const p of regularProducts) {
    const price = Number(p.price) || 0
    const qty = Number(p.total) || 0
    cartEligibleAmount += price * qty
  }
  cartEligibleAmount = Math.round(cartEligibleAmount * 100) / 100

  const totalEligible = Math.round((previousEligibleAmount + cartEligibleAmount) * 100) / 100
  const tramos = Math.floor(totalEligible / 100)

  // Agrupar cantidades solicitadas por promoId para evitar duplicados
  const requestedByPromo = {}
  for (const p of promoProducts) {
    const promoId = String(p.promo_id || p.id)
    const qty = Number(p.total) || 0
    if (!Number.isInteger(qty) || qty <= 0) {
      return { valid: false, msg: 'Cantidad de promoción no válida.' }
    }
    requestedByPromo[promoId] = (requestedByPromo[promoId] || 0) + qty
  }

  // Modo desactivado: por cada US$ 100 solo una promoción en total entre todas las disponibles
  if (!allowOneEachPer100) {
    const totalRequested = Object.values(requestedByPromo).reduce((a, b) => a + b, 0)
    const globalAvailable = Math.max(0, tramos - totalUsedUnits)
    if (totalRequested > globalAvailable) {
      if (globalAvailable === 0) {
        return {
          valid: false,
          msg: `No dispones de cupo para promociones en este tramo de US$ 100. Compras elegibles: $${totalEligible.toFixed(2)}.`,
        }
      }
      return {
        valid: false,
        msg: `Solo puedes elegir ${globalAvailable} promoción(es) en total según tus tramos de US$ 100.`,
      }
    }
  }

  // Validar cada promoción distinta y su máximo por socio
  const promoDocs = {}
  for (const [promoId, requestedQty] of Object.entries(requestedByPromo)) {
    const promoDoc = await db.collection('store_promotions').findOne({ id: promoId })

    if (!promoDoc || promoDoc.active === false) {
      return {
        valid: false,
        msg: `La promoción solicitada ya no se encuentra activa.`,
      }
    }

    const maxPerUser = Math.max(1, parseInt(promoDoc.units_per_100, 10) || 1)
    const usedUnits = usedUnitsByPromo[promoId] || 0
    const allowedTotal = Math.min(tramos, maxPerUser)
    const maxAvailable = Math.max(0, allowedTotal - usedUnits)

    if (requestedQty > maxAvailable) {
      if (usedUnits >= maxPerUser) {
        return {
          valid: false,
          msg: `Ya alcanzaste el máximo de ${maxPerUser} compra(s) para la promoción "${promoDoc.name}" en esta quincena.`,
        }
      }
      if (usedUnits + requestedQty > maxPerUser) {
        return {
          valid: false,
          msg: `La promoción "${promoDoc.name}" permite un máximo de ${maxPerUser} compra(s) por socio (ya usaste ${usedUnits}).`,
        }
      }
      if (maxAvailable === 0) {
        return {
          valid: false,
          msg: `No dispones de cupo para la promoción "${promoDoc.name}". Compras elegibles: $${totalEligible.toFixed(2)} (tramos de $100).`,
        }
      }
      return {
        valid: false,
        msg: `Cupo insuficiente para "${promoDoc.name}". Disponibles: ${maxAvailable}, solicitaste: ${requestedQty}. Por favor actualiza tu carrito.`,
      }
    }

    promoDocs[promoId] = promoDoc
  }

  // Congelar datos oficiales de la base de datos en cada línea de promoción
  for (const p of promoProducts) {
    const promoId = String(p.promo_id || p.id)
    const promoDoc = promoDocs[promoId]
    p.id = promoDoc.id
    p.promo_id = promoDoc.id
    p.name = promoDoc.name
    p.price = Number(promoDoc.price) || 0
    p.val = Number(promoDoc.val) || 0
    p.points = p.val
    p.is_promo = true
    p.img = promoDoc.img || ''
  }

  return { valid: true, sanitizedProducts: products }
}
