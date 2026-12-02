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

  // 3. Obtener todas las promociones activas
  const rawPromotions = await db
    .collection('store_promotions')
    .find({ active: true })
    .toArray()

  const previousTramos = Math.floor(previousEligibleAmount / 100)

  const promotions = rawPromotions.map((p) => {
    const promoId = String(p.id)
    const usedUnits = usedUnitsByPromo[promoId] || 0
    const unitsPer100 = Math.max(1, parseInt(p.units_per_100, 10) || 1)
    const earnedFromPrevious = previousTramos * unitsPer100
    const availableWithoutCart = Math.max(0, earnedFromPrevious - usedUnits)

    return {
      id: p.id,
      name: p.name,
      img: p.img || '',
      price: Number(p.price) || 0,
      val: Number(p.val) || 0,
      units_per_100: unitsPer100,
      active: p.active !== false,
      used_units: usedUnits,
      available_without_cart: availableWithoutCart,
    }
  })

  return {
    lastClosedDate,
    previousEligibleAmount,
    usedUnitsByPromo,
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

  // Solo se permite UNA promoción (1 unidad) por compra
  const promoUnits = promoProducts.reduce((a, p) => a + (Number(p.total) || 0), 0)
  if (promoProducts.length > 1 || promoUnits > 1) {
    return {
      valid: false,
      msg: 'Solo puedes elegir una promoción por compra.',
    }
  }

  // Obtener estado de la quincena y cupos
  const state = await getUserPromotionState(userId, db)
  const { previousEligibleAmount, usedUnitsByPromo } = state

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

  // Validar cada promoción en el pedido
  for (const p of promoProducts) {
    const promoId = String(p.promo_id || p.id)
    const promoDoc = await db.collection('store_promotions').findOne({ id: promoId })

    if (!promoDoc || promoDoc.active === false) {
      return {
        valid: false,
        msg: `La promoción "${p.name || 'solicitada'}" ya no se encuentra activa.`,
      }
    }

    const unitsPer100 = Math.max(1, parseInt(promoDoc.units_per_100, 10) || 1)
    const totalEarnedUnits = tramos * unitsPer100
    const usedUnits = usedUnitsByPromo[promoId] || 0
    const maxAvailable = Math.max(0, totalEarnedUnits - usedUnits)
    const requestedQty = Number(p.total) || 0

    if (requestedQty > maxAvailable) {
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

    // Congelar datos oficiales de la base de datos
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
