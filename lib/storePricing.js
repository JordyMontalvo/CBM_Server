// Precios de la tienda según el plan del socio y la modalidad de compra.
const PLAN_INDEX = { 'pre-basic': 0, basic: 1, standard: 2, business: 3, master: 4 }

// Precios normales y, solo para socios activados, los de la modalidad con descuento.
export function priceProduct(product, user) {
  const i = PLAN_INDEX[user.plan]
  const priced = { ...product, price: (product.price && product.price[i]) || 0 }

  // Datos internos del catálogo que no deben viajar como precio de venta
  delete priced.desc_price
  delete priced.val_desc
  delete priced.public_price
  delete priced.desc_percent

  if (user.activated) {
    const discountPrice = Number(product.desc_price && product.desc_price[i]) || 0

    if (discountPrice > 0) priced.discount_price = discountPrice
    if (discountPrice > 0 || product.val_desc) {
      priced.discount_val = product.val_desc ? product.val_desc : priced.val
    }
  }

  return priced
}

export function hasDiscounts(pricedProducts) {
  return pricedProducts.some(p => p.discount_price !== undefined)
}

// Reconstruye las líneas del pedido con los importes de la base.
// Las promociones se validan aparte (validateOrderPromotions).
export function buildOrderLines({ lines, catalog, user, discount }) {
  const result = []

  for (const line of lines) {
    const total = Number(line && line.total)
    if (!total) continue
    if (!Number.isInteger(total) || total < 0) return { error: 'Cantidad de producto no válida' }

    if (line.is_promo) {
      result.push({ ...line, total })
      continue
    }

    const product = catalog.find(p => p.id === line.id)
    if (!product) return { error: 'Un producto del carrito ya no está disponible. Actualiza la tienda.' }

    const { discount_price, discount_val, description, _id, ...priced } = priceProduct(product, user)

    if (discount) {
      if (discount_price !== undefined) priced.price = discount_price
      if (discount_val !== undefined) priced.val = discount_val
    }
    if (priced.val === undefined || priced.val === null) delete priced.val

    result.push({ ...priced, total })
  }

  return { products: result }
}
