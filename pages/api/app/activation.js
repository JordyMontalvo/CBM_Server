import db  from "../../../components/db"
import lib from "../../../components/lib"
import { getUserPromotionState, validateOrderPromotions } from "../../../lib/promotionsHelper"
import { priceProduct, hasDiscounts, buildOrderLines } from "../../../lib/storePricing"

const { User, Session, Product, Activation, Office, Transaction, Banner } = db
const { error, success, midd, map, rand, acum } = lib


export default async (req, res) => {
  if (await midd(req, res)) return;

  let { session } = req.query

  // valid session
  session = await Session.findOne({ value: session })
  if(!session) return res.json(error('invalid session'))

  // check verified
  const user = await User.findOne({ id: session.id })
  console.log(user.plan)

  // get plans
  let _products = await Product.find({})

  const catalog = _products
  _products = catalog.map(p => priceProduct(p, user))

  const profit = user.profit ? user.profit : 0


  // get transactions
  const  transactions = await Transaction.find({ user_id: user.id, virtual: {$in: [null, false]} }) || []
  const _transactions = await Transaction.find({ user_id: user.id, virtual:              true    }) || []

  const  ins  = acum( transactions, {type: 'in' }, 'value')
  const  outs = acum( transactions, {type: 'out'}, 'value')
  const _ins  = acum(_transactions, {type: 'in' }, 'value')
  const _outs = acum(_transactions, {type: 'out'}, 'value')

  const  balance =  ins -  outs
  const _balance = _ins - _outs



  if(req.method == 'GET') {

    // Filtrar solo oficinas activas
    const allOffices = await Office.find({})
    const offices = allOffices.filter(office => office.active !== false)

    // Estado de promociones quincenales para la tienda
    let promoState = { promotions: [], previousEligibleAmount: 0 }
    try {
      promoState = await getUserPromotionState(user.id)
    } catch (err) {
      console.error('Error calculando cupos de promoción:', err)
    }

    // Banner de descuentos: solo socio calificado y con productos en descuento
    let discountBanner = null
    if (hasDiscounts(_products)) {
      const banner = (await Banner.findOne({})) || {}
      discountBanner = {
        title: banner.desc_title || (banner.desc_text ? '' : 'Precios con descuento'),
        text:  banner.desc_text || '',
      }
    }

    // response
    return res.json(success({
      name:       user.name,
      lastName:   user.lastName,
      affiliated: user.affiliated,
      activated:  user.activated,
     _activated:  user._activated,
      plan:       user.plan,
      country:    user.country,
      photo:      user.photo,
      tree:       user.tree,
      
      products:  _products,
      discount_banner: discountBanner,
      points:     user.points,
      profit,
      offices,

      balance,
     _balance,

      // Promociones en tienda
      promotions: promoState.promotions || [],
      previous_eligible_amount: promoState.previousEligibleAmount || 0,
      allow_one_each_per_100: Boolean(promoState.allowOneEachPer100),
      total_used_promo_units: promoState.totalUsedUnits || 0,
    }))
  }

  if(req.method == 'POST') {

    let { products, office, check, voucher, pay_method, bank, date, voucher_number, voucher2, voucher_number2 } = req.body

    if (!Array.isArray(products) || products.length === 0) {
      return res.json(error('Debe seleccionar al menos un producto'))
    }

    const discount = req.body.discount === true

    if (discount && !user.activated) {
      return res.json(error('Aún no calificas para comprar con descuento'))
    }
    if (discount && check) {
      return res.json(error('La compra con descuento no permite usar saldo'))
    }
    if (discount && !['bank', 'cash', 'card'].includes(pay_method)) {
      return res.json(error('Seleccione Medio de Pago'))
    }

    // Los importes salen de la base, nunca del cliente
    const order = buildOrderLines({ lines: products, catalog, user, discount })
    if (order.error) return res.json(error(order.error))
    if (order.products.length === 0) {
      return res.json(error('Debe seleccionar al menos un producto'))
    }
    products = order.products

    // Validar promociones, tramos quincenales y cupos en el servidor
    try {
      const validation = await validateOrderPromotions({ userId: user.id, products })
      if (!validation.valid) {
        return res.json(error(validation.msg || 'Error al validar las promociones'))
      }
      products = validation.sanitizedProducts
    } catch (err) {
      console.error('Error en validación de promociones:', err)
      return res.json(error('Error al procesar las promociones: ' + err.message))
    }

    // Las promociones, igual que el descuento, no se pagan con saldo
    if (check && products.some(p => p.is_promo && Number(p.total) > 0)) {
      return res.json(error('Los pedidos con promoción no permiten usar saldo'))
    }

    const points = products.reduce((a, b) => a + (b.val !== undefined && b.val !== null ? Number(b.val) : Number(b.price)) * (Number(b.total) || 0), 0)
    const total  = products.reduce((a, b) => a + (Number(b.total) || 0), 0)
    let price = products.reduce((a, b) => a + (Number(b.price) || 0) * (Number(b.total) || 0), 0)

    // let __total = _total
    // if(__total % 2) {
    //   console.log('impar')
    //   __total -= 1
    // }
    // let desc = __total / 2 * 10
    // console.log({ desc })
    // price = price - desc

    let transactions = []
    let amounts

    if(check) {

      const a = _balance < price ? _balance : price
      const r = (price - _balance) > 0 ? price - _balance : 0
      const b = balance < r ? balance : r
      const c = price - a - b
      // console.log({ a, b, c })
      const id1 = rand()
      const id2 = rand()

      amounts = [a, b, c]

      if(a) {
        transactions.push(id1)

        await Transaction.insert({
          id:      id1,
          date:    new Date(),
          user_id:  user.id,
          type:   'out',
          value:   a,
          name:   'activation',
          virtual: true,
        })
      }

      if(b) {
        transactions.push(id2)

        await Transaction.insert({
          id:      id2,
          date:    new Date(),
          user_id:  user.id,
          type:   'out',
          value:   b,
          name:   'activation',
          virtual: false,
        })
      }
    }

    // save new activation
    await Activation.insert({
      id:     rand(),
      date:   new Date(),
      userId: user.id,
      products,
      price,
      points,
      total,
      // _total,
      check,
      discount,
      voucher,
      transactions,
      amounts,
      office,
      status: 'pending',
      delivered: false,
      closed: false,

      pay_method,
      bank,
      voucher_date: date,
      voucher_number,
      // segundo voucher (opcional)
      voucher2: voucher2 || null,
      voucher_number2: voucher2 ? (voucher_number2 || null) : null,
    })

    // response
    return res.json(success())
  }
}
