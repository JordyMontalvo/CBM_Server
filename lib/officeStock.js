// Mueve el stock de una oficina buscando cada producto por su id.
// El orden de las líneas de un pedido no coincide con el del inventario.
// sign: -1 descuenta (aprobar), +1 devuelve o recarga.
export function moveStock(stock, lines, sign) {
  for (const line of lines || []) {
    const quantity = Number(line && line.total) || 0
    if (!quantity || line.is_promo) continue

    let entry = stock.find(e => e.id == line.id)
    if (!entry) {
      entry = { id: line.id, total: 0 }
      stock.push(entry)
    }
    entry.total = (Number(entry.total) || 0) + sign * quantity
  }
  return stock
}
